import { test } from "node:test";
import assert from "node:assert/strict";
import { authorize } from "../src/access.ts";

const env = { SYNC_CLIENT_ID: "svc-123", OWNER_EMAIL: "owner@example.test" };
const svc = { "cf-access-client-id": "svc-123" };
const owner = { "cf-access-authenticated-user-email": "Owner@Example.test" };

test("service token works only for POST /api/outside/sync", () => {
  assert.equal(authorize({ method: "POST", path: "/api/outside/sync", headers: svc }, env), "sync");
  assert.equal(authorize({ method: "GET", path: "/api/outside/sync", headers: svc }, env), null);
  assert.equal(authorize({ method: "GET", path: "/api/sessions", headers: svc }, env), null);
  assert.equal(authorize({ method: "POST", path: "/api/sessions/1/send", headers: svc }, env), null);
});

test("no path tricks", () => {
  for (const path of ["/api/outside/sync/", "/api/outside/sync/../../sessions", "/API/outside/sync", "/api/outside/sync%2f..", "//api/outside/sync"]) {
    assert.equal(authorize({ method: "POST", path, headers: svc }, env), null, path);
  }
});

test("unset SYNC_CLIENT_ID never matches a missing header", () => {
  const noSync = { OWNER_EMAIL: "owner@example.test" };
  assert.equal(authorize({ method: "POST", path: "/api/outside/sync", headers: {} }, noSync), null);
  assert.equal(authorize({ method: "GET", path: "/api/sessions", headers: {} }, noSync), null);
  assert.equal(authorize({ method: "POST", path: "/api/outside/sync", headers: { "cf-access-client-id": "" } }, { ...noSync, SYNC_CLIENT_ID: "" }), null);
});

test("wrong service id rejected", () => {
  assert.equal(authorize({ method: "POST", path: "/api/outside/sync", headers: { "cf-access-client-id": "svc-999" } }, env), null);
});

test("owner still works everywhere", () => {
  assert.equal(authorize({ method: "GET", path: "/api/sessions", headers: owner }, env), "owner");
  assert.equal(authorize({ method: "POST", path: "/api/outside/sync", headers: owner }, env), "owner");
  assert.equal(authorize({ method: "GET", path: "/", headers: { "cf-access-authenticated-user-email": "else@example.test" } }, env), null);
});
