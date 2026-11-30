# Security policy

`mpp-spend-guard` sits between an AI agent and irreversible payments, so we
treat any way to make it approve or sign a payment outside its policy as a
security issue.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.3.x (main) | Yes |
| 0.2.x and older | No, please upgrade |

The project is a testnet MVP. It has not had an independent security review
and must not guard real funds.

## Reporting a vulnerability

Please **do not open a public issue** for a vulnerability.

Use GitHub's private reporting instead: open the repository's **Security** tab
and choose **Report a vulnerability**. Include:

- the version or commit,
- the policy config and challenge (or server response) that triggers it,
- what was approved or signed, and what should have happened,
- a minimal reproduction, ideally an offline test like the ones in `test/`.

You can expect an acknowledgement within 7 days. Fixes land with a regression
test and a CHANGELOG entry crediting the reporter, unless you prefer otherwise.

## What counts

In scope, for example:

- a payment signed above the approved amount, to another recipient, in
  another token or on another chain than the operator configured,
- a policy limit that can be switched off or bypassed through input,
- a failure after signing that is recorded as "nothing paid",
- audit log entries that are missing or misleading for a payment that happened.

Out of scope while documented as known limitations (see README, section 4):
code that holds the private key and calls the signer directly, loss of
in-memory state on restart, and the audit log not being tamper-evident.

## Never share secrets

Never send private keys, seed phrases or `.env` files in a report. Use a
freshly generated throwaway key if a reproduction needs one.
