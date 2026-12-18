#!/usr/bin/env bash
# Run Node service tests against the Python handlers. Usage (repo root):
#   bash backend/firebase/python-parity/run.sh payroll.test.mjs app-dispatch.test.mjs
# Needs: backend/firebase/functions-python/venv, Firebase CLI, Java. No functions emulator.
set -euo pipefail
cd "$(dirname "$0")/../../.."
files="${*:-payroll.test.mjs}"
NODE_TEST_ARGS="${NODE_TEST_ARGS:-}"
firebase --config firebase.python-emulator.json --project demo-wheelio emulators:exec --only auth,firestore,storage \
  "cd backend/firebase && node --import ./python-parity/loader.mjs --test $NODE_TEST_ARGS --test-concurrency=1 $files"
