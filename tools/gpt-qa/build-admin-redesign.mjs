// GPT builds its own version of the admin portal, as a competing design for
// Aman to compare with Claude's. GPT returns files as JSON; this script checks
// every path and writes them ONLY under apps/admin/gpt/. The workflow then
// commits them to the gpt/admin-redesign branch. Nothing is deployed, and
// staging, dev and main are never written.
//
// Usage: node build-admin-redesign.mjs <work-dir> <out-dir>
//   work-dir: checkout of the branch GPT starts from (staging, or its own branch)
//   out-dir:  empty folder where the checked files are written
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { askGpt, env, estimateCostUsd, redact, skipReason, summary } from './lib.mjs';

const [work, out] = process.argv.slice(2);
const model = env('GPT_QA_BUILD_MODEL', 'gpt-6.2-astra');
const effort = env('GPT_QA_BUILD_EFFORT', 'high');
const feedback = env('FEEDBACK');
const ROOT = 'apps/admin/gpt/';
const ALLOWED_EXT = /\.(html|css|mjs|js|md|json|svg)$/;
const MAX_FILE = 400_000;
const MAX_TOTAL = 2_000_000;

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'files'],
  properties: {
    summary: { type: 'string' },
    files: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content'],
        properties: { path: { type: 'string' }, content: { type: 'string' } },
      },
    },
  },
};

async function readTree(dir, prefix = '') {
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix + e.name;
    if (e.isDirectory()) files.push(...(await readTree(join(dir, e.name), `${rel}/`)));
    else if (ALLOWED_EXT.test(e.name) && (await stat(join(dir, e.name))).size < MAX_FILE) {
      files.push({ path: rel, text: await readFile(join(dir, e.name), 'utf8') });
    }
  }
  return files;
}

export function checkFiles(files) {
  const accepted = [];
  const rejected = [];
  let total = 0;
  for (const f of files ?? []) {
    const path = normalize(String(f.path ?? '')).replace(/^\/+/, '');
    const content = String(f.content ?? '');
    const why =
      !path.startsWith(ROOT) ? 'outside apps/admin/gpt/' :
      path.includes('..') ? 'path escapes the folder' :
      !ALLOWED_EXT.test(path) ? 'file type not allowed' :
      content.length > MAX_FILE ? 'file too large' :
      total + content.length > MAX_TOTAL ? 'total size limit reached' : '';
    if (why) { rejected.push(`${f.path}: ${why}`); continue; }
    total += content.length;
    // Masks anything that looks like a key or a real mobile number.
    accepted.push({ path, content: redact(content) });
  }
  return { accepted, rejected };
}

async function main() {
  const skip = skipReason();
  if (skip) { await summary(`### GPT redesign skipped\n${skip}`); process.exitCode = 1; return; }

  const current = await readTree(join(work, 'apps/admin/public'));
  const previous = await readTree(join(work, ROOT));
  const index = await readFile(join(work, 'backend/firebase/functions/src/index.mjs'), 'utf8').catch(() => '');
  const callables = index.split('\n').filter((l) => /^export const \w+ = (callable|onRequest|onCall)/.test(l)).join('\n');
  const system = await readFile(new URL('./prompts/admin-redesign.md', import.meta.url), 'utf8');
  const user = [
    previous.length
      ? `This is a REVISION of your own earlier version (included below as "Your previous version"). Keep what works and change what the feedback asks. Return the complete set of files again.`
      : 'This is your first version.',
    feedback ? `Feedback from Aman and Claude for this round:\n${redact(feedback)}` : '',
    `Backend functions that exist today (Firebase callables in asia-south1):\n${callables}`,
    `The CURRENT admin portal, for reference only (what exists and what Aman finds redundant). Do not edit these files:\n${current.map((f) => `\n===== apps/admin/public/${f.path} =====\n${redact(f.text)}`).join('')}`,
    previous.length ? `Your previous version:\n${previous.map((f) => `\n===== ${ROOT}${f.path} =====\n${f.text}`).join('')}` : '',
  ].filter(Boolean).join('\n\n');

  const result = await askGpt({
    model, effort, system, user,
    maxOutputTokens: 100_000,
    tools: [{ type: 'web_search' }],
    textFormat: { type: 'json_schema', name: 'admin_redesign', schema, strict: true },
    background: true,
    maxMinutes: 45,
  });
  if (result.dryRun) { console.log('[dry run] stopping before writing files'); return; }
  if (result.incomplete) throw new Error(`GPT stopped early (${result.incomplete}); nothing was written. Try again or lower the scope.`);

  let parsed;
  try { parsed = JSON.parse(result.text); } catch { throw new Error('GPT did not return valid JSON; nothing was written.'); }
  const { accepted, rejected } = checkFiles(parsed.files);
  if (!accepted.some((f) => f.path === `${ROOT}index.html`)) throw new Error('GPT returned no apps/admin/gpt/index.html; nothing was written.');

  for (const f of accepted) {
    const target = join(out, f.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, f.content);
  }
  const cost = estimateCostUsd(model, result.usage);
  const run = [
    `# GPT redesign run`,
    '',
    `- Date: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`,
    `- Model: ${model} (reasoning ${effort}), web searches: ${result.webSearches}`,
    `- Tokens: ${result.usage.input_tokens ?? '?'} in, ${result.usage.output_tokens ?? '?'} out. Cost: ${cost} plus web search fees.`,
    `- Files written: ${accepted.length}${rejected.length ? `; refused: ${rejected.join('; ')}` : ''}`,
    feedback ? `- Feedback given this round: ${redact(feedback)}` : '- First version.',
    '',
    '## GPT\'s summary for Aman',
    '',
    parsed.summary,
    '',
  ].join('\n');
  await writeFile(join(out, ROOT, 'GPT-RUN.md'), run);
  await writeFile(join(out, 'pr-summary.md'), parsed.summary);
  await summary(`### GPT redesign ready\n${run}`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  main().catch(async (err) => {
    console.error(err);
    await summary(`### GPT redesign could not finish\n${err.message}`);
    process.exitCode = 1;
  });
}
