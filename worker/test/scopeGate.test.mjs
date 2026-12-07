/**
 * Unit tests for the pre-transport scope gate.
 *
 * Two things matter most here:
 *   1. A legacy token gets a 401 (the only status the current client fleet
 *      actually re-authorizes on), a genuinely-narrow token gets a 403.
 *   2. The client-controlled tool name NEVER reaches a header. That is an
 *      auth-param injection, not a cosmetic issue.
 *
 * Run: npm test   (from worker/)
 */
import test from "node:test";
import assert from "node:assert/strict";

import { scopeGate, challengesFor } from "../.test-build/mcp/scopeGate.js";

const HOST = "open-brain-mcp.example.com";
const RM = `resource_metadata="https://${HOST}/.well-known/oauth-protected-resource"`;

// Mirrors tools.ts's SCOPE_BY_TOOL for the cases under test.
const accessOf = (name) =>
  ({ capture_thought: "write", delete_thought: "write", search_thoughts: "read" })[name];

const call = (name, extra = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} }, ...extra });

const gate = (bodyText, grantedScopes, failClosed = true) =>
  scopeGate({ bodyText, grantedScopes, failClosed, publicHost: HOST, accessOf });

test("legacy token + fail-closed → 401 invalid_token", () => {
  const d = gate(call("capture_thought"), undefined, true);
  assert.equal(d.status, 401);
  assert.match(d.wwwAuthenticate, /^Bearer error="invalid_token"/);
  assert.ok(d.wwwAuthenticate.includes(RM));
  assert.equal(JSON.parse(d.body).error, "invalid_token");
});

test("legacy token + fail-OPEN → allowed through", () => {
  assert.equal(gate(call("capture_thought"), undefined, false), null);
});

test("scoped token missing brain.write → 403 insufficient_scope", () => {
  const d = gate(call("capture_thought"), ["brain.read"]);
  assert.equal(d.status, 403);
  assert.match(d.wwwAuthenticate, /^Bearer error="insufficient_scope", scope="brain.write"/);
  assert.ok(d.wwwAuthenticate.includes(RM));
  assert.equal(JSON.parse(d.body).scope, "brain.write");
});

test("scoped token missing brain.read → 403 naming brain.read", () => {
  const d = gate(call("search_thoughts"), ["brain.write"]);
  assert.equal(d.status, 403);
  assert.match(d.wwwAuthenticate, /scope="brain.read"/);
});

test("token carrying the required scope → allowed through", () => {
  assert.equal(gate(call("capture_thought"), ["brain.read", "brain.write"]), null);
  assert.equal(gate(call("search_thoughts"), ["brain.read"]), null);
});

test("only tools/call is gated — initialize and tools/list pass", () => {
  for (const method of ["initialize", "tools/list", "notifications/initialized", "ping"]) {
    assert.equal(gate(JSON.stringify({ jsonrpc: "2.0", id: 1, method }), undefined, true), null, method);
  }
});

test("unclassified tool falls through to callTool's own 'Unknown tool'", () => {
  assert.equal(gate(call("no_such_tool"), ["brain.read"]), null);
});

test("unparseable body falls through so the SDK answers, not us", () => {
  for (const body of ["", "not json", "{", " "]) {
    assert.equal(gate(body, undefined, true), null, JSON.stringify(body));
  }
});

test("a batch is denied if ANY member is denied", () => {
  const batch = JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_thoughts" } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "capture_thought" } },
  ]);
  const d = gate(batch, ["brain.read"]);
  assert.equal(d.status, 403);
  assert.equal(d.log.tool, "capture_thought");
});

test("a batch with nothing denied passes", () => {
  const batch = JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_thoughts" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]);
  assert.equal(gate(batch, ["brain.read"]), null);
});

test("HEADER INJECTION: a hostile tool name never reaches WWW-Authenticate", () => {
  const hostile = [
    'capture_thought", scope="brain.superuser',
    "capture_thought\r\nX-Injected: yes",
    'capture_thought"',
    "capture_thought\n",
  ];
  for (const name of hostile) {
    // Classify the hostile name as a write tool so it reaches the denial path.
    const d = scopeGate({
      bodyText: call(name),
      grantedScopes: ["brain.read"],
      failClosed: true,
      publicHost: HOST,
      accessOf: () => "write",
    });
    assert.equal(d.status, 403);
    assert.ok(!d.wwwAuthenticate.includes(name), `tool name leaked into header for ${JSON.stringify(name)}`);
    assert.ok(!/[\r\n]/.test(d.wwwAuthenticate), "CRLF reached the header");
    assert.equal(d.wwwAuthenticate, `Bearer error="insufficient_scope", scope="brain.write", ${RM}`);
    // It is still available for the log line, which is where it belongs.
    assert.equal(d.log.tool, name);
  }
});

test("a malformed WORKER_PUBLIC_HOST cannot produce a malformed challenge", () => {
  const c = challengesFor('evil.com", scope="brain.superuser\r\nX: y');
  assert.ok(!/[\r\n]/.test(c.invalidToken));
  assert.ok(!/[\r\n]/.test(c.insufficient["brain.write"]));
  // Quotes stripped, so no extra auth-param can be introduced.
  assert.equal((c.invalidToken.match(/"/g) || []).length % 2, 0);
  assert.ok(!c.invalidToken.includes('scope="brain.superuser'));
});

test("malformed params are skipped rather than crashing the gate", () => {
  const bodies = [
    JSON.stringify({ method: "tools/call" }),
    JSON.stringify({ method: "tools/call", params: null }),
    JSON.stringify({ method: "tools/call", params: { name: 42 } }),
    JSON.stringify({ method: "tools/call", params: "nope" }),
    JSON.stringify([null, 42, "x"]),
    JSON.stringify(null),
  ];
  for (const b of bodies) assert.equal(gate(b, undefined, true), null, b);
});

test("an empty/garbage public host still yields a resolvable resource_metadata URL", () => {
  for (const host of ["", "///", "\r\n"]) {
    const c = challengesFor(host);
    assert.ok(!c.invalidToken.includes("https:///"), `authority-less URL for ${JSON.stringify(host)}`);
    assert.match(c.invalidToken, /resource_metadata="https:\/\/[A-Za-z0-9.\-:]+\//);
  }
});
