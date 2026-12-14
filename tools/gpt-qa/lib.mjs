// Shared helpers for the GPT QA safety net. No npm dependencies: Node 20+ fetch only.
// GPT only ever receives text we choose to send. It has no tools, no repository
// token and no Firebase access. Everything it says is posted as a report for
// Claude, Aman and Ajay to read. It can never merge, push or deploy.

export const env = (name, fallback = '') => (process.env[name] ?? '').trim() || fallback;

// Files that must never be sent to OpenAI, even when they appear in a diff.
const BLOCKED_PATH = /(^|\/)(\.env[^/]*|[^/]*secret[^/]*|[^/]*\.(pem|p8|p12|jks|keystore|key|mobileprovision)|google-services\.json|GoogleService-Info\.plist|[^/]*service-?account[^/]*\.json|operations\.json)$|(^|\/)env\/[^/]+\.json$/i;
// Files that are noise for a reviewer (lockfiles, generated output, binaries).
const NOISE_PATH = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|pubspec\.lock|yarn\.lock)$|(^|\/)(build|output|release|designs|brand|node_modules|\.dart_tool)\/|\.(png|jpe?g|gif|webp|svg|ico|pdf|ttf|otf|woff2?|mp4|mov|zip|apk|aab|ipa|lottie)$/i;
const DOC_PATH = /\.(md|txt)$/i;

export function pathAllowed(path) {
  // *.example.json files are committed templates without real values, like in .gitignore.
  const template = /\.example\.json$/i.test(path);
  return (template || !BLOCKED_PATH.test(path)) && !NOISE_PATH.test(path);
}
export function isDocsOnly(paths) {
  return paths.length > 0 && paths.every((p) => DOC_PATH.test(p));
}

// Belt and braces: mask anything that looks like a credential or a phone number
// before it leaves GitHub.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI style keys
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /\brzp_(live|test)_[A-Za-z0-9]{8,}/g, // Razorpay key ids
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /(\+91[\s-]?)?\b[6-9]\d{9}\b/g, // Indian mobile numbers
];
const ASSIGNED_SECRET = /(["']?(?:secret|password|api[_-]?key|private[_-]?key|token)["']?\s*[:=]\s*)(["'])[A-Za-z0-9_\-./+=:]{8,}\2/gi;

export function redact(text) {
  let out = String(text);
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out.replace(ASSIGNED_SECRET, (_m, prefix, quote) => `${prefix}${quote}[REDACTED]${quote}`);
}

export function clip(text, maxChars) {
  if (text.length <= maxChars) return { text, clipped: false };
  return { text: `${text.slice(0, maxChars)}\n\n[... clipped at ${maxChars} characters to control cost ...]`, clipped: true };
}

function outputText(json) {
  return (json.output_text ?? (json.output ?? [])
    .flatMap((item) => item.content ?? [])
    .filter((c) => c.type === 'output_text')
    .map((c) => c.text)
    .join('\n') ?? '').trim();
}

async function openai(path, { method = 'GET', body } = {}) {
  const res = await fetch(`https://api.openai.com/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${env('OPENAI_API_KEY')}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(4 * 60 * 1000),
  });
  const json = await res.json().catch(() => ({}));
  return { res, json };
}

// One call to the OpenAI Responses API. Returns { text, usage, webSearches }.
// background: true queues the request at OpenAI and polls it, so a slow answer
// (long reasoning, a whole redesign) never hits an HTTP timeout. OpenAI keeps
// background requests for up to 30 days so they can be polled; the API does not
// train on them. Secrets are filtered and masked before anything is sent.
export async function askGpt({ model, effort, system, user, maxOutputTokens = 8000, tools, textFormat, background = false, maxMinutes = 40 }) {
  if (!env('OPENAI_API_KEY')) throw new Error('OPENAI_API_KEY is not set');
  const body = {
    model,
    input: [
      { role: 'developer', content: system },
      { role: 'user', content: user },
    ],
    max_output_tokens: maxOutputTokens,
    store: background,
    ...(background ? { background: true } : {}),
    ...(effort ? { reasoning: { effort } } : {}),
    ...(tools ? { tools } : {}),
    ...(textFormat ? { text: { format: textFormat } } : {}),
  };
  if (env('GPT_QA_DRY_RUN') === 'true') {
    // Local check of what would be sent, without spending anything.
    const chars = system.length + user.length;
    console.log(`[dry run] would send ${chars} characters (about ${Math.round(chars / 4)} tokens) to ${model}${tools ? ' with ' + tools.map((t) => t.type).join(', ') : ''}`);
    return { text: '', usage: { input_tokens: Math.round(chars / 4), output_tokens: 0 }, dryRun: true };
  }
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let { res, json } = await openai('/responses', { method: 'POST', body });
    if (res.ok && background) {
      const deadline = Date.now() + maxMinutes * 60 * 1000;
      while (['queued', 'in_progress'].includes(json.status) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15_000));
        ({ res, json } = await openai(`/responses/${json.id}`));
        if (!res.ok) break;
      }
      if (res.ok && ['queued', 'in_progress'].includes(json.status)) {
        await openai(`/responses/${json.id}/cancel`, { method: 'POST' }).catch(() => {});
        throw new Error(`GPT did not finish within ${maxMinutes} minutes; the request was cancelled.`);
      }
    }
    if (res.ok && (json.status === 'completed' || json.status === 'incomplete' || !json.status)) {
      return {
        text: outputText(json),
        usage: json.usage ?? {},
        webSearches: json.tool_usage?.web_search?.num_requests ?? 0,
        incomplete: json.status === 'incomplete' ? json.incomplete_details?.reason ?? 'unknown' : '',
      };
    }
    lastError = new Error(`OpenAI ${res.status} ${json.status ?? ''}: ${json?.error?.message ?? 'unknown error'}`);
    // A 4xx (bad key, spend cap reached, bad model name) will not fix itself; a 5xx might.
    if (res.status < 500 && res.ok === false) break;
    await new Promise((r) => setTimeout(r, attempt * 10_000));
  }
  throw lastError;
}

export function estimateCostUsd(model, usage) {
  // US dollars per million tokens (input, output), OpenAI pricing page, December 2026.
  const prices = {
    'gpt-6.2-astra': [8, 40],
    'gpt-6.2-sol': [2, 10],
    'gpt-6.1-terra': [1, 5],
    'gpt-6-luna': [0.1, 0.5],
  };
  const price = prices[model];
  if (!price) return 'unknown (model not in the price table)';
  const cost = ((usage.input_tokens ?? 0) * price[0] + (usage.output_tokens ?? 0) * price[1]) / 1e6;
  return `about $${cost.toFixed(2)}`;
}

// Minimal GitHub REST client using the workflow's short-lived GITHUB_TOKEN.
export async function gh(path, { method = 'GET', body } = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env('GITHUB_TOKEN')}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`GitHub ${method} ${path} -> ${res.status}: ${json.message ?? ''}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Reports can describe security weaknesses, so they are only published where
// the public cannot read them, unless the owner explicitly allows it.
export async function publishingAllowed(repo) {
  if (env('GPT_QA_ALLOW_PUBLIC') === 'true') return { ok: true };
  const info = await gh(`/repos/${repo}`);
  if (info.private) return { ok: true };
  return {
    ok: false,
    reason: `${repo} is a PUBLIC repository, so a GPT report could show anyone where the weak spots are. ` +
      'GPT stays paused until the repository is private (Settings > General > Danger Zone > Change visibility), ' +
      'or until the repository variable GPT_QA_ALLOW_PUBLIC is set to true.',
  };
}

export async function summary(markdown) {
  const file = env('GITHUB_STEP_SUMMARY');
  if (!file) {
    console.log(markdown);
    return;
  }
  const { appendFile } = await import('node:fs/promises');
  await appendFile(file, `${markdown}\n`);
}

// Returns a reason to skip quietly, or '' when GPT may run.
export function skipReason() {
  if (env('GPT_QA_ENABLED') === 'false') return 'GPT QA is switched off (repository variable GPT_QA_ENABLED is false).';
  if (!env('OPENAI_API_KEY')) return 'No OPENAI_API_KEY secret is set yet, so GPT did not run. See docs/GPT-QA-SAFETY-NET.md.';
  return '';
}
