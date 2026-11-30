'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createClient, http } = require('viem');
const { privateKeyToAccount } = require('viem/accounts');
const { tempoModerato } = require('viem/tempo/chains');
const { Mppx, tempo } = require('mppx/client');

/** Tempo Moderato testnet. The client signs on this chain unless told otherwise. */
const DEFAULT_CHAIN_ID = tempoModerato.id; // 42431
/** Response bodies above this size are truncated, not buffered whole. */
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Server-controlled text copied into error messages and audit notes is cut to this length. */
const MAX_SERVER_TEXT = 500;

/**
 * createMppClient — real mppx-backed implementation of the `.pay(challenge)`
 * interface guardedPay() expects, wired to Tempo's Moderato testnet.
 *
 * mppx handles HTTP 402 transparently: on a 402 it reads the Challenge, signs
 * a Credential with the wallet, and retries the request. `challenge.resource`
 * here is the URL of the MPP-protected endpoint being paid for.
 *
 * ## Why there's a ceiling check
 *
 * SpendGuard evaluates a challenge that was observed at some earlier moment.
 * By the time pay() runs, it issues a *fresh* request and the server replies
 * with a *new* challenge — which does not have to quote the same price. MPP
 * services are allowed to price dynamically (the mpp.dev directory lists
 * services ranging $0.05–$4 per call), so without a check, a server could
 * quote a cheap price when probed and a much higher one when actually paid.
 * The guard would log "allowed: 100000" while the wallet paid far more.
 *
 * So pay() enforces the approved amount as a hard ceiling inside mppx's
 * `onChallenge` hook, which runs *before* the credential is signed. If the
 * live challenge asks for more than the guard approved — or no valid approved
 * amount was passed at all — we throw and no payment is ever signed or sent.
 * The same hook checks that the recipient and currency still match what the
 * guard approved, so a server can't swap the payee or the token either.
 *
 * ## What else the hook pins
 *
 * - Method and intent: only `tempo` + `charge` is ever signed. Only the charge
 *   method is registered, so a server cannot switch the client into a session
 *   (payment channel) whose deposit is sized by the server.
 * - Chain: the client signs on one chain, chosen by the operator (Moderato by
 *   default). A challenge naming another chain is refused; one naming no chain
 *   is signed on the pinned chain, never on mppx's default (mainnet).
 * - Splits: a challenge with `methodDetails.splits` would send part of the
 *   amount to other addresses that the recipient pin never sees. Refused.
 * - Amount: must be a plain non-negative integer string in base units.
 *
 * Once the hook lets mppx sign, every later failure is reported as
 * OUTCOME_UNKNOWN: the credential may already be in the server's hands.
 *
 * @param {object} [opts]
 * @param {string} [opts.privateKey]  Defaults to AGENT_WALLET_PRIVATE_KEY env var.
 * @param {number} [opts.chainId=42431]  Chain the client will sign on.
 * @param {string} [opts.rpcUrl]  RPC endpoint for that chain. Defaults to the
 *   TEMPO_RPC_URL env var, then to mppx's default RPC for the pinned chain.
 * @param {number} [opts.maxResponseBytes=1048576]  Larger bodies are truncated.
 * @param {Function} [opts.mppxFactory]  Test seam: replaces Mppx.create. Receives
 *   the mppx config (including the onChallenge hook) and returns `{ fetch }`.
 */
function createMppClient(opts = {}) {
  const privateKey = opts.privateKey || process.env.AGENT_WALLET_PRIVATE_KEY;
  if (!privateKey) {
    throw new Error('createMppClient requires a private key (AGENT_WALLET_PRIVATE_KEY)');
  }

  const chainId = opts.chainId === undefined ? DEFAULT_CHAIN_ID : opts.chainId;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`createMppClient: chainId must be a positive integer (got ${String(chainId)})`);
  }
  const maxResponseBytes = opts.maxResponseBytes === undefined ? DEFAULT_MAX_RESPONSE_BYTES : opts.maxResponseBytes;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 0) {
    throw new Error(`createMppClient: maxResponseBytes must be a non-negative integer (got ${String(maxResponseBytes)})`);
  }
  const rpcUrl = opts.rpcUrl || process.env.TEMPO_RPC_URL || undefined;

  const account = privateKeyToAccount(privateKey);

  const chargeParams = { account, expectedChainId: chainId };
  if (rpcUrl) {
    const chain = chainId === tempoModerato.id ? tempoModerato : undefined;
    chargeParams.getClient = ({ chainId: requested } = {}) => {
      // Defence in depth: the hook already refused any other chain.
      if (requested !== undefined && requested !== chainId) {
        throw new Error(`RPC client requested for chain ${requested}, but the client is pinned to ${chainId}`);
      }
      return createClient({ chain, transport: http(rpcUrl) });
    };
  }

  // Carries per-call state into the onChallenge hook: the approved ceiling and
  // whether we have let mppx sign a credential. Uses AsyncLocalStorage rather
  // than a closure variable so concurrent pay() calls can't read each other's.
  const callStore = new AsyncLocalStorage();

  // polyfill: false — keep globalThis.fetch untouched so callers can still
  // make plain, unpaid probe requests; only mppx.fetch() is payment-aware.
  const mppxFactory = opts.mppxFactory || ((config) => Mppx.create(config));
  const mppx = mppxFactory({
    // Only one-time charges. tempo() would also register the session method.
    methods: [tempo.charge(chargeParams)],
    polyfill: false,
    onChallenge: async (challenge) => {
      const ctx = callStore.getStore();
      const ceiling = ctx && ctx.ceiling;
      // Fail closed: never sign without a valid approved amount.
      if (!Number.isInteger(ceiling) || ceiling < 0) {
        throw new Error(
          `no valid approved amount — refusing to sign (got ${JSON.stringify(ceiling === undefined ? 'undefined' : String(ceiling))})`,
        );
      }
      if (!challenge || challenge.method !== 'tempo' || challenge.intent !== 'charge') {
        throw new Error(
          `MPP challenge is ${JSON.stringify(`${challenge && challenge.method}.${challenge && challenge.intent}`)}, only "tempo.charge" is allowed — refusing to sign`,
        );
      }
      const request = challenge.request || {};
      const details = request.methodDetails || {};
      if (details.chainId !== undefined && details.chainId !== chainId) {
        throw new Error(
          `MPP challenge is for chain ${JSON.stringify(details.chainId)} but the client is pinned to ${chainId} — refusing to sign`,
        );
      }
      if (details.splits !== undefined && !(Array.isArray(details.splits) && details.splits.length === 0)) {
        throw new Error('MPP challenge splits the payment across extra recipients — refusing to sign');
      }
      const quoted = parseBaseUnits(request.amount);
      if (quoted === null) {
        throw new Error(
          `MPP challenge has no readable amount (got ${truncate(JSON.stringify(request.amount))}) — refusing to sign`,
        );
      }
      if (quoted > BigInt(ceiling)) {
        throw new Error(
          `MPP challenge asks for ${quoted} but the guard only approved ${ceiling} — refusing to sign`,
        );
      }
      // The guard approved a specific payee and token, not just a number. If
      // the live challenge names a different recipient or currency, it is a
      // different payment — and the same amount in a token with other
      // decimals is a different price.
      assertSameParty('recipient', ctx.recipient, request.recipient);
      assertSameParty('currency', ctx.currency, request.currency);
      // From here on mppx signs and sends a credential: any later failure means
      // the payment outcome is unknown.
      ctx.signed = true;
      // Returning undefined lets mppx sign the credential as normal.
      return undefined;
    },
  });

  return {
    account,
    chainId,

    /**
     * @param {object} challenge
     * @param {string} challenge.resource     URL of the MPP-protected resource to pay for.
     * @param {number} challenge.amountMinor  Amount the guard approved; enforced as a
     *   hard ceiling on what the live challenge is allowed to charge. Required —
     *   without it the client refuses to sign.
     * @param {string} [challenge.recipient]  Recipient the guard approved. If given, the
     *   live challenge must name the same one or nothing is signed.
     * @param {string} [challenge.currency]   Token the guard approved. Same rule.
     * @param {object} [opts]
     * @param {number} [opts.timeoutMs=30000]  Abort the whole paid fetch after this long.
     * @returns {Promise<object>} Receipt-like object (status, receipt header + decoded receipt, body).
     * @throws {Error} with `.code`:
     *   - 'TIMEOUT_BEFORE_SIGNING' — timed out before any credential was signed; nothing paid.
     *   - 'OUTCOME_UNKNOWN'        — failed after signing (error, still 402, unreadable
     *                                body); the payment may have settled.
     *   - 'PAYMENT_FAILED'         — failed before anything was signed (refused to sign,
     *                                no supported method, network error).
     */
    async pay(challenge, { timeoutMs = 30_000 } = {}) {
      const ctx = {
        ceiling: challenge.amountMinor,
        recipient: challenge.recipient,
        currency: challenge.currency,
        signed: false,
      };
      const signal = AbortSignal.timeout(timeoutMs);

      let response;
      try {
        response = await callStore.run(ctx, () => mppx.fetch(challenge.resource, { signal }));
      } catch (err) {
        throw classifyFailure(err, ctx, timeoutMs);
      }

      try {
        if (response.status === 402) {
          const body = truncate(await readBody(response, MAX_SERVER_TEXT).then((b) => b.text));
          if (ctx.signed) {
            // The server received a signed credential and still says 402. It
            // may have submitted the transfer anyway: never treat as unpaid.
            throw withCode(
              `MPP payment outcome unknown — server answered 402 after a credential was sent: ${body}`,
              'OUTCOME_UNKNOWN',
            );
          }
          throw withCode(`MPP payment failed: 402 and no credential was signed — ${body}`, 'PAYMENT_FAILED');
        }

        const receiptHeader = response.headers.get('payment-receipt');
        const { text: body, truncated } = await readBody(response, maxResponseBytes);

        return {
          status: response.status,
          receiptHeader,
          receipt: decodeReceipt(receiptHeader),
          body,
          ...(truncated ? { bodyTruncated: true } : {}),
        };
      } catch (err) {
        if (err && (err.code === 'OUTCOME_UNKNOWN' || err.code === 'PAYMENT_FAILED')) throw err;
        // Reading the response failed after the request went out. If a
        // credential was signed, the payment may have settled.
        throw classifyFailure(err, ctx, timeoutMs);
      }
    },
  };
}

function classifyFailure(err, ctx, timeoutMs) {
  const message = truncate(err && err.message);
  if (ctx.signed) {
    return withCode(`MPP payment outcome unknown — credential may have been sent: ${message}`, 'OUTCOME_UNKNOWN', err);
  }
  if (isAbortError(err)) {
    return withCode(
      `MPP request timed out after ${timeoutMs}ms before signing — nothing was paid`,
      'TIMEOUT_BEFORE_SIGNING',
      err,
    );
  }
  return withCode(`MPP payment failed: ${message}`, 'PAYMENT_FAILED', err);
}

/**
 * Reads at most `limit` bytes of the body as UTF-8, then cancels the stream.
 * @returns {Promise<{text: string, truncated: boolean}>}
 */
async function readBody(response, limit) {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > limit) {
      chunks.push(value.subarray(0, limit - size));
      size = limit;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

/** Base-unit amounts must be plain decimal integer strings (or safe integers). */
function parseBaseUnits(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^[0-9]{1,78}$/.test(value)) return BigInt(value);
  return null;
}

function truncate(text) {
  const s = String(text);
  return s.length > MAX_SERVER_TEXT ? `${s.slice(0, MAX_SERVER_TEXT)}… [truncated]` : s;
}

/**
 * Throws unless the live challenge names the same recipient/currency the guard
 * approved. Skipped only when the approved challenge didn't carry the field.
 */
function assertSameParty(field, approved, live) {
  if (approved === undefined || approved === null) return;
  const same = typeof live === 'string' && String(approved).toLowerCase() === live.toLowerCase();
  if (!same) {
    throw new Error(
      `MPP challenge ${field} is ${JSON.stringify(live === undefined ? 'missing' : live)} but the guard approved ${JSON.stringify(approved)} — refusing to sign`,
    );
  }
}

function isAbortError(err) {
  return !!err && (err.name === 'AbortError' || err.name === 'TimeoutError' ||
    (err.cause && (err.cause.name === 'AbortError' || err.cause.name === 'TimeoutError')));
}

function withCode(message, code, cause) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.code = code;
  return err;
}

/**
 * Decodes the base64url `Payment-Receipt` header into an object, so callers get
 * the settlement reference (tx hash) without decoding it themselves. Returns
 * null if the header is absent or unparseable — a receipt we can't read is not
 * worth throwing over, the payment already succeeded.
 */
function decodeReceipt(receiptHeader) {
  if (!receiptHeader) return null;
  try {
    return JSON.parse(Buffer.from(receiptHeader, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

module.exports = { createMppClient, decodeReceipt, DEFAULT_CHAIN_ID };
