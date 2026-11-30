'use strict';

/** The offline examples must keep working: they are the first thing a new user runs. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const run = (file) => execFileSync(process.execPath, [path.join(__dirname, '..', 'examples', file)], { encoding: 'utf8', timeout: 30_000 });

test('examples/quickstart-offline.js: three paid, then the session cap and allowlist block', () => {
  const out = run('quickstart-offline.js');
  assert.match(out, /call 1: PAID/);
  assert.match(out, /call 4: BLOCKED \(exceeds_session_cap\)/);
  assert.match(out, /unknown payee: BLOCKED \(recipient_not_allowlisted\)/);
});

test('examples/custom-client.js: pre-signing refusal releases, post-signing failure locks until reconciled', () => {
  const out = run('custom-client.js');
  assert.match(out, /refused before signing: PAYMENT_FAILED \| spend 0/);
  assert.match(out, /failed after signing: {3}paid = false \| spend 50 \| pending true/);
  assert.match(out, /retry is blocked: +pending_reconciliation/);
  assert.match(out, /after reconciliation: {3}spend 0 \| pending false/);
});

test('createMppClient is exported from the package entry', () => {
  const { createMppClient } = require('../src');
  assert.equal(typeof createMppClient, 'function');
  const saved = process.env.AGENT_WALLET_PRIVATE_KEY;
  delete process.env.AGENT_WALLET_PRIVATE_KEY;
  try {
    assert.throws(() => createMppClient({}), /requires a private key/);
  } finally {
    if (saved !== undefined) process.env.AGENT_WALLET_PRIVATE_KEY = saved;
  }
});
