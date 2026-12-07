// Offline checks for the GPT QA helpers: nothing here calls OpenAI or GitHub.
// Run with: node tools/gpt-qa/selftest.mjs
import assert from 'node:assert/strict';
import { clip, isDocsOnly, pathAllowed, redact } from './lib.mjs';

// Secrets and private config never leave GitHub.
for (const p of ['.env', 'apps/x/.env.local', 'apps/flutter/customer/android/app/google-services.json',
  'ios/Runner/GoogleService-Info.plist', 'keys/AuthKey_ABC.p8', 'upload.jks', 'backend/firebase/operations.json',
  'apps/flutter/customer/env/live.json', 'firebase-service-account.json', 'functions/.secret.local']) {
  assert.equal(pathAllowed(p), false, `${p} must be blocked`);
}
for (const p of ['pnpm-lock.yaml', 'build/web/main.dart.js', 'designs/a.png', 'release/store/x.md']) {
  assert.equal(pathAllowed(p), false, `${p} is noise`);
}
for (const p of ['backend/firebase/firestore.rules', 'backend/firebase/functions/src/service.mjs',
  'apps/flutter/captain/lib/main.dart', 'backend/firebase/operations.example.json', 'apps/flutter/customer/env/live.example.json']) {
  assert.equal(pathAllowed(p), true, `${p} should be reviewable`);
}

assert.equal(isDocsOnly(['docs/A.md', 'README.md']), true);
assert.equal(isDocsOnly(['docs/A.md', 'a.mjs']), false);

const leaky = [
  'const key = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";',
  'apiKey: "AIzaSyA1234567890abcdefghijklmnopqrstu"',
  'razorpay rzp_live_AbCdEf123456',
  'call +91 9876543210 or 9876543210',
  'password = "hunter2hunter2"',
  '-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----',
].join('\n');
const clean = redact(leaky);
for (const secret of ['sk-proj-abc', 'AIzaSyA', 'rzp_live_', '9876543210', 'hunter2', 'MIIEvQ']) {
  assert.equal(clean.includes(secret), false, `${secret} leaked: ${clean}`);
}
assert.equal(redact('const total = amount * 100; // paise'), 'const total = amount * 100; // paise');

assert.equal(clip('abcdef', 10).clipped, false);
assert.equal(clip('abcdef', 3).clipped, true);

console.log('gpt-qa selftest: all checks passed');
