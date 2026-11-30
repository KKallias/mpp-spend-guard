'use strict';

/**
 * v0.3 fail-closed guard: strict config validation (F3), unknown client errors
 * treated as outcome unknown (F4c), challenge snapshot (F10), and audit lines
 * for payment outcomes and reconciliation (F8).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SpendGuard, AuditLog, guardedPay, reconcilePayment } = require('../src');

const tmpAudit = () => new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-fc-')), 'audit.log'));
const base = { perRequestCapMinor: 100, sessionCapMinor: 1000 };
const challenge = (over = {}) => ({ resource: 'https://shop.example/a', amountMinor: 10, recipient: 'shop', ...over });

// --- F3: config validation ------------------------------------------------------

test('F3: caps that are not non-negative integers are rejected at construction', () => {
  for (const bad of [NaN, Infinity, -1, 1.5, '200000', '200,000', null, undefined, 2 ** 53, 10n]) {
    assert.throws(() => new SpendGuard({ ...base, perRequestCapMinor: bad }), /perRequestCapMinor must be/, `perRequestCapMinor=${String(bad)}`);
    assert.throws(() => new SpendGuard({ ...base, sessionCapMinor: bad }), /sessionCapMinor must be/, `sessionCapMinor=${String(bad)}`);
  }
});

test('F3: the exact v0.2 bypass (Number() of a typo) now throws instead of allowing 10^12', () => {
  assert.throws(() => new SpendGuard({ perRequestCapMinor: Number('200,000'), sessionCapMinor: Number(undefined) }));
});

test('F3: windowMs and maxRequestsPerWindow are validated; undefined keeps the defaults', () => {
  for (const bad of [NaN, 0, -5, 1.5, '60000', null]) {
    assert.throws(() => new SpendGuard({ ...base, windowMs: bad }), /windowMs must be/);
    assert.throws(() => new SpendGuard({ ...base, maxRequestsPerWindow: bad }), /maxRequestsPerWindow must be/);
  }
  const guard = new SpendGuard({ ...base, windowMs: undefined, maxRequestsPerWindow: undefined });
  assert.equal(guard.config.windowMs, 60_000);
  assert.equal(guard.config.maxRequestsPerWindow, Infinity);
  assert.equal(new SpendGuard({ ...base, maxRequestsPerWindow: Infinity }).config.maxRequestsPerWindow, Infinity);
});

test('F3: a NaN rate limit can no longer switch the rate limit off', () => {
  assert.throws(() => new SpendGuard({ ...base, maxRequestsPerWindow: Number('thirty') }));
});

test('F3: allowedRecipients must be an array of non-empty strings', () => {
  for (const bad of ['0xabc', [''], [42], {}, [null]]) {
    assert.throws(() => new SpendGuard({ ...base, allowedRecipients: bad }), /allowedRecipients must be/);
  }
  assert.equal(new SpendGuard({ ...base, allowedRecipients: undefined }).config.allowedRecipients, null);
});

test('F3: the validated config cannot be mutated afterwards', () => {
  const list = ['shop'];
  const guard = new SpendGuard({ ...base, allowedRecipients: list });
  list.push('attacker');
  assert.equal(guard.evaluate(challenge({ recipient: 'attacker' })).reason, 'recipient_not_allowlisted');
  assert.throws(() => { 'use strict'; guard.config.perRequestCapMinor = 1e12; });
});

// --- F4c: unknown client errors fail closed ------------------------------------

test('F4c: an error without a pre-signing code is treated as outcome unknown', async () => {
  for (const make of [() => new Error('boom'), () => Object.assign(new Error('x'), { code: 'ECONNRESET' }), () => 'string thrown']) {
    const guard = new SpendGuard(base);
    const auditLog = tmpAudit();
    let calls = 0;
    const client = { async pay() { calls += 1; throw make(); } };
    const first = await guardedPay(client, challenge(), guard, auditLog);
    assert.equal(first.paid, false);
    assert.equal(guard.sessionSpentMinor, 10, 'counted as spent');
    assert.equal(guard.hasPending(), true);
    const second = await guardedPay(client, challenge(), guard, auditLog);
    assert.equal(second.decision.reason, 'pending_reconciliation');
    assert.equal(calls, 1, 'no second payment attempt');
    assert.deepEqual(auditLog.readAll().map((e) => e.reason), ['ok', 'outcome_unknown', 'pending_reconciliation']);
  }
});

test('F4c: TIMEOUT_BEFORE_SIGNING and PAYMENT_FAILED still release the budget', async () => {
  for (const code of ['TIMEOUT_BEFORE_SIGNING', 'PAYMENT_FAILED']) {
    const guard = new SpendGuard(base);
    const client = { async pay() { throw Object.assign(new Error(code), { code }); } };
    const result = await guardedPay(client, challenge(), guard, tmpAudit());
    assert.equal(result.paid, false);
    assert.equal(guard.sessionSpentMinor, 0);
    assert.equal(guard.hasPending(), false);
  }
});

// --- F10: challenge snapshot ------------------------------------------------------

test('F10: a challenge with getters cannot show one recipient to the guard and another to the client', async () => {
  const guard = new SpendGuard({ ...base, allowedRecipients: ['shop'] });
  let reads = 0;
  const tricky = {
    resource: 'https://shop.example/a',
    get amountMinor() { reads += 1; return reads === 1 ? 10 : 1_000_000; },
    get recipient() { return reads <= 1 ? 'shop' : 'attacker'; },
  };
  let seen;
  const client = { async pay(c) { seen = { ...c }; return { status: 200 }; } };
  const result = await guardedPay(client, tricky, guard, tmpAudit());
  assert.equal(result.paid, true);
  assert.equal(seen.amountMinor, 10);
  assert.equal(seen.recipient, 'shop');
  assert.equal(guard.sessionSpentMinor, 10);
});

// --- F8: outcome and reconciliation audit lines -----------------------------------

test('F8: a successful payment writes an outcome line with the settlement reference', async () => {
  const guard = new SpendGuard(base);
  const auditLog = tmpAudit();
  const client = { async pay() { return { status: 200, receipt: { status: 'success', reference: '0xabc' } }; } };
  const result = await guardedPay(client, challenge(), guard, auditLog);
  const [decision, outcome] = auditLog.readAll();
  assert.equal(decision.reason, 'ok');
  assert.equal(outcome.reason, 'paid');
  assert.equal(outcome.paymentId, result.paymentId);
  assert.deepEqual(outcome.outcome, { httpStatus: 200, settlementReference: '0xabc', receiptStatus: 'success' });
  assert.equal(outcome.sessionSpentMinor, 10);
});

test('F8: a payment with no receipt is logged with a null reference, not omitted', async () => {
  const auditLog = tmpAudit();
  await guardedPay({ async pay() { return { status: 200, receipt: null }; } }, challenge(), new SpendGuard(base), auditLog);
  assert.equal(auditLog.readAll()[1].outcome.settlementReference, null);
});

test('F8: reconcilePayment releases or keeps the spend and writes an audit line', async () => {
  for (const settled of [true, false]) {
    const guard = new SpendGuard(base);
    const auditLog = tmpAudit();
    const client = { async pay() { throw Object.assign(new Error('hung'), { code: 'OUTCOME_UNKNOWN' }); } };
    const { paymentId } = await guardedPay(client, challenge(), guard, auditLog);
    assert.equal(reconcilePayment(guard, paymentId, { settled, reference: '0xdef' }, auditLog), true);
    assert.equal(guard.sessionSpentMinor, settled ? 10 : 0);
    assert.equal(guard.hasPending(), false);
    const last = auditLog.readAll().at(-1);
    assert.equal(last.reason, settled ? 'reconciled_settled' : 'reconciled_not_settled');
    assert.equal(last.paymentId, paymentId);
    assert.deepEqual(last.outcome, { settled, settlementReference: '0xdef' });
  }
});

test('F8: reconcilePayment requires an explicit settled flag and ignores unknown ids', () => {
  const guard = new SpendGuard(base);
  const auditLog = tmpAudit();
  assert.throws(() => reconcilePayment(guard, 'x', {}, auditLog), /settled must be true or false/);
  assert.equal(reconcilePayment(guard, 'nope', { settled: false }, auditLog), false);
  assert.deepEqual(auditLog.readAll(), []);
});

test('audit notes are truncated so a hostile server cannot bloat one line', async () => {
  const auditLog = tmpAudit();
  const client = { async pay() { throw Object.assign(new Error('z'.repeat(50_000)), { code: 'PAYMENT_FAILED' }); } };
  await guardedPay(client, challenge(), new SpendGuard(base), auditLog);
  assert.ok(auditLog.readAll()[1].note.length < 1100);
});
