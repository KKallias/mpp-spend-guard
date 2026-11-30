'use strict';

/**
 * Quickstart, offline. No keys, no network, no funds.
 *
 *   node examples/quickstart-offline.js
 *
 * Shows the three things an integrator needs: a policy, a payment client
 * behind guardedPay(), and how to read the result. The client here is a stub
 * that "settles" instantly; swap it for createMppClient() to pay for real
 * (see examples/testnet-agent.js).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SpendGuard, AuditLog, guardedPay } = require('../src');

const SHOP = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const PATHUSD = '0x20c0000000000000000000000000000000000000'; // 6 decimals: 100000 = $0.10

async function main() {
  // 1. Policy: amounts are integers in the token's base units.
  const guard = new SpendGuard({
    perRequestCapMinor: 200_000, // $0.20 per call
    sessionCapMinor: 300_000, // $0.30 per session
    maxRequestsPerWindow: 10, // at most 10 paid calls...
    windowMs: 60_000, // ...per minute
    allowedRecipients: [SHOP], // only this payee
  });

  // 2. A payment client: any object with async pay(challenge) works.
  //    Throw an error with code 'PAYMENT_FAILED' or 'TIMEOUT_BEFORE_SIGNING'
  //    only when you are sure nothing was signed (see examples/custom-client.js).
  const stubClient = {
    async pay(challenge) {
      return { status: 200, receipt: { status: 'success', reference: `0xstub-${challenge.amountMinor}` } };
    },
  };

  const auditFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-quickstart-')), 'audit.log');
  const auditLog = new AuditLog(auditFile);

  // 3. The challenge the agent wants to pay, as read from the server's 402.
  const challenge = { resource: 'https://api.example/search', amountMinor: 100_000, recipient: SHOP, currency: PATHUSD };

  const evil = await guardedPay(stubClient, { ...challenge, recipient: '0x000000000000000000000000000000000000dEaD' }, guard, auditLog);
  console.log(`unknown payee: ${evil.paid ? 'PAID' : `BLOCKED (${evil.decision.reason})`}`);

  for (let i = 1; i <= 4; i += 1) {
    const { paid, decision } = await guardedPay(stubClient, challenge, guard, auditLog);
    console.log(`call ${i}: ${paid ? 'PAID' : `BLOCKED (${decision.reason})`}, session spend ${guard.sessionSpentMinor}`);
  }

  console.log(`\naudit log (${auditFile}):`);
  for (const entry of auditLog.readAll()) console.log(' ', JSON.stringify(entry));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
