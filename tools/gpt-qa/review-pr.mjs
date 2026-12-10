// GPT second-opinion review of one pull request. Posts or updates ONE comment.
// Reads the diff through the GitHub API (no code from the PR is executed).
import { readFile } from 'node:fs/promises';
import { askGpt, clip, env, estimateCostUsd, gh, isDocsOnly, pathAllowed, publishingAllowed, redact, skipReason, summary } from './lib.mjs';

const MARKER = '<!-- gpt-qa-review -->';
const repo = env('GITHUB_REPOSITORY');
const pr = Number(env('PR_NUMBER'));
const model = env('GPT_QA_REVIEW_MODEL', 'gpt-6.2-sol');
const effort = env('GPT_QA_REVIEW_EFFORT', 'high');
const maxChars = Number(env('GPT_QA_REVIEW_MAX_CHARS', '240000')); // about 60k tokens

async function listFiles() {
  const files = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await gh(`/repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`);
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
}

async function upsertComment(body) {
  const comments = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await gh(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    comments.push(...batch);
    if (batch.length < 100) break;
  }
  const mine = comments.find((c) => c.user?.type === 'Bot' && c.body?.includes(MARKER));
  if (mine) await gh(`/repos/${repo}/issues/comments/${mine.id}`, { method: 'PATCH', body: { body } });
  else await gh(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: { body } });
}

async function main() {
  const skip = skipReason();
  if (skip) return summary(`### GPT review skipped\n${skip}`);
  const gate = await publishingAllowed(repo);
  if (!gate.ok) return summary(`### GPT review paused\n${gate.reason}`);

  const prInfo = await gh(`/repos/${repo}/pulls/${pr}`);
  const files = await listFiles();
  const paths = files.map((f) => f.filename);
  if (isDocsOnly(paths)) return summary('### GPT review skipped\nThis pull request only changes documentation.');

  const sent = [];
  const withheld = [];
  let diff = '';
  for (const f of files) {
    if (!pathAllowed(f.filename)) { withheld.push(f.filename); continue; }
    if (!f.patch) { withheld.push(`${f.filename} (no text diff)`); continue; }
    sent.push(f.filename);
    diff += `\n\n===== ${f.filename} (${f.status}, +${f.additions} -${f.deletions}) =====\n${f.patch}`;
  }
  if (!sent.length) return summary('### GPT review skipped\nNo reviewable code in this pull request.');

  const { text: clippedDiff, clipped } = clip(redact(diff), maxChars);
  const system = await readFile(new URL('./prompts/pr-review.md', import.meta.url), 'utf8');
  const user = [
    `Pull request #${pr}: ${redact(prInfo.title)}`,
    `Target branch: ${prInfo.base.ref}. Files changed: ${files.length}.`,
    `Description from the author:\n${redact(clip(prInfo.body ?? '(none)', 4000).text)}`,
    clipped ? 'NOTE: the diff was clipped for cost. Say which areas you could not see.' : '',
    `Diff:\n${clippedDiff}`,
  ].join('\n\n');

  const { text, usage } = await askGpt({ model, effort, system, user, maxOutputTokens: 16000, background: true, maxMinutes: 15 });
  const cost = estimateCostUsd(model, usage);
  const footer = [
    '',
    '---',
    `<sub>Independent second review by GPT (${model}) for Claude, Aman and Ajay. Comment-only: GPT cannot approve, merge or push. ` +
      `Claude checks each finding before acting on it. Files reviewed: ${sent.length}` +
      `${withheld.length ? `, withheld (secrets, lockfiles, binaries): ${withheld.length}` : ''}${clipped ? ', diff clipped for cost' : ''}. ` +
      `Cost: ${cost}. Re-runs update this same comment.</sub>`,
  ].join('\n');
  await upsertComment(`${MARKER}\n### GPT second review\n\n${text || '_GPT returned an empty answer._'}\n${footer}`);
  await summary(`### GPT review posted on #${pr}\nModel ${model}, ${usage.input_tokens ?? '?'} tokens in, ${usage.output_tokens ?? '?'} out, ${cost}.`);
}

main().catch(async (err) => {
  // A GPT failure must never block a merge or look like a failed test. Report and exit cleanly.
  console.error(err);
  await summary(`### GPT review could not run\n${err.message}`);
});
