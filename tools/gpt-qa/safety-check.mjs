// Weekly GPT red-team of the backend: security rules, Cloud Functions and the
// admin portal. Reads source files only. It never connects to Firebase, so it
// cannot touch real customers, payments or data. The report is opened as a
// GitHub issue (the owner gets an email) and earlier reports are closed.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { askGpt, clip, env, estimateCostUsd, gh, pathAllowed, publishingAllowed, redact, skipReason, summary } from './lib.mjs';

const LABEL = 'gpt-safety-check';
const repo = env('GITHUB_REPOSITORY');
const root = env('GITHUB_WORKSPACE', process.cwd());
const model = env('GPT_QA_SAFETY_MODEL', 'gpt-6.2-astra');
const effort = env('GPT_QA_SAFETY_EFFORT', 'high');
const maxChars = Number(env('GPT_QA_SAFETY_MAX_CHARS', '700000')); // about 175k tokens
const focus = env('FOCUS');

// Ordered by importance: if the budget runs out, the least important is clipped.
const SOURCES = [
  'firebase.json',
  'backend/firebase/firestore.rules',
  'backend/firebase/storage.rules',
  'backend/firebase/functions/src',
  'apps/admin/public',
];

async function collect(path, out) {
  const full = join(root, path);
  const info = await stat(full).catch(() => null);
  if (!info) return;
  if (info.isDirectory()) {
    for (const name of (await readdir(full)).sort()) await collect(join(path, name), out);
    return;
  }
  if (!/\.(rules|mjs|cjs|js|json|html)$/.test(path) || !pathAllowed(path)) return;
  out.push({ path: relative(root, full), text: await readFile(full, 'utf8') });
}

async function previousReports() {
  return gh(`/repos/${repo}/issues?labels=${LABEL}&state=open&per_page=20`).catch(() => []);
}

async function main() {
  const skip = skipReason();
  if (skip) return summary(`### GPT safety check skipped\n${skip}`);
  const gate = await publishingAllowed(repo);
  if (!gate.ok) return summary(`### GPT safety check paused\n${gate.reason}`);

  const files = [];
  for (const source of SOURCES) await collect(source, files);
  const bundle = files.map((f) => `\n\n===== ${f.path} =====\n${f.text}`).join('');
  const { text: code, clipped } = clip(redact(bundle), maxChars);

  const open = await previousReports();
  const last = open[0];
  const system = await readFile(new URL('./prompts/safety-check.md', import.meta.url), 'utf8');
  const user = [
    `Repository ${repo}, branch ${env('GITHUB_REF_NAME')}, commit ${env('GITHUB_SHA').slice(0, 7)}.`,
    focus ? `The owner asked you to focus especially on: ${redact(focus)}` : '',
    last ? `Last week's report (${last.title}):\n${clip(last.body ?? '', 30000).text}` : 'There is no earlier report.',
    clipped ? 'NOTE: the source bundle was clipped for cost. List the files you could not see.' : '',
    `Source files (${files.length}):${code}`,
  ].filter(Boolean).join('\n\n');

  const { text, usage, incomplete } = await askGpt({ model, effort, system, user, maxOutputTokens: 40000, background: true, maxMinutes: 25 });
  if (incomplete) console.warn(`GPT answer incomplete: ${incomplete}`);
  const cost = estimateCostUsd(model, usage);
  const date = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const runUrl = `${env('GITHUB_SERVER_URL', 'https://github.com')}/${repo}/actions/runs/${env('GITHUB_RUN_ID')}`;
  const body = [
    `> Weekly red-team report from GPT (${model}). GPT read the rules and backend code only; it did not connect to Firebase or touch any real data.`,
    '> **Claude checks every finding before anything is changed. Do not act on this report directly.** Ajay approves any backend fix.',
    '',
    text || '_GPT returned an empty answer._',
    '',
    '---',
    `<sub>Files read: ${files.length}${clipped ? ' (clipped for cost)' : ''}. Tokens: ${usage.input_tokens ?? '?'} in, ${usage.output_tokens ?? '?'} out. Cost: ${cost}. [Run log](${runUrl})</sub>`,
  ].join('\n');

  await gh(`/repos/${repo}/labels`, { method: 'POST', body: { name: LABEL, color: '5319e7', description: 'Weekly GPT red-team report' } }).catch(() => {});
  const issue = await gh(`/repos/${repo}/issues`, {
    method: 'POST',
    body: { title: `GPT safety check ${date}`, body, labels: [LABEL] },
  });
  for (const old of open) {
    await gh(`/repos/${repo}/issues/${old.number}/comments`, { method: 'POST', body: { body: `Superseded by #${issue.number}.` } }).catch(() => {});
    await gh(`/repos/${repo}/issues/${old.number}`, { method: 'PATCH', body: { state: 'closed', state_reason: 'completed' } }).catch(() => {});
  }
  await summary(`### GPT safety check posted: #${issue.number}\nModel ${model}, ${cost}.`);
}

main().catch(async (err) => {
  console.error(err);
  await summary(`### GPT safety check could not run\n${err.message}`);
  process.exitCode = 1; // a failed weekly run should be visible in the Actions tab
});
