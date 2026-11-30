'use strict';

const crypto = require('node:crypto');
const { SpendGuard } = require('./spendGuard');
const { AuditLog } = require('./auditLog');

/**
 * guardedPay — the main entry point.
 *
 * Wraps a real MPP payment call with a SpendGuard check + audit logging.
 * `mppClient` is intentionally abstract here (dependency injection) so this
 * module has zero network dependency and can be unit-tested without mppx
 * installed. In your real agent, pass an object with a `.pay(challenge, opts)`
 * method backed by the actual mppx SDK — see src/mppClient.js.
 *
 * Failure handling (never throws for payment failures). Only errors that
 * explicitly say nothing was signed release the budget; everything else fails
 * closed:
 *  - TIMEOUT_BEFORE_SIGNING → nothing paid; no spend recorded.
 *  - PAYMENT_FAILED         → nothing signed; no spend recorded.
 *  - OUTCOME_UNKNOWN, or an error with any other code or no code at all →
 *    amount counted as spent and held as pending; the guard blocks further
 *    payments to the same resource until reconcilePayment() (or
 *    guard.reconcile(paymentId, { settled })) is called.
 *
 * The challenge is copied once at entry, so the values the guard approves are
 * exactly the values handed to the client.
 *
 * @param {object} mppClient        Must expose an async pay(challenge, opts) -> Receipt.
 * @param {object} challenge        The MPP Challenge (402 response) describing the charge.
 * @param {SpendGuard} guard        A SpendGuard instance (create once per session).
 * @param {AuditLog} [auditLog]     Optional; defaults to ./audit.log in cwd.
 * @param {object} [payOpts]        Passed through to mppClient.pay (e.g. { timeoutMs }).
 * @returns {Promise<{paid: boolean, paymentId: string, receipt?: object, decision: object, error?: Error}>}
 */
async function guardedPay(mppClient, challengeInput, guard, auditLog = new AuditLog(), payOpts) {
  const paymentId = crypto.randomUUID();
  // Read every field exactly once: getters or a Proxy must not be able to show
  // one recipient or amount to the guard and another to the client.
  const challenge = Object.freeze({ ...challengeInput });
  const decision = guard.evaluate(challenge);
  auditLog.record({ challenge, decision, paymentId });

  if (!decision.allowed) {
    return { paid: false, paymentId, decision };
  }

  // Reserve in the same tick as evaluate() — no await in between — so parallel
  // guardedPay() calls see each other's in-flight amounts.
  guard.reserve(challenge.amountMinor);

  let receipt;
  try {
    receipt = await mppClient.pay(challenge, payOpts);
  } catch (error) {
    guard.release(challenge.amountMinor);
    const code = error && error.code;
    let reason;
    let note;
    if (code === 'TIMEOUT_BEFORE_SIGNING') {
      reason = 'timeout_before_signing';
    } else if (code === 'PAYMENT_FAILED') {
      reason = 'payment_failed';
    } else {
      // OUTCOME_UNKNOWN, or a client that did not say whether it signed:
      // assume it may have paid.
      reason = 'outcome_unknown';
      guard.markOutcomeUnknown(paymentId, challenge.amountMinor, challenge.resource);
      note = `needs human reconciliation against on-chain balance — then call reconcilePayment(guard, '${paymentId}', { settled })`
        + (code === 'OUTCOME_UNKNOWN' ? '' : ` (client error without a pre-signing code: ${error && error.message})`);
    }
    auditLog.record({
      challenge,
      decision: { allowed: false, reason, sessionSpentMinor: guard.sessionSpentMinor },
      paymentId,
      note: note || (error && error.message),
    });
    return { paid: false, paymentId, decision, error };
  }

  guard.release(challenge.amountMinor);
  const sessionSpentMinor = guard.recordSpend(challenge.amountMinor);
  // Second line for the same paymentId: what actually came back, so the log
  // can be reconciled against the chain.
  const decoded = receipt && receipt.receipt;
  auditLog.record({
    challenge,
    decision: { allowed: true, reason: 'paid', sessionSpentMinor },
    paymentId,
    outcome: {
      ...(receipt && receipt.status !== undefined ? { httpStatus: receipt.status } : {}),
      settlementReference: (decoded && typeof decoded.reference === 'string') ? decoded.reference : null,
      ...(decoded && typeof decoded.status === 'string' ? { receiptStatus: decoded.status } : {}),
    },
  });
  return { paid: true, paymentId, receipt, decision };
}

/**
 * Resolve an outcome_unknown payment after checking the chain, and record the
 * decision in the audit log.
 * @param {SpendGuard} guard
 * @param {string} paymentId
 * @param {{settled: boolean, reference?: string, note?: string}} outcome
 *   settled=true keeps the spend; settled=false releases it.
 * @param {AuditLog} [auditLog]
 * @returns {boolean} false if no pending payment had that id.
 */
function reconcilePayment(guard, paymentId, { settled, reference, note } = {}, auditLog = new AuditLog()) {
  if (typeof settled !== 'boolean') {
    throw new Error('reconcilePayment: outcome.settled must be true or false');
  }
  const found = guard.reconcile(paymentId, { settled });
  if (found) {
    auditLog.record({
      challenge: null,
      decision: { allowed: settled, reason: settled ? 'reconciled_settled' : 'reconciled_not_settled', sessionSpentMinor: guard.sessionSpentMinor },
      paymentId,
      ...(note !== undefined ? { note } : {}),
      outcome: { settled, settlementReference: reference || null },
    });
  }
  return found;
}

/**
 * The mppx-backed client (src/mppClient.js). Loaded lazily so that using only
 * the policy engine does not load mppx or viem.
 */
function createMppClient(opts) {
  return require('./mppClient').createMppClient(opts);
}

module.exports = { guardedPay, reconcilePayment, createMppClient, SpendGuard, AuditLog };
