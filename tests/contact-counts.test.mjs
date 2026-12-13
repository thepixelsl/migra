import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createBunnyRuntime } from "../server/bunny-server.mjs";
import { handleContactCounts } from "../server/contact-counts.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const target = "/api/contact-counts";
const spring = Date.parse("2026-03-29T22:00:00Z");
const now = () => spring;

function signed(time = spring, { path = target, method = "GET", key = privateKey } = {}) {
  const seconds = Math.floor(time / 1000);
  const signature = sign(null, Buffer.from(`${method}\n${path}\n${seconds}`), key).toString("base64url");
  return `Bearer ${seconds}.${signature}`;
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "artbild-report-"));
  let runtime;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  let current = spring;
  runtime = await createBunnyRuntime({
    now: () => current, contactReportPublicKey: publicKey, assetDirectory: directory,
    env: { NODE_ENV: "test", BUNNY_DATABASE_URL: `file:${join(directory, "fixture.db")}` },
  });
  const address = await runtime.listen({ host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${address.port}${target}`;
  const get = ({ authorization = signed(current), query = "", method = "GET" } = {}) => fetch(url + query, {
    method, redirect: "manual", headers: authorization ? { authorization } : {},
  });
  const insert = async (id, created, type, status = "delivered") => runtime.database.client.execute({
    sql: `INSERT INTO contact_requests (id, created_at, request_type, status, name, email, message)
          VALUES (?, ?, ?, ?, 'Beispiel', 'test@example.invalid', 'Nicht übertragen')`,
    args: [id, created, type, status],
  });
  return { get, insert, at: time => { current = Date.parse(time); } };
}

function privateHeaders(response) {
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("vary"), "Authorization");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("location"), null);
  assert.match(response.headers.get("x-robots-tag"), /noindex/);
}

test("only fixed signed GET, strict signature and two-minute bounds", async t => {
  const { get } = await fixture(t);
  const wrongKey = generateKeyPairSync("ed25519").privateKey;
  for (const authorization of [
    null, "Basic unknown", "Bearer " + "x".repeat(8192), signed() + "=", signed(spring - 121000), signed(spring + 121000),
    signed(spring, { method: "POST" }), signed(spring, { path: "/other" }), signed(spring, { key: wrongKey }),
  ]) {
    const response = await get({ authorization });
    privateHeaders(response);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  }
  for (const method of ["HEAD", "POST", "OPTIONS"]) {
    const response = await get({ method });
    privateHeaders(response);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET");
  }
  for (const query of ["?from=2026-03-01", "?tfp=true"]) {
    const response = await get({ query });
    privateHeaders(response);
    assert.equal(response.status, 400);
  }
  for (const time of [spring - 120000, spring + 120000]) {
    const response = await get({ authorization: signed(time) });
    privateHeaders(response);
    assert.deepEqual(await response.json(), {
      from: "2026-03-02", through: "2026-03-29", timeZone: "Europe/Berlin", delivered: 0, tfp: 0,
    });
  }
});

test("28 completed Berlin days across both DST transitions, only confirmed mail, TFP is a subset", async t => {
  const { get, insert, at } = await fixture(t);
  await insert("outside", "2026-03-01 22:59:59", "hochzeit");
  await insert("first", "2026-03-01 23:00:00", "standesamtliche-trauung");
  await insert("pending", "2026-03-10 12:00:00", "hochzeit", "new");
  await insert("failed", "2026-03-20 12:00:00", "tfp", "delivery_failed");
  await insert("before", "2026-03-29 00:59:59", "tfp");
  await insert("after", "2026-03-29 01:00:00", "portraitshooting");
  await insert("last", "2026-03-29 21:59:59", "hochzeit");
  await insert("today", "2026-03-29 22:00:00", "tfp");
  const result = await get();
  privateHeaders(result);
  assert.deepEqual(await result.json(), {
    from: "2026-03-02", through: "2026-03-29", timeZone: "Europe/Berlin", delivered: 4, tfp: 1,
  });
  at("2026-10-25T23:05:00Z");
  await insert("outside2", "2026-09-27 21:59:59", "tfp");
  await insert("first2", "2026-09-27 22:00:00", "hochzeit");
  await insert("summer", "2026-10-25 00:30:00", "tfp");
  await insert("winter", "2026-10-25 01:30:00", "tfp");
  await insert("last2", "2026-10-25 22:59:59", "hochzeit");
  await insert("today2", "2026-10-25 23:00:00", "hochzeit");
  assert.deepEqual(await (await get()).json(), {
    from: "2026-09-28", through: "2026-10-25", timeZone: "Europe/Berlin", delivered: 4, tfp: 2,
  });
});

test("failed, ephemeral, or invalid totals are unavailable, never converted to zero", async () => {
  const request = { method: "GET", target, authorization: signed() };
  for (const database of [
    { persistent: false, client: { execute: () => ({ rows: [{ delivered: 0, tfp: 0 }] }) } },
    { persistent: true, client: { execute: () => { throw Error("unterdrückt"); } } },
    { persistent: true, client: { execute: () => ({ rows: [{ delivered: 1, tfp: 2 }] }) } },
  ]) {
    const response = await handleContactCounts(request, { database, now, publicKey });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "contact_report_unavailable" });
  }
  assert.equal((await handleContactCounts(request, { now })).status, 401);
});
