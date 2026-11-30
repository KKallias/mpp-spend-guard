## What and why

<!-- One or two sentences. Link the issue if there is one. -->

## Security impact

<!-- Which controls does this touch (caps, rate limit, allowlist, signing-time pins,
reservations, outcome_unknown, audit log)? How are they preserved or strengthened?
Write "none" only if no payment path is affected. -->

## Tests

- [ ] `npm test` passes locally
- [ ] New or changed payment/policy logic has a regression test that fails on the old code
- [ ] Tests stay offline (no real RPC, no real payments)

## Checklist

- [ ] No secrets, keys or `.env` files committed
- [ ] `CHANGELOG.md` updated under "Unreleased"
- [ ] Docs updated if behaviour or configuration changed
