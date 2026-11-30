# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may break).

## [Unreleased] (planned 0.3.0)

Security hardening from the v0.2 review, CI, and pilot documentation.

### Security

- Refuse challenges with `methodDetails.splits`, which could send most of the
  amount to an address the recipient pin never checked.
- Pin the signing chain (default Tempo Moderato, 42431). Challenges for other
  chains are refused; a challenge without a chain ID is signed on the pinned
  chain instead of mppx's mainnet default.
- Register only the `tempo.charge` method and refuse any other method or
  intent in the signing hook (session intent was previously enabled).
- A 402, or an unreadable body, after a credential was signed is now
  `OUTCOME_UNKNOWN` (counted and locked), not `PAYMENT_FAILED`.
- `guardedPay()` treats any client error without a pre-signing code as
  outcome unknown.
- `SpendGuard` validates its config and throws on NaN, undefined, negative or
  non-integer limits, which previously switched limits off.
- The challenge is copied once at entry, so getters cannot show different
  values to the guard and to the client.
- Live amounts must be plain integer strings; compared as BigInt.
- Response bodies and server text in errors and audit notes are size-capped.
- `zod` bumped to a patched version (GHSA-mrhx-c7xc-m3w5).

### Added

- GitHub Actions CI: tests on Node 20 and 22, offline demo, `npm audit`.
- Audit outcome line (`reason: "paid"`) with HTTP status and settlement
  reference for every successful payment.
- `reconcilePayment(guard, paymentId, { settled, reference }, auditLog)`,
  which also writes the reconciliation to the audit log.
- `createMppClient` exported from the package entry; options `chainId`,
  `rpcUrl` (or `TEMPO_RPC_URL`), `maxResponseBytes`.
- `examples/`, `docs/PILOT_GUIDE.md`, `docs/THREAT_MODEL.md`,
  `CONTRIBUTING.md`, `SECURITY.md`, issue and PR templates.

### Changed (breaking)

- Invalid `SpendGuard` config now throws at construction.
- Custom clients must throw `PAYMENT_FAILED` or `TIMEOUT_BEFORE_SIGNING` to
  have the budget released; other errors lock the resource until reconciled.
- Session-intent and split challenges are no longer signed.
- Signing on a chain other than Moderato requires `chainId` explicitly.

### Dependencies

- `mppx` 0.8.15 to 0.22.1 and `viem` 2.55.11 to 2.58.8. viem 2.58 requires
  mppx 0.17 or newer, so the two must move together (viem alone broke
  `npm ci` in CI). On mppx 0.22 a challenge for a foreign chain is refused by
  mppx itself before the signing hook runs; nothing is signed either way, and
  the chain pin test accepts both refusals.

## [0.2.0] - 2026-11-16

- Allowlist denies missing recipients; case-insensitive address matching.
- Recipient and currency pinned at signing time.
- In-flight reservations for the session cap and rate limit.
- Offline demo (`npm run demo`) and 28 tests.

## Earlier (Aug to Nov 2026)

- Per-request and session caps, rate limit, optional allowlist, JSONL audit log.
- Price ceiling at signing time, strict amount validation, fetch timeout,
  `outcome_unknown` with reconciliation lock.
- Live ALLOW and BLOCK run on Tempo Moderato (Aug 2026).
