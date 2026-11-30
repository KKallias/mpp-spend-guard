# Contributing

Thanks for helping. This project guards payments made by AI agents, so the bar
is correctness first, then clarity, then features.

## Setup

```bash
git clone https://github.com/KKallias/mpp-spend-guard.git
cd mpp-spend-guard
npm ci
npm test         # offline, no keys or network
npm run demo     # offline, one payment allowed, five attacks blocked
```

Node 20 or newer. There is no build step and no framework: plain CommonJS and
the built-in `node:test` runner.

## Ground rules

1. **No payment signature without a valid authorization.** Every change must
   keep the checks in `SpendGuard.evaluate()` and the `onChallenge` hook in
   `src/mppClient.js` in front of signing.
2. **Fail closed.** When it is unclear whether money moved, count it as spent
   and lock the resource (`OUTCOME_UNKNOWN`). Only release the budget when
   nothing can have been signed.
3. **Every security change ships with a regression test** that fails on the
   old code. Say in the PR that you checked this.
4. **Tests stay offline.** Use loopback servers, the refusing RPC port
   (`http://127.0.0.1:9`) or the `mppxFactory` stub. Never trigger a real
   payment from `npm test`.
5. **No new runtime dependency** without explaining why in the PR. The core
   guard (`spendGuard.js`, `auditLog.js`, `index.js`) has none.
6. **Amounts are integers in base units** with an explicit token. No floats.
7. **Never commit secrets.** `.env` is gitignored; use throwaway testnet keys.

## Workflow

- Branch from `main`: `fix/...`, `feat/...`, `docs/...`, `ci/...`.
- Small PRs, one concern each. Fill in the PR template.
- CI must be green (tests on Node 20 and 22, demo, `npm audit`).
- The maintainer merges. Changes to signing or policy logic need the
  maintainer's explicit review.
- Add a line to `CHANGELOG.md` under "Unreleased".

## Upgrading mppx

`mppx` is pre-1.0 and its client decides what actually gets signed. When
bumping it, check at least: which methods `tempo.charge` registers, how
`methodDetails` (splits, chainId, memo) is used in signing, and whether
`onChallenge` still runs before every credential. Run the full test suite and
the demo.

## Where to start

Issues labelled `good first issue` and `pilot feedback`. The roadmap is in
[`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) (open risks) and the
CHANGELOG.
