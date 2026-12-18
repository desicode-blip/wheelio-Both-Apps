// Stand-in for functions/src/service.mjs when PY_PARITY=1: every service call runs
// the deployed Python handler (python-parity/bridge.py) instead of the Node code.
// Methods that are Node-only helpers fall back to the Node service so a test can
// still set up data the way it did before.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import * as node from '../functions/src/service.mjs?node';

const here = dirname(fileURLToPath(import.meta.url));
export const ServiceError = node.ServiceError;

// Node method name -> deployed callable name, read from the Node entry point.
const index = readFileSync(join(here, '../functions/src/index.mjs'), 'utf8');
const CALLABLE = {};
for (const [, exported, method] of index.matchAll(/export const (\w+)\s*=\s*callable\(\s*'(\w+)'/g)) CALLABLE[method] = exported;
const SPECIAL = new Set(['dispatch', 'sweepPayrollJobs', 'activatePlanVisit', 'checkBookingDeadline', 'capturePayment', 'generatePayrollMonth']);
const python = process.env.PY_PARITY_PYTHON || join(here, '../functions-python/venv/bin/python');

let child, lines, pending = new Map(), counter = 0, ready, currentDeps = null, queue = Promise.resolve();
const log = [];
function start() {
  if (child) return ready;
  child = spawn(python, ['-I', join(here, 'bridge.py')], {stdio: ['pipe', 'pipe', 'inherit'], env: {...process.env, PYTHONPATH: join(here, '../functions-python')}});
  lines = createInterface({input: child.stdout});
  ready = new Promise(resolve => {
    lines.on('line', line => onLine(line, resolve));
  });
  ready.then(idle);
  return ready;
}
function restart(){try{child.kill('SIGKILL');}catch{} for(const w of pending.values())w.reject(new node.ServiceError('aborted','parity bridge restarted'));pending.clear();child=null;ready=null;}
function busy(){child.ref();child.stdout.ref?.();child.stdin.ref?.();}
function idle(){if(pending.size)return;child.unref();child.stdout.unref?.();child.stdin.unref?.();}
const encode = value => JSON.parse(JSON.stringify(value ?? null, (key, item) => {
  if (item instanceof Uint8Array || Buffer.isBuffer(item)) return {__bytes__: Buffer.from(item).toString('base64')};
  if (item && typeof item === 'object' && item.type === 'Buffer' && Array.isArray(item.data)) return {__bytes__: Buffer.from(item.data).toString('base64')};
  return item;
}));
const decode = value => {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    if ('__ms__' in value && Object.keys(value).length === 1) return new Date(value.__ms__);
    if ('__bytes__' in value && Object.keys(value).length === 1) return Buffer.from(value.__bytes__, 'base64');
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
  }
  return value;
};
async function onLine(line, resolveReady) {
  const message = JSON.parse(line);
  if (message.ready) return resolveReady();
  if (message.cb) {
    const deps = currentDeps;
    try {
      const [root, sub] = message.target.split('.');
      const target = sub ? deps[root][sub] : deps[root];
      let result;
      if (message.fn === '__get') result = target[message.args[0]];
      else result = await target[message.fn](...decode(message.args));
      child.stdin.write(JSON.stringify({cbResult: encode(result ?? null)}) + '\n');
    } catch (error) {
      child.stdin.write(JSON.stringify({cbError: {message: error?.message ?? String(error), status: error?.status, code: error?.code}}) + '\n');
    }
    return;
  }
  const waiter = pending.get(message.id); pending.delete(message.id); idle();
  if (!waiter) return;
  if (message.error) {
    const error = new node.ServiceError(message.error.code, message.error.message);
    if (message.error.trace) { error.pythonTrace = message.error.trace; if (process.env.PY_PARITY_TRACE) console.error(message.error.trace); }
    waiter.reject(error);
  } else waiter.resolve(decode(message.result));
}
function depNames(deps) {
  const names = [];
  for (const [key, value] of Object.entries(deps ?? {})) {
    if (!value || key === 'db' || key === 'now') continue;
    if (key === 'paymentProviders') { for (const [mode, provider] of Object.entries(value)) if (provider) names.push(`paymentProviders.${mode}`); continue; }
    if (key === 'payments') { names.push('payments'); continue; }
    if (typeof value === 'object') for (const fn of Object.keys(value)) names.push(`${key}.${fn}`);
    names.push(key);
  }
  return names;
}
function call(service, method, args) {
  const run = async () => {
    await start();
    busy();
    currentDeps = service.__deps;
    const id = ++counter;
    const now = typeof service.__deps.now === 'function' ? service.__deps.now() : Date.now();
    const project = service.__deps.db?._settings?.projectId ?? service.__deps.db?.projectId ?? 'demo-wheelio';
    const message = {id, project, method, callable: SPECIAL.has(method) ? null : CALLABLE[method], args: encode(args), now, deps: depNames(service.__deps)};
    return new Promise((resolve, reject) => {
      // A test that interleaves calls (a fake waiting on a later call) cannot run through one
      // bridge. Give up on that call after 20 s and restart the bridge for the next test.
      const timer = setTimeout(() => { pending.delete(id); restart(); reject(new node.ServiceError('deadline-exceeded', `parity bridge: ${method} did not finish (interleaved test?)`)); }, 20000);
      timer.unref();
      pending.set(id, {resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); }});
      child.stdin.write(JSON.stringify(message) + '\n');
    });
  };
  // One call at a time: Python handlers share the bridge's clock and fakes.
  const result = queue.then(run, run); queue = result.catch(() => {});
  return result;
}

export class WashKrewService {
  constructor(deps = {}) {
    this.__deps = deps;
    this.__node = new node.WashKrewService(deps);
    return new Proxy(this, {
      set(target, name, value) {
        if (typeof name === 'string' && !name.startsWith('__')) { target.__deps[name] = value; target.__node[name] = value; return true; }
        target[name] = value; return true;
      },
      get(target, name) {
        if (name in target || typeof name === 'symbol') return target[name];
        if (typeof name === 'string' && (CALLABLE[name] || SPECIAL.has(name))) return (...args) => { log.push(name); return call(target, name, args); };
        // Not deployed as a function: keep the Node helper (test set-up only).
        const value = target.__node[name];
        if (typeof value === 'function') { if (process.env.PY_PARITY_TRACE) console.error(`[parity] Node helper used: ${name}`); return value.bind(target.__node); }
        return value;
      },
    });
  }
}
process.on('exit', () => { try { child?.kill(); } catch {} });
