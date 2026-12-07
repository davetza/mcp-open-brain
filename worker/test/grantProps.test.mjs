/**
 * Unit tests for healGrantProps — the body of tokenExchangeCallback.
 *
 * The stakes: this function runs on every token mint AND every refresh. If it
 * throws, POST /oauth/token fails, which means nobody can refresh and nobody
 * can complete a fresh consent — every MCP client locked out until a redeploy.
 * So the tests below care about two things above correctness: that it never
 * throws on hostile input, and that it is idempotent.
 *
 * Run: npm test   (from worker/)
 */
import test from "node:test";
import assert from "node:assert/strict";

import { healGrantProps } from "../.test-build/oauth/grantProps.js";

test("backfills scope, client_id and tenant on a pre-scope grant", () => {
  const healed = healGrantProps({
    props: {},
    scope: ["brain.read", "brain.write"],
    clientId: "client-abc",
    userId: "david",
  });
  const expected = { tenant: "david", scope: ["brain.read", "brain.write"], client_id: "client-abc" };
  assert.deepEqual(healed.newProps, expected);
  assert.deepEqual(healed.accessTokenProps, expected);
});

test("is idempotent — returns undefined once nothing is left to heal", () => {
  const already = { tenant: "david", scope: ["brain.read"], client_id: "client-abc" };
  assert.equal(healGrantProps({ props: already, scope: ["brain.read"], clientId: "client-abc" }), undefined);
});

test("backfills only client_id when scope is already present", () => {
  const healed = healGrantProps({
    props: { tenant: "david", scope: ["brain.read"] },
    scope: ["brain.read", "brain.write"],
    clientId: "client-abc",
    userId: "david",
  });
  // scope untouched even though the grant is wider — see below.
  assert.deepEqual(healed.newProps, { tenant: "david", scope: ["brain.read"], client_id: "client-abc" });
});

test("never WIDENS an existing narrower scope", () => {
  // A client may legitimately request a downscoped token (requestedScope).
  // Overwriting it from the grant would be a silent escalation.
  const healed = healGrantProps({
    props: { scope: ["brain.read"], client_id: "c" },
    scope: ["brain.read", "brain.write"],
    clientId: "c",
  });
  assert.equal(healed, undefined);
});

test("preserves unrelated props already on the grant", () => {
  const healed = healGrantProps({ props: { custom: 1, tenant: "david" }, scope: ["brain.read"], clientId: "c", userId: "david" });
  assert.equal(healed.newProps.custom, 1);
  assert.deepEqual(healed.newProps.scope, ["brain.read"]);
});

test("does not backfill scope when the grant carries none", () => {
  assert.equal(healGrantProps({ props: {}, scope: [], clientId: undefined }), undefined);
  assert.equal(healGrantProps({ props: {}, scope: undefined, clientId: undefined }), undefined);
});

test("filters non-string scope entries, and treats an all-invalid array as absent", () => {
  const healed = healGrantProps({ props: {}, scope: ["brain.read", 42, null, ""], clientId: "c", userId: "david" });
  assert.deepEqual(healed.newProps.scope, ["brain.read"]);
  const none = healGrantProps({ props: {}, scope: [42, null, ""], clientId: undefined });
  assert.equal(none, undefined);
});

test("ignores an empty-string clientId", () => {
  assert.equal(healGrantProps({ props: { scope: ["brain.read"] }, scope: ["brain.read"], clientId: "" }), undefined);
});

test("treats a malformed props value as an empty object rather than failing", () => {
  for (const props of ["a string", 42, null, [], true]) {
    const healed = healGrantProps({ props, scope: ["brain.read"], clientId: "c", userId: "david" });
    assert.deepEqual(healed.newProps, { tenant: "david", scope: ["brain.read"], client_id: "c" });
  }
});

test("NEVER THROWS on hostile or absent input — the lockout guarantee", () => {
  const hostile = [
    undefined,
    null,
    "",
    0,
    [],
    "not an object",
    { props: { get scope() { throw new Error("boom"); } }, scope: ["brain.read"] },
    { props: Object.create(null), scope: ["brain.read"], clientId: "c" },
    { props: {}, scope: { nope: true }, clientId: {} },
  ];
  for (let i = 0; i < hostile.length; i++) {
    // Note: do NOT JSON.stringify the input for the message — case 6 is a
    // throwing getter and stringifying it would throw inside the assertion.
    assert.doesNotThrow(() => healGrantProps(hostile[i]), `hostile input #${i} threw`);
  }
});

test("a props object whose getter throws degrades to undefined, not an exception", () => {
  const booby = { props: { get scope() { throw new Error("boom"); } }, scope: ["brain.read"], clientId: "c" };
  assert.equal(healGrantProps(booby), undefined);
});

test("does not mutate the props object it was given", () => {
  const props = { tenant: "david" };
  healGrantProps({ props, scope: ["brain.read"], clientId: "c", userId: "david" });
  assert.deepEqual(props, { tenant: "david" });
});

test("takes tenant from the grant owner, not a hardcoded literal", () => {
  const healed = healGrantProps({ props: {}, scope: ["brain.read"], clientId: "c", userId: "someone-else" });
  assert.equal(healed.newProps.tenant, "someone-else");
});

test("omits tenant rather than inventing one when userId is absent", () => {
  const healed = healGrantProps({ props: {}, scope: ["brain.read"], clientId: "c" });
  assert.equal(healed.newProps.tenant, undefined);
  assert.deepEqual(healed.newProps.scope, ["brain.read"]);
});

test("a downscoped token gets the REQUESTED scope, while the grant keeps the full one", () => {
  // A client may narrow a single token via the `scope` param on /oauth/token.
  // The MCP handler authorises off props, so writing the grant's full scope
  // into that token's props would hand back the access it asked not to have.
  const healed = healGrantProps({
    props: {},
    scope: ["brain.read", "brain.write"],
    requestedScope: ["brain.read"],
    clientId: "c",
    userId: "david",
  });
  assert.deepEqual(healed.accessTokenProps.scope, ["brain.read"], "token must not regain brain.write");
  assert.deepEqual(healed.newProps.scope, ["brain.read", "brain.write"], "grant keeps what was consented");
});

test("falls back to the grant scope when requestedScope is absent", () => {
  const healed = healGrantProps({ props: {}, scope: ["brain.read", "brain.write"], clientId: "c", userId: "david" });
  assert.deepEqual(healed.accessTokenProps.scope, ["brain.read", "brain.write"]);
});
