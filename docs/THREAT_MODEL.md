# Threat model

What `mpp-spend-guard` protects against, what it does not, and where each
control lives. Status as of v0.3 (unreleased).

## Assets and goal

The asset is the agent wallet's balance. The goal: **no payment signature
without a valid authorization** from the operator's policy, and an audit
trail that can be reconciled against the chain.

## Actors and trust

| Actor | Trust | Notes |
| --- | --- | --- |
| Operator | Trusted | Writes the policy (caps, allowlist, chain). |
| Agent (LLM + tools) | Untrusted input | May loop, be prompt-injected or confused. Supplies the challenge to `guardedPay()`. |
| MPP server | Untrusted | Sets prices and recipients, can change them between probe and payment, can lie in responses. |
| mppx / viem | Trusted dependency | Builds and signs the transaction. Pinned by lockfile; upgrades reviewed. |
| Chain / RPC | Trusted for settlement | The source of truth for reconciliation. |

## Trust boundaries and controls

```
agent --challenge--> guardedPay() --snapshot--> SpendGuard.evaluate() --reserve-->
  mppClient.pay() --> mppx 402 flow --> onChallenge hook --> sign --> server --> chain
```

| # | Boundary | Threat | Control | Code |
| --- | --- | --- | --- | --- |
| 1 | agent to guard | Overspend in one call | Per-request cap | `spendGuard.js` |
| 2 | agent to guard | Runaway loop | Session cap, rolling rate limit, in-flight reservations | `spendGuard.js`, `index.js` |
| 3 | agent to guard | Unknown payee | Optional allowlist; missing recipient denied | `spendGuard.js` |
| 4 | agent to guard | Malformed amounts (NaN, strings, bigint) | Strict integer validation | `spendGuard.js` |
| 5 | operator to guard | Typo in config disables a limit | Config validated and frozen at construction | `spendGuard.js` |
| 6 | agent to guard | Getter/Proxy shows different values to guard and client | Challenge copied once | `index.js` |
| 7 | server to signer | Price raised at payment time | Ceiling in `onChallenge`, BigInt compare | `mppClient.js` |
| 8 | server to signer | Recipient or token swapped | Recipient and currency pin (when the approved challenge has them) | `mppClient.js` |
| 9 | server to signer | Value routed to a hidden payee via splits | Splits refused | `mppClient.js` |
| 10 | server to signer | Payment moved to another chain (e.g. mainnet) | Chain pinned (default 42431), RPC configured | `mppClient.js` |
| 11 | server to signer | Switch to session intent with a large deposit | Only `tempo.charge` registered and allowed | `mppClient.js` |
| 12 | network | Double payment after an ambiguous failure | Any failure after signing is `OUTCOME_UNKNOWN`: counted, resource locked until reconciled | `mppClient.js`, `index.js` |
| 13 | server to client | Huge body or log flooding | Body and note size caps | `mppClient.js`, `auditLog.js` |
| 14 | all | Unexplained spend | Audit line per decision, per outcome, per reconciliation | `auditLog.js`, `index.js` |

## Known gaps (accepted for the testnet pilot)

| Gap | Impact | Planned fix |
| --- | --- | --- |
| Guard is opt-in; the agent process holds the key and the client exposes `account` | Code with the key can sign around the guard | Sprint 4: separate signer process that owns the key and runs the policy |
| State is in memory | Restart resets totals, rate history and pending locks; no multi-process safety | Sprint 3: persistent single-writer state |
| Audit log is plain JSONL | Can be edited without detection | Sprint 2: hash-chained log |
| No currency policy | Caps are raw units; different tokens add up together | Sprint 2: currency in policy |
| `paid: true` means HTTP success, not confirmed settlement | A 500 after signing counts as paid (budget-safe, semantically weak) | Sprint 2: settlement states |
| Rate limit ignores denied attempts | A hammering agent is not flagged | Sprint 2 |
| Amounts are JS safe integers | Limit 2^53 - 1 base units | Sprint 2: BigInt end to end |
| No human approval tier | Unusual but legitimate payments are simply blocked | Sprint 4 |
| Post-signing paths tested with a stub, not on chain | Behaviour against a real hanging endpoint unproven | Testnet re-run by the maintainer |

## Out of scope

Compromise of the host machine, the Node runtime, or the operator's account;
malicious changes to `node_modules`; key management beyond "use a throwaway
testnet key".
