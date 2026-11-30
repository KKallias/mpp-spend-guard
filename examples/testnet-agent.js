'use strict';

/**
 * Minimal real integration on Tempo Moderato testnet.
 *
 *   cp .env.example .env    # THROWAWAY, faucet-funded testnet key only
 *   node --env-file=.env examples/testnet-agent.js https://mpp.dev/api/ping/paid
 *
 * This signs a real testnet payment if the endpoint's price is within the
 * caps below. Never run it with a key that holds real funds.
 */

const { SpendGuard, AuditLog, guardedPay, createMppClient } = require('../src');

/** Reads the 402 challenge so the guard can decide before anything is signed. */
async function probe(url) {
  const res = await fetch(url);
  if (res.status !== 402) throw new Error(`expected 402 from ${url}, got ${res.status}`);
  const match = (res.headers.get('www-authenticate') || '').match(/request="([^"]+)"/);
  if (!match) throw new Error('no request= parameter in WWW-Authenticate');
  const request = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
  if (!/^[0-9]+$/.test(String(request.amount))) throw new Error(`unreadable amount ${JSON.stringify(request.amount)}`);
  // Always pass recipient and currency: they are then pinned at signing time.
  return { resource: url, amountMinor: Number(request.amount), recipient: request.recipient, currency: request.currency };
}

async function main() {
  const url = process.argv[2];
  if (!url) throw new Error('usage: node --env-file=.env examples/testnet-agent.js <mpp-url>');

  const guard = new SpendGuard({
    perRequestCapMinor: 200_000, // $0.20
    sessionCapMinor: 500_000, // $0.50
    maxRequestsPerWindow: 5,
  });
  const client = createMppClient(); // reads AGENT_WALLET_PRIVATE_KEY and TEMPO_RPC_URL; pinned to chain 42431
  const auditLog = new AuditLog();

  const challenge = await probe(url);
  console.log('challenge:', challenge);

  const result = await guardedPay(client, challenge, guard, auditLog);
  if (result.paid) {
    console.log('paid, settlement reference:', result.receipt.receipt && result.receipt.receipt.reference);
  } else if (result.decision.allowed) {
    console.log('approved but not paid:', result.error.code, result.error.message);
    if (guard.hasPending()) console.log(`check the chain, then reconcilePayment(guard, '${result.paymentId}', { settled })`);
  } else {
    console.log('blocked by policy:', result.decision.reason);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
