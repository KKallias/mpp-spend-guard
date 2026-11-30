# Pilot guide

How to try `mpp-spend-guard` with your own agent safely, and what feedback
helps most. The pilot is **testnet only**.

## Before you start

- A throwaway wallet generated for this pilot, funded from the Tempo Moderato
  faucet. Never a key that holds real funds, on any chain.
- Node 20 or newer.
- 15 minutes for the offline parts, about 30 for a live run.

## Step 1: run it offline

```bash
git clone https://github.com/KKallias/mpp-spend-guard.git
cd mpp-spend-guard
npm ci
npm test
npm run demo
node examples/quickstart-offline.js
node examples/custom-client.js
```

Everything here is offline. Nothing is signed.

## Step 2: choose a policy

Amounts are integers in the token's base units. pathUSD has 6 decimals, so
`100000` is $0.10.

| Setting | Pilot starting point | Why |
| --- | --- | --- |
| `perRequestCapMinor` | 2x your most expensive expected call | Catches price hikes and wrong endpoints |
| `sessionCapMinor` | What you would be fine losing in one run, at most $1 | Bounds a runaway loop |
| `maxRequestsPerWindow` / `windowMs` | Expected calls per minute + 50% | Stops tight retry loops early |
| `allowedRecipients` | The exact payee addresses of the services you use | Blocks unknown payees; recipient is then always pinned |

Always pass `recipient` and `currency` in the challenge you give
`guardedPay()` (read them from the 402, as `examples/testnet-agent.js` does).
Only then are they pinned at signing time.

## Step 3: wire it into your agent

```js
const { SpendGuard, AuditLog, guardedPay, createMppClient } = require('./mpp-spend-guard/src');

const guard = new SpendGuard({ perRequestCapMinor: 200_000, sessionCapMinor: 1_000_000,
  maxRequestsPerWindow: 30, windowMs: 60_000, allowedRecipients: ['0x...'] });
const client = createMppClient(); // AGENT_WALLET_PRIVATE_KEY, TEMPO_RPC_URL; chain 42431
const auditLog = new AuditLog('./audit.log');

const result = await guardedPay(client, challenge, guard, auditLog);
```

Then try a live run against a known endpoint:

```bash
cp .env.example .env   # throwaway key only
node --env-file=.env examples/testnet-agent.js https://mpp.dev/api/ping/paid
```

Rules for the integration:

- Create **one** `SpendGuard` per agent session and reuse it. A new guard per
  call resets the session cap.
- Route **every** payment through `guardedPay()`. Do not hand the client or
  its `account` to the agent's tools.
- If you write your own client, follow the error-code contract in
  `examples/custom-client.js`.

## Step 4: when a payment is "outcome unknown"

`result.error.code === 'OUTCOME_UNKNOWN'` (or any error without a pre-signing
code) means a credential may have been sent. The amount is counted and the
resource is locked. Check the wallet on the Moderato explorer, then:

```js
const { reconcilePayment } = require('./mpp-spend-guard/src');
reconcilePayment(guard, result.paymentId, { settled: true, reference: '0x<tx hash>' }, auditLog);
// or { settled: false } if no transfer happened
```

Do not retry the payment before reconciling.

## Known limits during the pilot

State is in memory (restarting your agent resets the session), the audit log
is not tamper-evident, and code holding the key can bypass the guard. See
[`THREAT_MODEL.md`](THREAT_MODEL.md).

## Feedback we need

Open an issue with the **Pilot feedback** template. Most useful:

- which MPP services you paid (URL, price, calls per session),
- your policy settings and whether they were easy to choose,
- any payment that was blocked but should have passed, or the reverse,
- your `audit.log` lines for anything surprising (they contain no secrets,
  but check before sharing),
- what was hard to integrate.

Never share private keys or `.env` files.
