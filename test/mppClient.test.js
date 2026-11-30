'use strict';

/**
 * Tests for the real mppx-backed client. These exercise the parts we own —
 * the price-ceiling enforcement and receipt decoding — without touching the
 * network: a fake MPP-protected server is served over loopback, and mppx's
 * real 402 handling runs against it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generatePrivateKey } = require('viem/accounts');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMppClient, decodeReceipt } = require('../src/mppClient');
const { SpendGuard, AuditLog, guardedPay } = require('../src');

/**
 * Serves a 402 quoting `amount`, so we can assert what the client does with
 * the quote. Payment itself is never completed — the ceiling check must fire
 * before any credential is signed, which is exactly what we're testing.
 */
function startChallengeServer(amount) {
  const request = Buffer.from(
    JSON.stringify({
      amount: String(amount),
      currency: '0x20c0000000000000000000000000000000000000',
      methodDetails: { chainId: 42431, feePayer: true },
      recipient: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    }),
  ).toString('base64url');

  const server = http.createServer((req, res) => {
    res.writeHead(402, {
      'content-type': 'application/problem+json',
      'www-authenticate': `Payment id="test-challenge", realm="localhost", method="tempo", intent="charge", request="${request}"`,
    });
    res.end(JSON.stringify({ status: 402, title: 'Payment Required' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/paid` });
    });
  });
}

test('refuses to sign when the live challenge quotes more than the guard approved', async () => {
  const { server, url } = await startChallengeServer(500_000); // server wants $0.50
  try {
    const client = createMppClient({ privateKey: generatePrivateKey() });

    await assert.rejects(
      () => client.pay({ resource: url, amountMinor: 100_000 }), // guard approved $0.10
      /asks for 500000 but the guard only approved 100000/,
    );
  } finally {
    server.close();
  }
});

// RPC endpoint that refuses connections: lets mppx start signing without ever
// reaching a real chain, so these tests stay offline and deterministic.
const DEAD_RPC = 'http://127.0.0.1:9';
const offlineClient = (extra = {}) => createMppClient({ privateKey: generatePrivateKey(), rpcUrl: DEAD_RPC, ...extra });

test('does not reject when the live challenge quotes at or below the approved amount', async () => {
  const { server, url } = await startChallengeServer(100_000);
  try {
    const client = offlineClient();

    // The ceiling check passes, so mppx proceeds to sign and retry. The fake
    // server always replies 402, so pay() surfaces that instead — proving the
    // failure came from settlement, not from the ceiling check.
    await assert.rejects(
      () => client.pay({ resource: url, amountMinor: 100_000 }),
      (err) => {
        assert.doesNotMatch(err.message, /guard only approved/);
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test('requires a private key', () => {
  const saved = process.env.AGENT_WALLET_PRIVATE_KEY;
  delete process.env.AGENT_WALLET_PRIVATE_KEY;
  try {
    assert.throws(() => createMppClient(), /requires a private key/);
  } finally {
    if (saved !== undefined) process.env.AGENT_WALLET_PRIVATE_KEY = saved;
  }
});

test('decodes a Payment-Receipt header into the settlement reference', () => {
  const receipt = {
    method: 'tempo',
    status: 'success',
    reference: '0xd0a0c30d6ac30bf66c527cd9e754b5f2616a018c0310eb7c0ab95899a3063943',
  };
  const header = Buffer.from(JSON.stringify(receipt)).toString('base64url');

  assert.deepEqual(decodeReceipt(header), receipt);
});

test('decodeReceipt returns null for a missing or unreadable header', () => {
  assert.equal(decodeReceipt(null), null);
  assert.equal(decodeReceipt('not-valid-base64-json'), null);
});

// --- Day 4: fail closed + timeout ---------------------------------------------

/** Accepts connections and never responds. */
function startHangingServer() {
  const sockets = new Set();
  const server = http.createServer(() => { /* never respond */ });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const close = () => { for (const s of sockets) s.destroy(); server.close(); };
      resolve({ close, url: `http://127.0.0.1:${port}/paid` });
    });
  });
}

test('hanging endpoint → TIMEOUT_BEFORE_SIGNING, nothing recorded as spent', async () => {
  const { close, url } = await startHangingServer();
  try {
    const client = createMppClient({ privateKey: generatePrivateKey() });
    await assert.rejects(
      () => client.pay({ resource: url, amountMinor: 100_000 }, { timeoutMs: 300 }),
      (err) => err.code === 'TIMEOUT_BEFORE_SIGNING',
    );

    const guard = new SpendGuard({ perRequestCapMinor: 200_000, sessionCapMinor: 1_000_000 });
    const auditLog = new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-guard-')), 'audit.log'));
    const result = await guardedPay(client, { resource: url, amountMinor: 100_000 }, guard, auditLog, { timeoutMs: 300 });
    assert.equal(result.paid, false);
    assert.equal(result.error.code, 'TIMEOUT_BEFORE_SIGNING');
    assert.deepEqual(auditLog.readAll().map((e) => e.reason), ['ok', 'timeout_before_signing']);
    assert.equal(guard.sessionSpentMinor, 0);
    assert.equal(guard.hasPending(), false);
  } finally {
    close();
  }
});

test('missing or NaN ceiling → onChallenge refuses to sign', async () => {
  const { server, url } = await startChallengeServer(100_000);
  try {
    const client = createMppClient({ privateKey: generatePrivateKey() });
    for (const amountMinor of [undefined, NaN, 1.5, -1, '100000']) {
      await assert.rejects(
        () => client.pay({ resource: url, amountMinor }),
        (err) => {
          assert.match(err.message, /no valid approved amount — refusing to sign/);
          assert.equal(err.code, 'PAYMENT_FAILED');
          return true;
        },
        `ceiling ${String(amountMinor)} should be refused`,
      );
    }
  } finally {
    server.close();
  }
});

// --- Hardening: recipient + currency pinned at signing time --------------------

const LIVE_RECIPIENT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const LIVE_CURRENCY = '0x20c0000000000000000000000000000000000000';

test('refuses to sign when the live challenge names a different recipient', async () => {
  const { server, url } = await startChallengeServer(100_000);
  try {
    const client = createMppClient({ privateKey: generatePrivateKey() });
    await assert.rejects(
      () => client.pay({
        resource: url,
        amountMinor: 100_000,
        recipient: '0x000000000000000000000000000000000000dEaD', // what the guard approved
        currency: LIVE_CURRENCY,
      }),
      (err) => {
        assert.match(err.message, /recipient is .* but the guard approved .* — refusing to sign/);
        assert.equal(err.code, 'PAYMENT_FAILED');
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test('refuses to sign when the live challenge switches currency', async () => {
  const { server, url } = await startChallengeServer(100_000);
  try {
    const client = createMppClient({ privateKey: generatePrivateKey() });
    await assert.rejects(
      () => client.pay({
        resource: url,
        amountMinor: 100_000,
        recipient: LIVE_RECIPIENT,
        currency: '0x20c0000000000000000000000000000000000001',
      }),
      (err) => {
        assert.match(err.message, /currency is .* but the guard approved .* — refusing to sign/);
        assert.equal(err.code, 'PAYMENT_FAILED');
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test('matching recipient and currency pass the signing-time check (any casing)', async () => {
  const { server, url } = await startChallengeServer(100_000);
  try {
    const client = offlineClient();
    // The fake server always answers 402, so pay() still fails — but at
    // settlement, not at the recipient/currency/ceiling checks.
    await assert.rejects(
      () => client.pay({
        resource: url,
        amountMinor: 100_000,
        recipient: LIVE_RECIPIENT.toLowerCase(),
        currency: LIVE_CURRENCY,
      }),
      (err) => {
        assert.doesNotMatch(err.message, /refusing to sign/);
        return true;
      },
    );
  } finally {
    server.close();
  }
});
