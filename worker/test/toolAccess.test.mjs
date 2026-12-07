/**
 * `name` in a tools/call is client-controlled, so toolAccess must answer from
 * OWN properties only. A plain object literal inherits from Object.prototype,
 * which makes "constructor"/"toString"/"__proto__" look like known tools to
 * every caller that tests `access === undefined`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { toolAccess } from "../.test-build/mcp/tools.js";

test("classifies the real tools", () => {
  assert.equal(toolAccess("capture_thought"), "write");
  assert.equal(toolAccess("search_thoughts"), "read");
  assert.equal(toolAccess("agent_confirm_memory"), "write");
});

test("prototype members are NOT treated as known tools", () => {
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "isPrototypeOf"]) {
    assert.equal(toolAccess(name), undefined, `${name} leaked through the prototype chain`);
  }
});

test("unknown names are undefined", () => {
  assert.equal(toolAccess("no_such_tool"), undefined);
  assert.equal(toolAccess(""), undefined);
});
