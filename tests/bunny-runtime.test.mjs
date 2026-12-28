import assert from "node:assert/strict";
import { TEST_ADMIN_SECRET, TEST_SETUP_TOKEN, TEST_ADMIN_ORIGIN, enrollTestAdmin, loginTestAdmin, adminTestClient } from "./helpers/admin-login.mjs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import {
  AGENT_AVAILABILITY_MAX_BODY_BYTES,
  AGENT_AVAILABILITY_MAX_DATES,
  AGENT_AVAILABILITY_MAXIMUM_ADVANCE_MONTHS,
  AGENT_AVAILABILITY_RECOMMENDED_WEDDING_INQUIRY_LEAD_TIME_MONTHS,
  agentAvailabilityDateBounds,
} from "../functions/_agent-availability-contract.js";
import {
  AGENT_RATE_LIMIT_WINDOW_MS,
  reserveAgentAvailabilityRequest,
} from "../functions/_agent-rate-limit.js";
import {
  PUBLIC_AVAILABILITY_MAX_UNIQUE_DATES,
  PUBLIC_AVAILABILITY_RATE_LIMIT_WINDOW_MS,
  reservePublicAvailabilityDate,
} from "../functions/_public-availability-rate-limit.js";
import { contactDateBoundsAt } from "../functions/_contact-date-bounds.js";
import { onRequestPost as handleContactPost } from "../functions/api/contact.js";
import {
  ADMIN_AUTH_MAX_ATTEMPTS,
  ADMIN_AUTH_RATE_LIMIT_WINDOW_MS,
} from "../server/admin-auth-rate-limit.mjs";
import { createBunnyRuntime } from "../server/bunny-server.mjs";
import { AgentRateLimiter } from "../src/AgentRateLimiter.js";
import {
  agentAvailabilityRules,
  singleDateAvailabilityRules,
} from "../src/data/agentBooking.mjs";

let baseUrl;
let publicUrl;
let runtime;
let temporaryDirectory;
const sentMessages = [];
let authNow = Date.now();
let adminFixture;

function shiftDate(value, days) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const AGENT_DATE_BOUNDS = agentAvailabilityDateBounds();
const CONTACT_DATE_BOUNDS = contactDateBoundsAt(new Date(), "Europe/Berlin");
const CONTACT_TEST_DATE = shiftDate(CONTACT_DATE_BOUNDS.minDate, 30);
const AGENT_TEST_DATES = {
  first: shiftDate(AGENT_DATE_BOUNDS.maxDate, -120),
  blocked: shiftDate(AGENT_DATE_BOUNDS.maxDate, -90),
  availableOne: shiftDate(AGENT_DATE_BOUNDS.maxDate, -60),
  availableTwo: shiftDate(AGENT_DATE_BOUNDS.maxDate, -30),
  tooFar: shiftDate(AGENT_DATE_BOUNDS.maxDate, 1),
};

function basicAuth(username = "york", password = "dev-secret") {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

before(async () => {
  temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "artbild-bunny-"));
  const assetDirectory = path.join(temporaryDirectory, "dist");
  await mkdir(path.join(assetDirectory, "about"), { recursive: true });
  await mkdir(path.join(assetDirectory, "admin-termine"), { recursive: true });
  await mkdir(path.join(assetDirectory, "api", "agent-availability"), { recursive: true });
  await mkdir(path.join(assetDirectory, "_astro"), { recursive: true });
  await mkdir(path.join(assetDirectory, "web-stories", "test-story"), { recursive: true });
  await Promise.all([
    writeFile(path.join(assetDirectory, "index.html"), "<!doctype html><h1>Start</h1>"),
    writeFile(path.join(assetDirectory, "web-stories", "test-story", "index.html"), "<!doctype html><html amp><amp-story>Story</amp-story></html>"),
    writeFile(path.join(assetDirectory, "about", "index.html"), "<!doctype html><h1>Über uns</h1>"),
    writeFile(path.join(assetDirectory, "admin-termine", "index.html"), "<!doctype html><h1>Admin</h1>"),
    writeFile(path.join(assetDirectory, "fuer-agenten.md"), "# Buchungsinformationen für KI-Agenten"),
    writeFile(path.join(assetDirectory, "llms.txt"), "# Artbild-Fotografie"),
    writeFile(
      path.join(assetDirectory, "sitemap.xml"),
      '<?xml version="1.0" encoding="UTF-8"?><?xml-stylesheet type="text/xsl" href="/sitemap.xsl"?><urlset></urlset>',
    ),
    writeFile(
      path.join(assetDirectory, "sitemap.xsl"),
      '<?xml version="1.0" encoding="UTF-8"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"></xsl:stylesheet>',
    ),
    writeFile(
      path.join(assetDirectory, "api", "agent-availability", "openapi.json"),
      JSON.stringify({ openapi: "3.1.0" }),
    ),
    writeFile(path.join(assetDirectory, "404.html"), "<!doctype html><h1>Nicht gefunden</h1>"),
    writeFile(path.join(assetDirectory, "_astro", "app.js"), "console.log('ok')"),
  ]);

  runtime = await createBunnyRuntime({
    assetDirectory,
    now: () => authNow,
    contactMailer: async (message) => sentMessages.push(message),
    env: {
      ADMIN_EMAIL: "info@example.com",
      ADMIN_PASSWORD: "dev-secret",
      ADMIN_USERNAME: "york",
      ADMIN_SESSION_SECRET: TEST_ADMIN_SECRET,
      ADMIN_MFA_SETUP_TOKEN: TEST_SETUP_TOKEN,
      ADMIN_PUBLIC_ORIGIN: TEST_ADMIN_ORIGIN,
      AGENT_API_CLIENTS_JSON: JSON.stringify({
        "OpenAI Terminassistent": "verified-agent-test-token-1234567890",
      }),
      AGENT_RATE_LIMIT_SALT: "agent-test-only-random-salt-with-32-characters",
      BUNNY_DATABASE_URL: `file:${path.join(temporaryDirectory, "runtime.db")}`,
      CONTACT_FROM: "mail@example.com",
      CONTACT_HASH_SALT: "test-only-random-salt-with-32-characters",
      CONTACT_TO: "info@example.com",
      DEV_NOINDEX: "false",
      STRATO_SMTP_PASS: "not-used-by-test-mailer",
      STRATO_SMTP_USER: "mail@example.com",
    },
  });
  const address = await runtime.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${address.port}`;
  publicUrl = TEST_ADMIN_ORIGIN;
  adminFixture = await enrollTestAdmin(baseUrl, authNow);
});

after(async () => {
  await runtime?.close();
  await rm(temporaryDirectory, { recursive: true, force: true });
});

test("health and readiness endpoints report a ready persistent database", async () => {
  for (const route of ["/healthz", "/readyz"]) {
    const response = await fetch(`${baseUrl}${route}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, database: "bunny" });
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
  }
});

test("rejects invalid request URL metadata and keeps serving subsequent requests", async () => {
  for (const headers of [
    { "X-Forwarded-Host": "localhost:65536" },
    { "X-Forwarded-Proto": "ftp" },
  ]) {
    const response = await fetch(`${baseUrl}/healthz`, { headers, redirect: "manual" });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.has("location"), false);
    assert.equal(await response.text(), "Bad Request");
  }

  const ready = await fetch(`${baseUrl}/readyz`);
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).ok, true);
});

test("rejects a request target without an application path", async () => {
  const response = await new Promise((resolve, reject) => {
    const request = httpRequest(baseUrl, { method: "OPTIONS", path: "*" }, resolve);
    request.once("error", reject);
    request.end();
  });
  response.resume();
  assert.equal(response.statusCode, 400);
  assert.equal(response.headers["cache-control"], "no-store");
});

test("keeps redirects on configured Bunny authorities", async () => {
  for (const route of ["/about", "/freie-termine/", "/agenten-test"]) {
    for (const host of ["unconfigured.invalid", "artbild-fotografie.de:8443"]) {
      const rejected = await fetch(`${baseUrl}${route}`, {
        headers: { "X-Forwarded-Host": host },
        redirect: "manual",
      });
      assert.equal(rejected.status, 400, route);
      assert.equal(rejected.headers.has("location"), false, route);
      await rejected.body?.cancel();
    }
  }

  const canonical = await fetch(`${baseUrl}/about?ref=test`, {
    headers: { "X-Forwarded-Host": "www.artbild-fotografie.ch", "X-Forwarded-Proto": "http" },
    redirect: "manual",
  });
  assert.equal(canonical.status, 301);
  assert.equal(canonical.headers.get("location"), "https://artbild-fotografie.ch/about/?ref=test");

  const probe = await fetch(`${baseUrl}/readyz`, {
    headers: { "X-Forwarded-Host": "bunny-probe.internal" },
  });
  assert.equal(probe.status, 200);
  assert.equal((await probe.json()).ok, true);
});

test("indexes only the configured production host", async () => {
  const production = await fetch(`${baseUrl}/`, {
    headers: { "X-Forwarded-Host": "artbild-fotografie.de" },
  });
  assert.equal(production.status, 200);
  assert.equal(production.headers.has("x-robots-tag"), false);

  const preview = await fetch(`${baseUrl}/`, {
    headers: { "X-Forwarded-Host": "mc-k5f22r07h0.bunny.run" },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");

  const privateProductionPage = await fetch(`${baseUrl}/admin-login/`, {
    headers: { "X-Forwarded-Host": "artbild-fotografie.de" },
  });
  assert.equal(privateProductionPage.status, 200);
  assert.equal(
    privateProductionPage.headers.get("x-robots-tag"),
    "noindex, nofollow, noarchive",
  );
});

test("serves static pages, redirects directories, and preserves a real 404", async () => {
  const homepage = await fetch(`${baseUrl}/`);
  assert.equal(homepage.status, 200);
  assert.match(await homepage.text(), /Start/);
  assert.equal(homepage.headers.get("x-content-type-options"), "nosniff");
  const contentSecurityPolicy = homepage.headers.get("content-security-policy") || "";
  assert.match(contentSecurityPolicy, /script-src[^;]+https:\/\/\*\.clarity\.ms/);
  assert.match(contentSecurityPolicy, /connect-src[^;]+https:\/\/\*\.clarity\.ms/);
  assert.match(contentSecurityPolicy, /connect-src[^;]+https:\/\/www\.googleadservices\.com/);
  assert.match(contentSecurityPolicy, /connect-src[^;]+https:\/\/www\.google\.com/);
  assert.match(contentSecurityPolicy, /connect-src[^;]+https:\/\/c\.bing\.com/);
  assert.doesNotMatch(contentSecurityPolicy, /https:\/\/(bzrcdn|bzr)\.openai\.com/);
  // GA4 may select a regional analytics.google.com collection endpoint.
  assert.match(contentSecurityPolicy, /connect-src[^;]+https:\/\/\*\.analytics\.google\.com/);
  assert.doesNotMatch(contentSecurityPolicy, /https:\/\/\*\.google\.com|https:\/\/\*\.doubleclick\.net/);

  const redirect = await fetch(`${baseUrl}/about`, { redirect: "manual" });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get("location"), `${baseUrl.replace("http:", "https:")}/about/`);

  const missing = await fetch(`${baseUrl}/gibt-es-nicht/`);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /Nicht gefunden/);

  const removedDateLinkCatalog = await fetch(`${baseUrl}/api/agent-availability/date-links`);
  assert.equal(removedDateLinkCatalog.status, 404);
});

test("isolates OpenAI measurement with an opaque sandbox and no referrer", async () => {
  const response = await fetch(`${baseUrl}/openai-conversion.html`, {
    headers: { "X-Forwarded-Host": "artbild-fotografie.de" },
  });
  const policy = response.headers.get("content-security-policy");
  assert.match(policy, /sandbox allow-scripts;/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, /script-src 'unsafe-inline' https:\/\/bzrcdn\.openai\.com/);
  assert.match(policy, /connect-src https:\/\/bzr\.openai\.com https:\/\/bzrcdn\.openai\.com/);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
});

test("permits the AMP CDN on standalone Web Stories without relaxing other routes", async () => {
  const story = await fetch(`${baseUrl}/web-stories/test-story/`);
  assert.equal(story.status, 200);
  const policy = story.headers.get("content-security-policy");
  for (const directive of ["script-src", "style-src", "connect-src"]) {
    assert.match(policy, new RegExp(`${directive}[^;]+https://cdn\\.ampproject\\.org`));
  }
  assert.equal(story.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
  for (const route of ["/", "/about/", "/admin-login/", "/api/availability", "/web-stories-test/"]) {
    const response = await fetch(`${baseUrl}${route}`);
    assert.doesNotMatch(response.headers.get("content-security-policy"), /ampproject/);
  }
});

test("uses immutable caching for built Astro assets", async () => {
  const response = await fetch(`${baseUrl}/_astro/app.js`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

test("does not cache missing Astro assets as immutable", async () => {
  const response = await fetch(`${baseUrl}/_astro/missing.js`);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("serves the agent Markdown, llms.txt and OpenAPI files with readable types", async () => {
  const markdown = await fetch(`${baseUrl}/fuer-agenten.md`);
  assert.equal(markdown.status, 200);
  assert.equal(markdown.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.match(markdown.headers.get("link") || "", /<\/fuer-agenten\/>; rel="canonical"/);
  assert.match(markdown.headers.get("link") || "", /rel="service-desc"/);
  const markdownText = await markdown.text();
  assert.match(markdownText, /Buchungsinformationen für KI-Agenten/);
  assert.doesNotMatch(markdownText, /agent-availability\/date-links/);

  const llms = await fetch(`${baseUrl}/llms.txt`);
  assert.equal(llms.status, 200);
  assert.equal(llms.headers.get("content-type"), "text/plain; charset=utf-8");
  const llmsText = await llms.text();
  assert.match(llmsText, /Artbild-Fotografie/);
  assert.doesNotMatch(llmsText, /agent-availability\/date-links/);

  const sitemap = await fetch(`${baseUrl}/sitemap.xml`);
  assert.equal(sitemap.status, 200);
  assert.equal(sitemap.headers.get("content-type"), "application/xml; charset=utf-8");
  const sitemapXml = await sitemap.text();
  assert.match(sitemapXml, /xml-stylesheet type="text\/xsl" href="\/sitemap\.xsl"/);
  assert.match(sitemapXml, /<urlset>/);

  const sitemapStylesheet = await fetch(`${baseUrl}/sitemap.xsl`);
  assert.equal(sitemapStylesheet.status, 200);
  assert.equal(sitemapStylesheet.headers.get("content-type"), "text/xsl; charset=utf-8");
  assert.match(await sitemapStylesheet.text(), /<xsl:stylesheet/);

  const openapi = await fetch(`${baseUrl}/api/agent-availability/openapi.json`);
  assert.equal(openapi.status, 200);
  assert.equal(openapi.headers.get("content-type"), "application/json; charset=utf-8");
  assert.match(openapi.headers.get("link") || "", /<\/fuer-agenten\/>; rel="service-doc"/);
  assert.deepEqual(await openapi.json(), { openapi: "3.1.0" });
});

test("protects admin routes with password plus TOTP and rejects Basic and legacy sessions", async () => {
  const denied = await fetch(`${baseUrl}/admin-termine/`, { redirect: "manual" });
  assert.equal(denied.status, 303);
  assert.equal(denied.headers.get("location"), `${publicUrl}/admin-login/?next=/admin-termine/`);
  const page = await fetch(`${baseUrl}/admin-login/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'none'/);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.match(await page.text(), /autocomplete="current-password"/);
  const deniedBasic = await fetch(`${baseUrl}/api/admin/availability`, { headers: { Authorization: basicAuth() } });
  assert.equal(deniedBasic.status, 401);
  for (const value of ["artbild_admin_session=v1.9999999999.legacy.signature", adminFixture.cookie + "tampered"]) {
    assert.equal((await fetch(`${baseUrl}/api/admin/availability`, { headers: { Cookie: value } })).status, 401);
  }
  authNow += 30000;
  const login = await loginTestAdmin(baseUrl, adminFixture.secret, authNow);
  assert.match(login.response.headers.get("set-cookie"), /^__Host-artbild_admin_session=v2\./);
  assert.match(login.response.headers.get("set-cookie"), /HttpOnly; SameSite=Strict; Max-Age=14400; Secure/);
  assert.equal((await fetch(`${baseUrl}/api/admin/availability`, { headers: { Cookie: login.pending } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/admin/availability`, { headers: { Cookie: login.cookie } })).status, 200);
});

test("atomically rate-limits password attempts and fails closed on limiter errors", async () => {
  await runtime.database.client.execute("DELETE FROM admin_auth_attempts");
  const web = adminTestClient(baseUrl);
  const invalid = () => web.post({ username: "york", password: "wrong-password" });
  const concurrent = await Promise.all(Array.from({ length: ADMIN_AUTH_MAX_ATTEMPTS * 2 }, invalid));
  assert.equal(concurrent.filter((r) => r.status === 401).length, ADMIN_AUTH_MAX_ATTEMPTS);
  assert.equal(concurrent.filter((r) => r.status === 429).length, ADMIN_AUTH_MAX_ATTEMPTS);
  const blocked = await invalid();
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  authNow += ADMIN_AUTH_RATE_LIMIT_WINDOW_MS + 1;
  await runtime.database.cleanupAdminAuthenticationAttempts(authNow);
  assert.equal((await invalid()).status, 401);
  const originalPrepare = runtime.database.d1.prepare;
  const originalError = console.error;
  runtime.database.d1.prepare = () => { throw new Error("simulated-limiter-failure"); };
  console.error = () => {};
  try { assert.equal((await invalid()).status, 503); }
  finally { runtime.database.d1.prepare = originalPrepare; console.error = originalError; }
  await runtime.database.client.execute("DELETE FROM admin_auth_attempts");
});

test("blocks a date through admin and exposes it through the public API", async () => {
  const date = "2030-08-22";
  const adminResponse = await fetch(`${baseUrl}/api/admin/availability`, {
    method: "POST",
    headers: {
      Cookie: adminFixture.cookie,
      "Content-Type": "application/json",
      Origin: publicUrl,
    },
    body: JSON.stringify({ date, action: "block" }),
  });
  assert.equal(adminResponse.status, 200);
  assert.equal((await adminResponse.json()).available, false);

  const publicResponse = await fetch(`${baseUrl}/api/availability?date=${date}`, {
    headers: { "X-Real-IP": "198.51.100.70" },
  });
  assert.equal(publicResponse.status, 200);
  assert.deepEqual(await publicResponse.json(), { date, available: false });

  const crossOrigin = await fetch(`${baseUrl}/api/admin/availability`, {
    method: "POST",
    headers: {
      Cookie: adminFixture.cookie,
      "Content-Type": "application/json",
      Origin: "https://attacker.example",
    },
    body: JSON.stringify({ date, action: "unblock" }),
  });
  assert.equal(crossOrigin.status, 403);
});

test("limits public availability checks to three unique calendar dates per 24 hours", async () => {
  const ip = "198.51.100.71";
  const dates = [0, 1, 2, 3].map((days) => shiftDate(CONTACT_TEST_DATE, days));
  const request = (date) => fetch(`${baseUrl}/api/availability?date=${date}`, {
    headers: { "X-Real-IP": ip },
  });

  for (const [index, date] of dates.slice(0, 3).entries()) {
    const response = await request(date);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-ratelimit-limit"), "3");
    assert.equal(response.headers.get("x-ratelimit-remaining"), String(2 - index));
    assert.deepEqual(await response.json(), { date, available: true });
  }

  const repeated = await request(dates[0]);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.headers.get("x-ratelimit-remaining"), "0");

  const limited = await request(dates[3]);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal(limited.headers.get("x-ratelimit-limit"), "3");
  assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
  assert.match((await limited.json()).message, /drei unterschiedliche Kalendertage/);

  const otherClient = await fetch(`${baseUrl}/api/availability?date=${dates[3]}`, {
    headers: { "X-Real-IP": "198.51.100.72" },
  });
  assert.equal(otherClient.status, 200);

  const rows = await runtime.database.client.execute({
    sql: `SELECT ip_hash, requested_date, requested_at
      FROM public_availability_requests
      WHERE requested_date IN (?, ?, ?, ?)
      ORDER BY requested_date`,
    args: dates,
  });
  assert.equal(rows.rows.length, PUBLIC_AVAILABILITY_MAX_UNIQUE_DATES + 1);
  assert.ok(rows.rows.every((row) => /^[0-9a-f]{64}$/.test(String(row.ip_hash))));
  assert.ok(rows.rows.every((row) => Number.isFinite(Number(row.requested_at))));
});

test("shares the single-date rate limit across the agent GET alias and the legacy route", async () => {
  const ip = "198.51.100.73";
  const dates = [10, 11, 12, 13].map((days) => shiftDate(CONTACT_TEST_DATE, days));
  const request = (pathname, date) => fetch(`${baseUrl}${pathname}?date=${date}`, {
    headers: { "X-Real-IP": ip },
  });

  const first = await request("/api/agent-availability", dates[0]);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-ratelimit-limit"), "3");
  assert.equal(first.headers.get("x-ratelimit-remaining"), "2");
  assert.deepEqual(await first.json(), { date: dates[0], available: true });

  const repeatedThroughLegacyRoute = await request("/api/availability", dates[0]);
  assert.equal(repeatedThroughLegacyRoute.status, 200);
  assert.equal(repeatedThroughLegacyRoute.headers.get("x-ratelimit-remaining"), "2");

  const second = await request("/api/agent-availability", dates[1]);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("x-ratelimit-remaining"), "1");

  const third = await request("/api/availability", dates[2]);
  assert.equal(third.status, 200);
  assert.equal(third.headers.get("x-ratelimit-remaining"), "0");

  const limited = await request("/api/agent-availability", dates[3]);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("x-ratelimit-limit"), "3");
  assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
  assert.match((await limited.json()).message, /drei unterschiedliche Kalendertage/);
});

test("documents the agent availability API for machine clients", async () => {
  const response = await fetch(`${baseUrl}/api/agent-availability`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");

  const documentation = await response.json();
  assert.equal(documentation.endpoint, "/api/agent-availability");
  assert.equal(documentation.singleDateQuery.endpoint, "/api/agent-availability");
  assert.equal(documentation.singleDateQuery.method, "GET");
  assert.equal(
    documentation.singleDateQuery.urlTemplate,
    "/api/agent-availability?date=YYYY-MM-DD",
  );
  assert.equal(documentation.singleDateQuery.alternateEndpoint, "/api/availability");
  assert.equal(
    documentation.singleDateQuery.alternateUrlTemplate,
    "/api/availability?date=YYYY-MM-DD",
  );
  assert.equal(documentation.singleDateQuery.sharedRateLimitAcrossEndpoints, true);
  assert.equal(documentation.singleDateQuery.maximumDates, 1);
  assert.equal(
    documentation.singleDateQuery.rateLimit.maximumUniqueDates,
    PUBLIC_AVAILABILITY_MAX_UNIQUE_DATES,
  );
  assert.equal(
    documentation.singleDateQuery.rateLimit.windowHours,
    PUBLIC_AVAILABILITY_RATE_LIMIT_WINDOW_MS / (60 * 60 * 1000),
  );
  assert.deepEqual(documentation.singleDateQuery.responseFields, ["date", "available"]);
  assert.equal(documentation.documentation, "/fuer-agenten/");
  assert.equal(documentation.markdownDocumentation, "/fuer-agenten.md");
  assert.equal(documentation.openapi, "/api/agent-availability/openapi.json");
  assert.equal(documentation.llmsText, "/llms.txt");
  assert.equal(documentation.terms, "/fuer-agenten/#konditionen");
  assert.equal(documentation.pricing, "/fuer-agenten/#preise");
  assert.equal(documentation.bookingInquiry, "/kontakt/");
  assert.equal(documentation.advertisingPolicy, "/fuer-agenten/#werbeverbot");
  assert.equal("minimumAdvanceMonths" in documentation, false);
  assert.equal(documentation.recommendedWeddingInquiryLeadTimeMonths, 6);
  assert.equal(documentation.weddingLeadTimeIsRecommendationOnly, true);
  assert.equal(
    documentation.maximumAdvanceMonths,
    AGENT_AVAILABILITY_MAXIMUM_ADVANCE_MONTHS,
  );
  assert.equal(documentation.maxDate, AGENT_DATE_BOUNDS.maxDate);
  assert.equal(documentation.method, "POST");
  assert.equal(documentation.request.constraints.minimumDates, 1);
  assert.equal(documentation.request.constraints.maximumDates, 3);
  assert.equal(documentation.request.constraints.uniqueDates, true);
  assert.equal(documentation.request.constraints.consecutiveDatesRequired, false);
  assert.equal(documentation.request.constraints.minDate, AGENT_DATE_BOUNDS.minDate);
  assert.equal(documentation.request.constraints.maxDate, AGENT_DATE_BOUNDS.maxDate);
  assert.ok(
    documentation.request.example.dates.every(
      (date) => date >= AGENT_DATE_BOUNDS.minDate && date <= AGENT_DATE_BOUNDS.maxDate,
    ),
  );
  assert.equal(documentation.rateLimit.maximumSuccessfulRequests, 2);
  assert.equal(documentation.rateLimit.windowHours, 24);
  assert.equal(documentation.clientIdentification.unauthenticatedRequestsAllowed, true);
  assert.equal(documentation.clientIdentification.userAgentClassificationIsVerified, false);
  assert.match(documentation.clientIdentification.authentication, /Bearer-Schlüssel/);
  assert.equal(documentation.response.availabilityIsNonBinding, true);
  assert.equal(documentation.response.createsReservation, false);
  assert.equal(documentation.response.personalConfirmationRequired, true);
  assert.ok(documentation.response.fields.includes("rateLimit.limit"));
  assert.match(documentation.usagePolicy.allowed, /Buchung/);
  assert.match(documentation.usagePolicy.prohibited, /Werbung/);
  assert.match(response.headers.get("link") || "", /service-desc/);

  assert.equal(
    agentAvailabilityRules.maximumDates,
    AGENT_AVAILABILITY_MAX_DATES,
  );
  assert.equal(
    agentAvailabilityRules.maximumAdvanceMonths,
    AGENT_AVAILABILITY_MAXIMUM_ADVANCE_MONTHS,
  );
  assert.equal(
    agentAvailabilityRules.recommendedWeddingInquiryLeadTimeMonths,
    AGENT_AVAILABILITY_RECOMMENDED_WEDDING_INQUIRY_LEAD_TIME_MONTHS,
  );
  assert.equal(agentAvailabilityRules.maximumSuccessfulRequests, 2);
  assert.equal(agentAvailabilityRules.windowHours, 24);
  assert.equal(singleDateAvailabilityRules.maximumDates, 1);
  assert.equal(
    singleDateAvailabilityRules.maximumUniqueDatesPerWindow,
    PUBLIC_AVAILABILITY_MAX_UNIQUE_DATES,
  );
  assert.equal(
    singleDateAvailabilityRules.windowHours,
    PUBLIC_AVAILABILITY_RATE_LIMIT_WINDOW_MS / (60 * 60 * 1000),
  );

  const options = await fetch(`${baseUrl}/api/agent-availability`, { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("allow"), "GET, POST, OPTIONS");
  assert.equal(options.headers.get("accept-post"), "application/json");
});

test("checks up to three agent dates without exposing the blocked-date list", async () => {
  const blockedDate = AGENT_TEST_DATES.blocked;
  const availableDates = [AGENT_TEST_DATES.availableOne, AGENT_TEST_DATES.availableTwo];
  const adminResponse = await fetch(`${baseUrl}/api/admin/availability`, {
    method: "POST",
    headers: {
      Cookie: adminFixture.cookie,
      "Content-Type": "application/json",
      Origin: publicUrl,
    },
    body: JSON.stringify({ date: blockedDate, action: "block" }),
  });
  assert.equal(adminResponse.status, 200);

  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "ChatGPT-User/1.0",
    "X-Real-IP": "198.51.100.10",
  };
  const first = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers,
    body: JSON.stringify({ dates: [blockedDate, ...availableDates] }),
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const firstText = await first.text();
  assert.doesNotMatch(firstText, /blockedDates/);
  const firstPayload = JSON.parse(firstText);
  assert.deepEqual(firstPayload.results, [
    { date: blockedDate, available: false },
    { date: availableDates[0], available: true },
    { date: availableDates[1], available: true },
  ]);
  assert.match(firstPayload.advice.message, /mindestens sechs Monate im Voraus/);
  assert.equal(firstPayload.rateLimit.limit, 2);
  assert.equal(firstPayload.rateLimit.remaining, 1);
  assert.ok(Date.parse(firstPayload.rateLimit.resetAt) > Date.now());

  const second = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers,
    body: JSON.stringify({ dates: [availableDates[0]] }),
  });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).rateLimit.remaining, 0);

  const limited = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers,
    body: JSON.stringify({ dates: [availableDates[1]] }),
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  const limitedPayload = await limited.json();
  assert.deepEqual(limitedPayload.results, []);
  assert.equal(limitedPayload.rateLimit.remaining, 0);
  assert.ok(Date.parse(limitedPayload.rateLimit.resetAt) > Date.now());

  const otherClient = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers: { ...headers, "X-Real-IP": "198.51.100.11" },
    body: JSON.stringify({ dates: [availableDates[1]] }),
  });
  assert.equal(otherClient.status, 200);

  const stored = await runtime.database.client.execute(`
    SELECT ip_hash, requested_at
    FROM agent_availability_requests
    ORDER BY requested_at
  `);
  assert.ok(stored.rows.length >= 3);
  assert.ok(stored.rows.every((row) => /^[0-9a-f]{64}$/.test(String(row.ip_hash))));
  assert.ok(stored.rows.every((row) => Number.isFinite(Number(row.requested_at))));

  const columns = await runtime.database.client.execute("PRAGMA table_info(agent_availability_requests)");
  assert.deepEqual(
    columns.rows.map((row) => String(row.name)),
    ["id", "ip_hash", "requested_at"],
  );
});

test("shows exact agent requests in the protected audit without raw identifiers", async () => {
  const verifiedDate = AGENT_TEST_DATES.first;
  const verified = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers: {
      Authorization: "Bearer verified-agent-test-token-1234567890",
      "Content-Type": "application/json",
      "User-Agent": "PrivateAgent/9.7 secret-build",
      "X-Real-IP": "198.51.100.44",
    },
    body: JSON.stringify({ dates: [verifiedDate] }),
  });
  assert.equal(verified.status, 200);

  const response = await fetch(`${baseUrl}/api/admin/agent-requests`, {
    headers: { Cookie: adminFixture.cookie },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.doesNotMatch(text, /198\.51\.100\.44/);
  assert.doesNotMatch(text, /PrivateAgent\/9\.7/);
  assert.doesNotMatch(text, /verified-agent-test-token/);

  const payload = JSON.parse(text);
  assert.equal(payload.retentionDays, 30);
  const verifiedEntry = payload.requests.find(
    (entry) => entry.clientLabel === "OpenAI Terminassistent",
  );
  assert.ok(verifiedEntry);
  assert.equal(verifiedEntry.identitySource, "api_key");
  assert.equal(verifiedEntry.clientVerified, true);
  assert.deepEqual(verifiedEntry.dates, [verifiedDate]);
  assert.deepEqual(verifiedEntry.results, [{ date: verifiedDate, available: true }]);
  assert.equal(verifiedEntry.responseStatus, 200);
  assert.ok(Number.isFinite(Date.parse(verifiedEntry.requestedAt)));

  const reportedEntry = payload.requests.find(
    (entry) => entry.clientLabel === "ChatGPT" && entry.dates.length === 3,
  );
  assert.ok(reportedEntry);
  assert.equal(reportedEntry.identitySource, "user_agent");
  assert.equal(reportedEntry.clientVerified, false);
  assert.deepEqual(reportedEntry.dates, [
    AGENT_TEST_DATES.blocked,
    AGENT_TEST_DATES.availableOne,
    AGENT_TEST_DATES.availableTwo,
  ]);

  const rateLimitedEntry = payload.requests.find(
    (entry) => entry.clientLabel === "ChatGPT" && entry.responseStatus === 429,
  );
  assert.ok(rateLimitedEntry);
  assert.deepEqual(rateLimitedEntry.dates, [AGENT_TEST_DATES.availableTwo]);
  assert.deepEqual(rateLimitedEntry.results, []);

  const columns = await runtime.database.client.execute("PRAGMA table_info(agent_availability_audit)");
  assert.deepEqual(
    columns.rows.map((row) => String(row.name)),
    [
      "id",
      "requested_at",
      "client_label",
      "identity_source",
      "client_verified",
      "dates_json",
      "results_json",
      "response_status",
      "metadata_json",
    ],
  );
});

test("rejects malformed agent requests without consuming the two successful checks", async () => {
  const ip = "198.51.100.20";
  const jsonHeaders = {
    "Content-Type": "application/json",
    "X-Real-IP": ip,
  };
  const cases = [
    {
      expected: 415,
      headers: { "Content-Type": "text/plain", "X-Real-IP": ip },
      body: JSON.stringify({ dates: [AGENT_TEST_DATES.first] }),
    },
    { expected: 400, headers: jsonHeaders, body: "{" },
    { expected: 400, headers: jsonHeaders, body: JSON.stringify({ dates: [] }) },
    {
      expected: 400,
      headers: jsonHeaders,
      body: JSON.stringify({
        dates: [0, 1, 2, 3].map((days) => shiftDate(AGENT_TEST_DATES.first, days)),
      }),
    },
    {
      expected: 400,
      headers: jsonHeaders,
      body: JSON.stringify({ dates: [AGENT_TEST_DATES.first, AGENT_TEST_DATES.first] }),
    },
    { expected: 400, headers: jsonHeaders, body: JSON.stringify({ dates: ["2032-02-31"] }) },
    { expected: 400, headers: jsonHeaders, body: JSON.stringify({ dates: ["2000-01-01"] }) },
    {
      expected: 400,
      headers: jsonHeaders,
      body: JSON.stringify({ dates: [AGENT_TEST_DATES.tooFar] }),
      messagePattern: /24 Monate/,
    },
    {
      expected: 400,
      headers: jsonHeaders,
      body: JSON.stringify({ dates: [AGENT_TEST_DATES.first], client: "not-accepted" }),
    },
    {
      expected: 413,
      headers: jsonHeaders,
      body: JSON.stringify({ dates: [AGENT_TEST_DATES.first], padding: "x".repeat(600) }),
    },
  ];

  for (const testCase of cases) {
    const response = await fetch(`${baseUrl}/api/agent-availability`, {
      method: "POST",
      headers: testCase.headers,
      body: testCase.body,
    });
    assert.equal(response.status, testCase.expected);
    if (testCase.messagePattern) {
      assert.match((await response.json()).message, testCase.messagePattern);
    }
  }

  for (const expectedRemaining of [1, 0]) {
    const response = await fetch(`${baseUrl}/api/agent-availability`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ dates: [AGENT_TEST_DATES.first] }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).rateLimit.remaining, expectedRemaining);
  }

  const limited = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ dates: [AGENT_TEST_DATES.first] }),
  });
  assert.equal(limited.status, 429);
});

test("stops streamed agent bodies after 512 bytes while retaining the general Bunny limit", async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("x".repeat(300)));
      controller.enqueue(encoder.encode("x".repeat(AGENT_AVAILABILITY_MAX_BODY_BYTES)));
      controller.close();
    },
  });
  const agentResponse = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Real-IP": "198.51.100.25",
    },
    body,
    duplex: "half",
  });
  assert.equal(agentResponse.status, 413);
  assert.match(agentResponse.headers.get("content-type") || "", /^application\/json/);
  assert.deepEqual(await agentResponse.json(), {
    error: "payload_too_large",
    message: "Die Anfrage ist zu groß.",
  });

  const contactResponse = await fetch(`${baseUrl}/api/contact`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "text/plain",
      "X-Requested-With": "fetch",
    },
    body: "x".repeat(AGENT_AVAILABILITY_MAX_BODY_BYTES + 100),
  });
  assert.equal(contactResponse.status, 400);
});

test("keeps the two-request limit atomic under parallel agent checks", async () => {
  const headers = {
    "Content-Type": "application/json",
    "X-Real-IP": "198.51.100.30",
  };
  const responses = await Promise.all(
    Array.from({ length: 3 }, () => fetch(`${baseUrl}/api/agent-availability`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dates: [AGENT_TEST_DATES.availableOne] }),
    })),
  );
  assert.deepEqual(
    responses.map((response) => response.status).sort((a, b) => a - b),
    [200, 200, 429],
  );
});

test("fails closed without a trusted client IP and removes expired rate-limit rows", async () => {
  const denied = await fetch(`${baseUrl}/api/agent-availability`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dates: [AGENT_TEST_DATES.availableTwo] }),
  });
  assert.equal(denied.status, 503);

  const now = Date.now();
  await runtime.database.client.execute({
    sql: `INSERT INTO agent_availability_requests (id, ip_hash, requested_at)
      VALUES (?, ?, ?), (?, ?, ?)`,
    args: [
      "expired-agent-request",
      "a".repeat(64),
      now - (24 * 60 * 60 * 1000) - 1,
      "current-agent-request",
      "b".repeat(64),
      now,
    ],
  });

  await runtime.database.cleanupAgentAvailabilityRequests(now);
  const rows = await runtime.database.client.execute({
    sql: `SELECT id FROM agent_availability_requests
      WHERE id IN (?, ?)
      ORDER BY id`,
    args: ["expired-agent-request", "current-agent-request"],
  });
  assert.deepEqual(rows.rows.map((row) => String(row.id)), ["current-agent-request"]);
});

test("removes agent audit entries after 30 days", async () => {
  const now = Date.now();
  await runtime.database.client.execute({
    sql: `INSERT INTO agent_availability_audit (
      id, requested_at, client_label, identity_source, client_verified,
      dates_json, results_json, response_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "expired-agent-audit",
      now - (30 * 24 * 60 * 60 * 1000) - 1,
      "Expired",
      "unknown",
      0,
      "[]",
      "[]",
      503,
      "current-agent-audit",
      now,
      "Current",
      "unknown",
      0,
      "[]",
      "[]",
      503,
    ],
  });

  await runtime.database.cleanupAgentAvailabilityAudit(now);
  const rows = await runtime.database.client.execute({
    sql: `SELECT id FROM agent_availability_audit
      WHERE id IN (?, ?)
      ORDER BY id`,
    args: ["expired-agent-audit", "current-agent-audit"],
  });
  assert.deepEqual(rows.rows.map((row) => String(row.id)), ["current-agent-audit"]);
});

test("uses one EU Durable Object per HMAC identity when Bunny D1 is absent", async () => {
  const rawIp = "203.0.113.42";
  const resetAt = new Date(Date.now() + AGENT_RATE_LIMIT_WINDOW_MS).toISOString();
  let selectedJurisdiction = "";
  let selectedName = "";
  let invokedPath = "";

  const env = {
    AGENT_RATE_LIMIT_SALT: "agent-do-test-only-random-salt-with-32-characters",
    AGENT_RATE_LIMITER: {
      jurisdiction(value) {
        selectedJurisdiction = value;
        return {
          getByName(name) {
            selectedName = name;
            return {
              async fetch(input, init) {
                invokedPath = new URL(input).pathname;
                assert.equal(init.method, "POST");
                return Response.json({
                  allowed: true,
                  limit: 2,
                  remaining: 1,
                  resetAt,
                });
              },
            };
          },
        };
      },
    },
  };
  const request = new Request("https://example.test/api/agent-availability", {
    headers: { "CF-Connecting-IP": rawIp },
  });

  const rateLimit = await reserveAgentAvailabilityRequest(request, env);
  assert.deepEqual(rateLimit, {
    allowed: true,
    limit: 2,
    remaining: 1,
    resetAt,
  });
  assert.equal(selectedJurisdiction, "eu");
  assert.match(selectedName, /^[0-9a-f]{64}$/);
  assert.notEqual(selectedName, rawIp);
  assert.equal(invokedPath, "/reserve");

  await assert.rejects(
    reserveAgentAvailabilityRequest(request, {
      AGENT_RATE_LIMIT_SALT: env.AGENT_RATE_LIMIT_SALT,
      AGENT_RATE_LIMIT_KV: { get: async () => null, put: async () => {} },
    }),
    /missing_agent_rate_limiter/,
  );
});

test("uses a separate EU Durable Object identity for public availability limits", async () => {
  const rawIp = "203.0.113.43";
  const date = "2030-06-15";
  const resetAt = new Date(Date.now() + PUBLIC_AVAILABILITY_RATE_LIMIT_WINDOW_MS).toISOString();
  let selectedJurisdiction = "";
  let selectedName = "";
  let invokedPath = "";
  let invokedDate = "";

  const env = {
    CONTACT_HASH_SALT: "public-do-test-only-random-salt-with-32-characters",
    AGENT_RATE_LIMITER: {
      jurisdiction(value) {
        selectedJurisdiction = value;
        return {
          getByName(name) {
            selectedName = name;
            return {
              async fetch(input, init) {
                invokedPath = new URL(input).pathname;
                invokedDate = JSON.parse(init.body).date;
                return Response.json({
                  allowed: true,
                  limit: PUBLIC_AVAILABILITY_MAX_UNIQUE_DATES,
                  remaining: 2,
                  resetAt,
                });
              },
            };
          },
        };
      },
    },
  };
  const request = new Request(`https://example.test/api/availability?date=${date}`, {
    headers: { "CF-Connecting-IP": rawIp },
  });

  const rateLimit = await reservePublicAvailabilityDate(request, env, date);
  assert.deepEqual(rateLimit, {
    allowed: true,
    limit: 3,
    remaining: 2,
    resetAt,
  });
  assert.equal(selectedJurisdiction, "eu");
  assert.match(selectedName, /^[0-9a-f]{64}$/);
  assert.notEqual(selectedName, rawIp);
  assert.equal(invokedPath, "/reserve-public-date");
  assert.equal(invokedDate, date);
});

test("keeps Durable Object reservations atomic and alarms away expired timestamps", async () => {
  class FakeStorage {
    constructor() {
      this.values = new Map();
      this.alarmAt = null;
      this.transactionQueue = Promise.resolve();
    }

    async transaction(callback) {
      const previous = this.transactionQueue;
      let release;
      this.transactionQueue = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await callback({
          get: async (key) => structuredClone(this.values.get(key)),
          put: async (key, value) => this.values.set(key, structuredClone(value)),
          delete: async (key) => this.values.delete(key),
        });
      } finally {
        release();
      }
    }

    async setAlarm(timestamp) {
      this.alarmAt = timestamp;
    }

    async deleteAlarm() {
      this.alarmAt = null;
    }
  }

  const storage = new FakeStorage();
  const limiter = new AgentRateLimiter({ storage });
  const start = Date.UTC(2030, 0, 1, 12);
  let nextTime = start;
  limiter.currentTime = () => {
    const value = nextTime;
    nextTime += 1_000;
    return value;
  };
  const reserve = () => limiter.fetch(new Request(
    "https://agent-rate-limiter.internal/reserve",
    { method: "POST" },
  ));

  const states = await Promise.all(
    [reserve(), reserve(), reserve()].map(async (responsePromise) => {
      const response = await responsePromise;
      assert.equal(response.status, 200);
      return response.json();
    }),
  );
  assert.equal(states.filter((state) => state.allowed).length, 2);
  assert.equal(states.filter((state) => !state.allowed).length, 1);
  assert.deepEqual([...storage.values.keys()], ["activeTimestamps"]);
  assert.deepEqual(storage.values.get("activeTimestamps"), [start, start + 1_000]);
  assert.ok(storage.values.get("activeTimestamps").every(Number.isFinite));
  assert.equal(storage.alarmAt, start + AGENT_RATE_LIMIT_WINDOW_MS);

  limiter.currentTime = () => start + AGENT_RATE_LIMIT_WINDOW_MS + 1;
  await limiter.alarm();
  assert.deepEqual(storage.values.get("activeTimestamps"), [start + 1_000]);
  assert.equal(storage.alarmAt, start + 1_000 + AGENT_RATE_LIMIT_WINDOW_MS);

  limiter.currentTime = () => start + 1_000 + AGENT_RATE_LIMIT_WINDOW_MS + 1;
  await limiter.alarm();
  assert.deepEqual([...storage.values.keys()], []);
  assert.equal(storage.alarmAt, null);
});

test("keeps public date reservations atomic in the Durable Object", async () => {
  class FakeStorage {
    constructor() {
      this.values = new Map();
      this.alarmAt = null;
      this.transactionQueue = Promise.resolve();
    }

    async transaction(callback) {
      const previous = this.transactionQueue;
      let release;
      this.transactionQueue = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await callback({
          get: async (key) => structuredClone(this.values.get(key)),
          put: async (key, value) => this.values.set(key, structuredClone(value)),
          delete: async (key) => this.values.delete(key),
        });
      } finally {
        release();
      }
    }

    async setAlarm(timestamp) {
      this.alarmAt = timestamp;
    }

    async deleteAlarm() {
      this.alarmAt = null;
    }
  }

  const storage = new FakeStorage();
  const limiter = new AgentRateLimiter({ storage });
  const start = Date.UTC(2031, 0, 1, 12);
  limiter.currentTime = () => start;
  const reserve = (date) => limiter.fetch(new Request(
    "https://agent-rate-limiter.internal/reserve-public-date",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date }),
    },
  ));

  const dates = ["2031-06-01", "2031-06-02", "2031-06-03", "2031-06-04"];
  const responses = await Promise.all(dates.map(reserve));
  const states = await Promise.all(responses.map((response) => response.json()));
  assert.equal(states.filter((state) => state.allowed).length, 3);
  assert.equal(states.filter((state) => !state.allowed).length, 1);

  const repeated = await reserve(dates[0]);
  assert.equal((await repeated.json()).allowed, true);
  assert.equal(storage.values.get("publicAvailabilityDates").length, 3);
  assert.equal(storage.alarmAt, start + PUBLIC_AVAILABILITY_RATE_LIMIT_WINDOW_MS);

  limiter.currentTime = () => start + PUBLIC_AVAILABILITY_RATE_LIMIT_WINDOW_MS + 1;
  await limiter.alarm();
  assert.deepEqual([...storage.values.keys()], []);
  assert.equal(storage.alarmAt, null);
});

test("starts each contact form independently, without a cache, cookies or contact rows", async () => {
  const start = async () => {
    const response = await fetch(`${baseUrl}/api/inquiry-start`, { method: "POST" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    const { token } = await response.json();
    assert.ok(token);
    return token;
  };
  const first = await start();
  assert.notEqual(first, await start());
  const { rows } = await runtime.database.client.execute("SELECT id FROM contact_requests");
  assert.equal(rows.length, 0);
  assert.equal(sentMessages.length, 0);
});

test("accepts a valid contact request through the injected Node mailer", async () => {
  const form = new FormData();
  form.set("name", "Test Paar");
  form.set("email", "test@example.com");
  form.set("request_type", "hochzeit");
  form.set("event_date", CONTACT_TEST_DATE);
  form.set("location", "Hamburg");
  form.set("message", "Kontrollierte Testanfrage");
  form.set("security_year", String(new Date().getFullYear()));
  form.set("privacy", "yes");
  form.set("website", "");
  form.set("js_enabled", "0");
  form.set("source_path", "/kontakt/");

  const response = await fetch(`${baseUrl}/api/contact`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "X-Requested-With": "fetch",
    },
    body: form,
  });

  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].to.email, "info@example.com");
  assert.equal(sentMessages[0].reply.email, "test@example.com");

  const stored = await runtime.database.client.execute({
    sql: `SELECT status, security_year, user_agent, ip_hash
      FROM contact_requests
      WHERE email = ?
      ORDER BY created_at DESC
      LIMIT 1`,
    args: ["test@example.com"],
  });
  assert.equal(stored.rows[0].status, "delivered");
  assert.equal(stored.rows[0].security_year, null);
  assert.equal(stored.rows[0].user_agent, null);
  assert.match(String(stored.rows[0].ip_hash), /^[0-9a-f]{64}$/);
});

test("rejects malformed, past, and overly distant contact dates with 4xx responses", async () => {
  const cases = [
    ["2026-02-30", /gültiges Datum/],
    [shiftDate(CONTACT_DATE_BOUNDS.minDate, -1), /Vergangenheit/],
    [shiftDate(CONTACT_DATE_BOUNDS.maxDate, 1), /höchstens/],
  ];

  for (const [eventDate, expectedMessage] of cases) {
    const form = new FormData();
    form.set("name", "Datumsprüfung");
    form.set("email", "date-check@example.com");
    form.set("request_type", "hochzeit");
    form.set("event_date", eventDate);
    form.set("location", "Hamburg");
    form.set("security_year", String(new Date().getFullYear()));
    form.set("privacy", "yes");

    const response = await fetch(`${baseUrl}/api/contact`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "X-Requested-With": "fetch",
      },
      body: form,
    });

    assert.equal(response.status, 422);
    assert.match((await response.json()).message, expectedMessage);
  }
});

test("keeps the contact endpoint POST-only and ignores query-string dates", async () => {
  const response = await fetch(
    `${baseUrl}/api/contact?event_date=${encodeURIComponent(CONTACT_TEST_DATE)}`,
    { redirect: "manual" },
  );
  assert.equal(response.status, 405);
  assert.doesNotMatch(await response.text(), new RegExp(CONTACT_TEST_DATE));
});

test("removes short-lived security data and expires database copies", async () => {
  await runtime.database.client.execute({
    sql: `INSERT INTO contact_requests (
      id, created_at, name, email, message, security_year, user_agent, ip_hash
    ) VALUES (?, datetime('now', '-31 minutes'), ?, ?, ?, ?, ?, ?)`,
    args: [
      "security-expired",
      "Security Test",
      "security@example.com",
      "Test",
      "2026",
      "test-browser",
      "hash-value",
    ],
  });
  await runtime.database.client.execute({
    sql: `INSERT INTO contact_requests (
      id, created_at, name, email, message
    ) VALUES (?, datetime('now', '-31 days'), ?, ?, ?)`,
    args: ["request-expired", "Old Test", "old@example.com", "Test"],
  });

  await runtime.database.cleanupContactRequests();

  const securityExpired = await runtime.database.client.execute({
    sql: `SELECT security_year, user_agent, ip_hash
      FROM contact_requests
      WHERE id = ?`,
    args: ["security-expired"],
  });
  assert.equal(securityExpired.rows.length, 1);
  assert.equal(securityExpired.rows[0].security_year, null);
  assert.equal(securityExpired.rows[0].user_agent, null);
  assert.equal(securityExpired.rows[0].ip_hash, null);

  const requestExpired = await runtime.database.client.execute({
    sql: "SELECT id FROM contact_requests WHERE id = ?",
    args: ["request-expired"],
  });
  assert.equal(requestExpired.rows.length, 0);
});

test("rejects a valid request when direct STRATO SMTP is not configured", async () => {
  const form = new FormData();
  form.set("name", "SMTP Test");
  form.set("email", "smtp@example.com");
  form.set("request_type", "hochzeit");
  form.set("event_date", CONTACT_TEST_DATE);
  form.set("location", "Hamburg");
  form.set("message", "Kontrollierte Testanfrage ohne Mailtransport");
  form.set("security_year", String(new Date().getFullYear()));
  form.set("privacy", "yes");
  const response = await handleContactPost({
    request: new Request("https://dev.example/api/contact", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "X-Requested-With": "fetch",
      },
      body: form,
    }),
    env: {
      CONTACT_HASH_SALT: "test-only-random-salt-with-32-characters",
    },
  });

  assert.equal(response.status, 503);
  assert.equal((await response.json()).ok, false);
});
