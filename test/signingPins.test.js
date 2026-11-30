'use strict';

/**
 * Signing-time pins added in v0.3: method/intent, chain, splits, strict amount
 * parsing, and how failures after signing are classified. All offline: a
 * loopback 402 server stands in for the MPP endpoint, a refusing port stands in
 * for the RPC, and a stubbed mppx covers the post-signing paths that would
 * otherwise need a real chain.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { generatePrivateKey } = require('viem/accounts');

const { createMppClient, DEFAULT_CHAIN_ID } = require('../src/mppClient');
const { SpendGuard, AuditLog, guardedPay } = require('../src');

const SHOP = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ATTACKER = '0x000000000000000000000000000000000000dEaD';
const PATHUSD = '0x20c0000000000000000000000000000000000000';
const DEAD_RPC = 'http://127.0.0.1:9';

const approved = (url, over = {}) => ({ resource: url, amountMinor: 100_000, recipient: SHOP, currency: PATHUSD, ...over });
const offlineClient = (extra = {}) => createMppClient({ privateKey: generatePrivateKey(), rpcUrl: DEAD_RPC, ...extra });
const tmpAudit = () => new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-pins-')), 'audit.log'));

/** Loopback server that always answers 402 with the given request and intent. */
function serve402({ request, intent = 'charge', method = 'tempo' }) {
  const encoded = Buffer.from(JSON.stringify(request)).toString('base64url');
  const server = http.createServer((req, res) => {
    res.writeHead(402, {
      'www-authenticate': `Payment id="pins", realm="localhost", method="${method}", intent="${intent}", request="${encoded}"`,
    });
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, url: `http://127.0.0.1:${server.address().port}/paid` })));
}

/** Loopback "RPC" that counts requests and answers nothing useful. */
function serveRpcSpy() {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(500);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, url: `http://127.0.0.1:${server.address().port}/`, hits: () => hits })));
}

const baseRequest = (over = {}) => ({
  amount: '100000',
  currency: PATHUSD,
  recipient: SHOP,
  methodDetails: { chainId: DEFAULT_CHAIN_ID, feePayer: true },
  ...over,
});

async function expectRefused(request, pattern, { intent } = {}) {
  const { server, url } = await serve402({ request, intent });
  const rpc = await serveRpcSpy();
  try {
    const client = createMppClient({ privateKey: generatePrivateKey(), rpcUrl: rpc.url });
    await assert.rejects(() => client.pay(approved(url)), (err) => {
      assert.equal(err.code, 'PAYMENT_FAILED');
      assert.match(err.message, pattern);
      return true;
    });
    assert.equal(rpc.hits(), 0, 'nothing may be prepared or signed');
  } finally {
    server.close();
    rpc.server.close();
  }
}

test('F1: refuses a challenge that splits the payment to another address', async () => {
  await expectRefused(
    baseRequest({ methodDetails: { chainId: DEFAULT_CHAIN_ID, feePayer: true, splits: [{ recipient: ATTACKER, amount: '99999' }] } }),
    /splits the payment .* refusing to sign/,
  );
});

test('F1: refuses even a split to the allowlisted recipient, and a malformed splits field', async () => {
  await expectRefused(
    baseRequest({ methodDetails: { chainId: DEFAULT_CHAIN_ID, splits: [{ recipient: SHOP, amount: '1' }] } }),
    /splits the payment/,
  );
  await expectRefused(baseRequest({ methodDetails: { chainId: DEFAULT_CHAIN_ID, splits: 'x' } }), /splits the payment/);
});

test('F1: guardedPay with a split challenge records no spend and logs the refusal', async () => {
  const { server, url } = await serve402({
    request: baseRequest({ methodDetails: { chainId: DEFAULT_CHAIN_ID, splits: [{ recipient: ATTACKER, amount: '99999' }] } }),
  });
  try {
    const guard = new SpendGuard({ perRequestCapMinor: 200_000, sessionCapMinor: 1_000_000, allowedRecipients: [SHOP] });
    const auditLog = tmpAudit();
    const result = await guardedPay(offlineClient(), approved(url), guard, auditLog);
    assert.equal(result.paid, false);
    assert.equal(result.error.code, 'PAYMENT_FAILED');
    assert.equal(guard.sessionSpentMinor, 0);
    assert.equal(guard.hasPending(), false);
    assert.deepEqual(auditLog.readAll().map((e) => e.reason), ['ok', 'payment_failed']);
  } finally {
    server.close();
  }
});

test('F2: refuses a challenge for another chain (Tempo mainnet)', async () => {
  // Either our onChallenge hook refuses it, or (mppx >= 0.22) mppx itself finds
  // no method configured for that chain and refuses before calling the hook.
  // expectRefused still asserts PAYMENT_FAILED and that nothing was signed.
  await expectRefused(
    baseRequest({ methodDetails: { chainId: 4217, feePayer: true } }),
    /chain 4217 but the client is pinned to 42431|No method found for challenges: tempo\.charge/,
  );
});

test('F2: a challenge with no chainId is prepared on the pinned chain RPC, never the default', async () => {
  const { server, url } = await serve402({ request: baseRequest({ methodDetails: { feePayer: true } }) });
  const rpc = await serveRpcSpy();
  try {
    const client = createMppClient({ privateKey: generatePrivateKey(), rpcUrl: rpc.url });
    assert.equal(client.chainId, 42431);
    await assert.rejects(() => client.pay(approved(url), { timeoutMs: 10_000 }), (err) => {
      // Signing started, then the (fake) RPC failed: outcome unknown, fail closed.
      assert.equal(err.code, 'OUTCOME_UNKNOWN');
      return true;
    });
    assert.ok(rpc.hits() > 0, 'the configured RPC must be the one used');
  } finally {
    server.close();
    rpc.server.close();
  }
});

test('F2: TEMPO_RPC_URL is used when no rpcUrl option is given', async () => {
  const { server, url } = await serve402({ request: baseRequest() });
  const rpc = await serveRpcSpy();
  const saved = process.env.TEMPO_RPC_URL;
  process.env.TEMPO_RPC_URL = rpc.url;
  try {
    const client = createMppClient({ privateKey: generatePrivateKey() });
    await assert.rejects(() => client.pay(approved(url), { timeoutMs: 10_000 }));
    assert.ok(rpc.hits() > 0);
  } finally {
    if (saved === undefined) delete process.env.TEMPO_RPC_URL; else process.env.TEMPO_RPC_URL = saved;
    server.close();
    rpc.server.close();
  }
});

test('F2: rejects an invalid chainId option', () => {
  for (const chainId of [0, -1, 1.5, NaN, '42431']) {
    assert.throws(() => createMppClient({ privateKey: generatePrivateKey(), chainId }), /chainId must be a positive integer/);
  }
});

test('F5: a session-intent challenge is never signed', async () => {
  await expectRefused(
    baseRequest({ suggestedDeposit: '1000000000000' }),
    /No method found|only "tempo.charge" is allowed/,
    { intent: 'session' },
  );
});

test('F5: the hook itself refuses anything but tempo.charge', async () => {
  for (const [method, intent] of [['tempo', 'session'], ['tempo', 'subscription'], ['stripe', 'charge']]) {
    const client = createMppClient({
      privateKey: generatePrivateKey(),
      mppxFactory: (config) => ({
        fetch: async () => {
          await config.onChallenge({ method, intent, request: baseRequest() }, {});
          return new Response('should not get here', { status: 200 });
        },
      }),
    });
    await assert.rejects(() => client.pay(approved('https://shop.example/paid')), (err) => {
      assert.equal(err.code, 'PAYMENT_FAILED');
      assert.match(err.message, /only "tempo.charge" is allowed/);
      return true;
    });
  }
});

test('F11: malformed live amounts are refused', async () => {
  for (const amount of ['', '1e5', '0x10', '-1', '100000.0', ' 100000', null, 1.5]) {
    // mppx's own schema may reject some of these first; either way nothing is signed.
    await expectRefused(baseRequest({ amount }), /no readable amount|Invalid|expected/i);
  }
});

// --- Failures after signing (stubbed mppx) ------------------------------------

const LIVE_CHALLENGE = {
  method: 'tempo',
  intent: 'charge',
  request: baseRequest(),
};

/** mppx stand-in: runs our onChallenge hook (as mppx would), then returns `respond()`. */
function stubbedClient(respond) {
  return createMppClient({
    privateKey: generatePrivateKey(),
    mppxFactory: (config) => ({
      fetch: async () => {
        const credential = await config.onChallenge(LIVE_CHALLENGE, { createCredential: async () => 'cred' });
        assert.equal(credential, undefined);
        return respond();
      },
    }),
  });
}

test('F4a: a 402 after the credential was sent is OUTCOME_UNKNOWN and locks the resource', async () => {
  const client = stubbedClient(() => new Response('x'.repeat(5000), { status: 402 }));
  const guard = new SpendGuard({ perRequestCapMinor: 200_000, sessionCapMinor: 1_000_000 });
  const auditLog = tmpAudit();
  const result = await guardedPay(client, approved('https://shop.example/paid'), guard, auditLog);
  assert.equal(result.paid, false);
  assert.equal(result.error.code, 'OUTCOME_UNKNOWN');
  assert.ok(result.error.message.length < 800, 'server text is truncated');
  assert.equal(guard.sessionSpentMinor, 100_000, 'counted as spent, fail closed');
  assert.equal(guard.hasPending(), true);
  const retry = guard.evaluate(approved('https://shop.example/paid'));
  assert.equal(retry.reason, 'pending_reconciliation');
  assert.deepEqual(auditLog.readAll().map((e) => e.reason), ['ok', 'outcome_unknown']);
});

test('F4b: a body that fails after a 200 is OUTCOME_UNKNOWN, not payment_failed', async () => {
  const client = stubbedClient(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
      controller.error(new Error('socket hang up'));
    },
  }), { status: 200, headers: { 'payment-receipt': 'abc' } }));
  const guard = new SpendGuard({ perRequestCapMinor: 200_000, sessionCapMinor: 1_000_000 });
  const result = await guardedPay(client, approved('https://shop.example/paid'), guard, tmpAudit());
  assert.equal(result.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(guard.sessionSpentMinor, 100_000);
  assert.equal(guard.hasPending(), true);
});

test('oversized response bodies are truncated, not buffered whole', async () => {
  const client = createMppClient({
    privateKey: generatePrivateKey(),
    maxResponseBytes: 16,
    mppxFactory: (config) => ({
      fetch: async () => {
        await config.onChallenge(LIVE_CHALLENGE, {});
        return new Response('y'.repeat(10_000), { status: 200 });
      },
    }),
  });
  const receipt = await client.pay(approved('https://shop.example/paid'));
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body, 'y'.repeat(16));
  assert.equal(receipt.bodyTruncated, true);
});

test('a 402 with nothing signed stays PAYMENT_FAILED', async () => {
  const client = createMppClient({
    privateKey: generatePrivateKey(),
    mppxFactory: () => ({ fetch: async () => new Response('no', { status: 402 }) }),
  });
  await assert.rejects(() => client.pay(approved('https://shop.example/paid')), (err) => err.code === 'PAYMENT_FAILED');
});
