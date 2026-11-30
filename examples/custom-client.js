'use strict';

/**
 * Writing your own payment client for guardedPay().
 *
 *   node examples/custom-client.js
 *
 * guardedPay() only needs an object with `async pay(challenge, opts)`. What
 * matters for safety is how your client FAILS, because that decides whether
 * the budget is released or held:
 *
 *   error.code === 'TIMEOUT_BEFORE_SIGNING'  nothing was signed, budget released
 *   error.code === 'PAYMENT_FAILED'          nothing was signed, budget released
 *   anything else, including no code         the payment MAY have happened:
 *                                            amount counted as spent, resource
 *                                            locked until reconcilePayment()
 *
 * Only use the first two codes when you are certain no payment credential left
 * your process. When in doubt, throw without a code and reconcile by hand.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SpendGuard, AuditLog, guardedPay, reconcilePayment } = require('../src');

function coded(message, code) {
  return Object.assign(new Error(message), { code });
}

const client = {
  async pay(challenge) {
    if (challenge.resource.endsWith('/refused')) {
      // We checked the quote and refused before signing anything.
      throw coded('quote not acceptable, nothing signed', 'PAYMENT_FAILED');
    }
    if (challenge.resource.endsWith('/hangs')) {
      // We signed and sent a credential, then the connection dropped.
      throw new Error('connection reset after credential was sent');
    }
    return { status: 200, receipt: { status: 'success', reference: '0xexample' } };
  },
};

async function main() {
  const guard = new SpendGuard({ perRequestCapMinor: 100, sessionCapMinor: 1_000 });
  const auditLog = new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-custom-')), 'audit.log'));
  const base = { amountMinor: 50, recipient: 'shop' };

  const refused = await guardedPay(client, { ...base, resource: 'https://api.example/refused' }, guard, auditLog);
  console.log('refused before signing:', refused.error.code, '| spend', guard.sessionSpentMinor);

  const hung = await guardedPay(client, { ...base, resource: 'https://api.example/hangs' }, guard, auditLog);
  console.log('failed after signing:   paid =', hung.paid, '| spend', guard.sessionSpentMinor, '| pending', guard.hasPending());

  const retry = await guardedPay(client, { ...base, resource: 'https://api.example/hangs' }, guard, auditLog);
  console.log('retry is blocked:      ', retry.decision.reason);

  // A human checks the chain, finds no transfer, and releases the amount.
  reconcilePayment(guard, hung.paymentId, { settled: false, note: 'no transfer found on explorer' }, auditLog);
  console.log('after reconciliation:   spend', guard.sessionSpentMinor, '| pending', guard.hasPending());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
