/**
 * Grant-props healing for `tokenExchangeCallback`.
 *
 * WHY THIS EXISTS
 * ---------------
 * Grants issued before `completeAuthorization` started persisting the granted
 * scope into props (index.ts:112) carry props WITHOUT a `scope` array. With
 * SCOPE_FAIL_CLOSED="true" those tokens are denied every write tool, and
 * refresh cannot heal them: the library copies props verbatim across a refresh
 * and never re-runs consent. Without a backfill the only way back is a manual
 * re-consent per client.
 *
 * Backfilling `scope` from the grant's OWN scope is not an escalation — it is
 * the scope that was approved on the consent screen, merely written to the
 * channel the MCP handler can actually read.
 *
 * We also backfill `client_id`, which was never recorded anywhere (D4): every
 * agent_remember hardcodes runtime_name "claude-code", so Grok's and Codex's
 * memories are attributed to Claude Code. `options.clientId` is the real
 * identity and costs nothing to persist here.
 *
 * THIS FUNCTION MUST NOT THROW.
 * -----------------------------
 * Its caller runs inside `tokenExchangeCallback`, which the OAuth provider
 * invokes on BOTH the authorization-code and refresh-token grant types. A throw
 * there fails POST /oauth/token, which means no client can refresh AND no
 * client can complete a fresh consent — every MCP client dead until a redeploy.
 * So: total function, no I/O, no async, every input treated as untrusted. The
 * caller ALSO wraps it in try/catch; that is deliberate belt-and-braces, not
 * redundancy to be tidied away.
 */

/** Props this worker stores on a grant / access token. */
export interface BrainProps {
  tenant?: string;
  scope?: string[];
  /** OAuth client_id of the client that holds the grant. Absent on old grants. */
  client_id?: string;
  [key: string]: unknown;
}

/**
 * The subset of `TokenExchangeCallbackOptions` we read. Declared structurally
 * (and as `unknown`) rather than importing the library type so the function
 * stays trivially unit-testable and total over malformed input.
 */
export interface GrantHealInput {
  props?: unknown;
  /** The GRANT's scope — what was approved on the consent screen. */
  scope?: unknown;
  /**
   * The scope being minted for THIS token. Equals `scope` unless the client
   * asked to downscope via the `scope` parameter on /oauth/token, in which case
   * the library has already intersected it with the grant.
   */
  requestedScope?: unknown;
  clientId?: unknown;
  /** Grant owner, per the OAuth provider. Authoritative source for `tenant`. */
  userId?: unknown;
}

/** What the callback should hand back: grant-level props and this token's props. */
export interface HealedProps {
  newProps: BrainProps;
  accessTokenProps: BrainProps;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A non-empty array of non-empty strings, or undefined. */
function stringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((s): s is string => typeof s === "string" && s.length > 0);
  return out.length > 0 ? out : undefined;
}

/**
 * Returns the props to store, or `undefined` when there is nothing to heal.
 *
 * `undefined` is the important return: the OAuth provider reads it as "keep the
 * original props", so the no-op path is exactly today's behaviour. That makes
 * this idempotent — once `scope` and `client_id` are present, every subsequent
 * refresh returns undefined and nothing is rewritten.
 *
 * Two prop sets come back, because they are not the same thing:
 *   - `newProps`          → stored on the GRANT, so it carries the grant's full
 *                           approved scope and governs all future refreshes.
 *   - `accessTokenProps`  → stored on THIS token, so it carries the scope
 *                           actually requested for this token. A client may
 *                           legitimately downscope a single token via the
 *                           `scope` parameter on /oauth/token; writing the full
 *                           grant scope into that token's props would hand it
 *                           back the access it just asked not to have, since
 *                           the MCP handler authorises off props.
 */
export function healGrantProps(options: GrantHealInput | null | undefined): HealedProps | undefined {
  // Total by construction. Property ACCESS itself can throw (a getter on a
  // hostile props object), which no amount of shape-checking prevents — so the
  // guarantee lives here, in the unit under test, rather than resting solely on
  // the caller's try/catch. Both exist on purpose.
  try {
    return heal(options);
  } catch {
    return undefined;
  }
}

function heal(options: GrantHealInput | null | undefined): HealedProps | undefined {
  if (!isPlainObject(options)) return undefined;

  const props: Record<string, unknown> = isPlainObject(options.props) ? options.props : {};

  // Only backfill what is genuinely missing. An existing scope array is left
  // alone even if it disagrees with the grant — narrowing is a legitimate
  // client request, and widening it here would be an escalation this function
  // has no business performing.
  const grantScope = stringArray(options.scope);
  const needScope = stringArray(props.scope) === undefined && grantScope !== undefined;

  const clientId = typeof options.clientId === "string" && options.clientId.length > 0 ? options.clientId : undefined;
  const needClientId = typeof props.client_id !== "string" && clientId !== undefined;

  if (!needScope && !needClientId) return undefined;

  const base: BrainProps = { ...props };
  if (needClientId) base.client_id = clientId;
  // Pre-scope grants predate `tenant` too. Take it from the grant's own owner
  // rather than restating the literal a third time (index.ts already holds two
  // copies) — a hardcoded value here would silently rewrite every healed grant
  // if the user id ever changes.
  if (typeof base.tenant !== "string" && typeof options.userId === "string" && options.userId.length > 0) {
    base.tenant = options.userId;
  }

  if (!needScope) return { newProps: base, accessTokenProps: base };

  // The library has already intersected requestedScope with the grant, so it
  // can never exceed grantScope; fall back to the grant when it is absent.
  const tokenScope = stringArray(options.requestedScope) ?? grantScope;
  return {
    newProps: { ...base, scope: grantScope },
    accessTokenProps: { ...base, scope: tokenScope },
  };
}
