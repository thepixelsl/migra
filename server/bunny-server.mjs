/* hub-content-removals */
import {readFile as readRemovalFile} from 'node:fs/promises';
import {contentRemovalResponse} from './hub-content-response.mjs';
import { createAgentNetworkRegistry } from "./agent-networks.mjs";
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AGENT_AVAILABILITY_MAX_BODY_BYTES } from "../functions/_agent-availability-contract.js";
import worker from "../src/worker.js";
import { webStorySecurityPolicy } from "../src/lib/webStorySecurity.mjs";
import { adminAuthPath, createAdminAuthentication } from "./admin-auth.mjs";
import { createAssetBinding } from "./bunny-assets.mjs";
import { createBunnyDatabase } from "./bunny-database.mjs";
import { createContactMailer } from "./bunny-mailer.mjs";
import { CONTACT_COUNTS_PATH, handleContactCounts } from "./contact-counts.mjs";
import { handleAgentAvailabilityTrial, isAgentAvailabilityTrialPath } from "./agent-availability-trial.mjs";

const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ASSET_DIRECTORY = path.resolve(MODULE_DIRECTORY, "../dist");
const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
const MAX_ADMIN_LOGIN_BODY_BYTES = 8 * 1024;
const HEALTH_PATHS = new Set(["/healthz", "/readyz"]);
const BUNNY_PUBLIC_AUTHORITIES = [
  "artbild-fotografie.de", "www.artbild-fotografie.de",
  "artbild-fotografie.ch", "www.artbild-fotografie.ch",
  "mc-k5f22r07h0.bunny.run", "mc-k5f22r07h0.b-cdn.net",
];
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const HSTS_HEADER_VALUE = "max-age=31536000; includeSubDomains; preload";
const CONTENT_SECURITY_POLICY_DIRECTIVES = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline' https://www.googleadservices.com https://www.google.com https://www.googletagmanager.com https://connect.facebook.net https://*.clarity.ms",
  "connect-src 'self' https://www.google.com https://www.google.de https://www.google.ch https://www.googleadservices.com https://googleads.g.doubleclick.net https://pagead2.googlesyndication.com https://ad.doubleclick.net https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com https://connect.facebook.net https://www.facebook.com https://*.clarity.ms https://c.bing.com",
];

function firstHeaderValue(value) {
  return String(value || "").split(",", 1)[0].trim();
}

function adminPath(pathname) {
  return pathname === "/admin-termine" || pathname.startsWith("/admin-termine/")
    || pathname === "/api/admin" || pathname.startsWith("/api/admin/");
}

function adminDenied(configured, unavailable = false) {
  return new Response(configured && !unavailable ? "Anmeldung erforderlich." : "Admin-Anmeldung vorübergehend nicht verfügbar.", {
    status: configured && !unavailable ? 401 : 503,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8", "X-Robots-Tag": "noindex, nofollow, noarchive" },
  });
}

function adminRedirect(location) {
  return new Response(null, { status: 303, headers: { "Cache-Control": "no-store", Location: location } });
}

async function readRequestBody(request, maxBytes = MAX_REQUEST_BODY_BYTES) {
  const contentLength = Number.parseInt(request.headers["content-length"] || "0", 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new RangeError("request_body_too_large");
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new RangeError("request_body_too_large");
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

function readRequestMetadata(request, env, approvedAuthorities) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }

  // Identity headers from an unsupported upstream must never authorize access.
  headers.delete("cf-access-authenticated-user-email");
  headers.delete("cf-connecting-ip");
  const realIp = firstHeaderValue(headers.get("x-real-ip"));
  if (realIp) headers.set("x-real-ip", realIp);

  const publicProtocol = firstHeaderValue(headers.get("x-forwarded-proto"))
    || String(env.BUNNY_PUBLIC_SCHEME || "https");
  const publicHost = firstHeaderValue(headers.get("x-forwarded-host"))
    || firstHeaderValue(headers.get("host"))
    || "localhost";
  // Accept an origin-form target and keep its authority separate from its path.
  const target = request.url;
  if (!target?.startsWith("/") || target.startsWith("//")
    || target.split("?", 1)[0].includes("\\") || /[\u0000-\u0020\u007f#]/.test(target)
    || !/^https?$/i.test(publicProtocol) || /[/\\?#@\s]/.test(publicHost)) {
    return null;
  }

  const url = URL.parse(target, `${publicProtocol}://${publicHost}`);
  if (!url) return null;
  const localDevelopment = env.NODE_ENV !== "production"
    && LOOPBACK_PEERS.has(request.socket.remoteAddress)
    && LOOPBACK_HOSTNAMES.has(url.hostname);
  // Health probes answer directly and can use the container's internal host.
  // All other handlers, including redirects, see an approved authority only.
  if (!approvedAuthorities.has(url.host) && !localDevelopment && !HEALTH_PATHS.has(url.pathname)) {
    return null;
  }
  headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
  return { headers, url };
}

async function toWebRequest(request, { headers, url }) {
  let maxBodyBytes = MAX_REQUEST_BODY_BYTES;
  if (url.pathname === "/api/inquiry-start") maxBodyBytes = 0;
  else if (url.pathname === "/api/agent-availability") maxBodyBytes = AGENT_AVAILABILITY_MAX_BODY_BYTES;
  else if (adminAuthPath(url.pathname)) maxBodyBytes = MAX_ADMIN_LOGIN_BODY_BYTES;
  const body = request.method === "GET" || request.method === "HEAD"
    ? undefined
    : await readRequestBody(request, maxBodyBytes);

  return new Request(url, {
    method: request.method,
    headers,
    body,
  });
}

function indexableHosts(env) {
  return new Set(
    String(
      env.BUNNY_INDEXABLE_HOSTS
        || "artbild-fotografie.de,www.artbild-fotografie.de",
    )
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean),
  );
}

function withBunnyHeaders(response, env, requestUrl) {
  const headers = new Headers(response.headers);
  const hostname = String(requestUrl?.hostname || "").toLowerCase();
  const pathname = String(requestUrl?.pathname || "");
  const securePublicOrigin = String(env.BUNNY_PUBLIC_SCHEME || "https").toLowerCase() !== "http";
  headers.delete("Server");
  if (securePublicOrigin) headers.set("Strict-Transport-Security", HSTS_HEADER_VALUE);
  headers.set("Content-Security-Policy", webStorySecurityPolicy([
    ...CONTENT_SECURITY_POLICY_DIRECTIVES,
    ...(securePublicOrigin ? ["upgrade-insecure-requests"] : []),
  ].join("; "), pathname));
  if (adminAuthPath(pathname)) {
    headers.set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none'");
    // `no-referrer` also turns browser form POST Origin into null. Preserve
    // same-origin form proof while withholding referrers from other sites.
    headers.set("Referrer-Policy", "same-origin");
    headers.set("X-Frame-Options", "DENY");
  }
  headers.set("X-Content-Type-Options", "nosniff");
  if (!adminAuthPath(pathname)) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (pathname === "/openai-conversion.html") {
    headers.set("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; form-action 'none'; script-src 'unsafe-inline' https://bzrcdn.openai.com; connect-src https://bzr.openai.com https://bzrcdn.openai.com");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    headers.set("Cache-Control", "no-store");
  }
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  const privatePath = pathname.startsWith("/api/")
    || pathname.startsWith("/admin-termine")
    || adminAuthPath(pathname);
  const productionIndexingEnabled = env.DEV_NOINDEX === "false";
  const recognizedProductionHost = indexableHosts(env).has(hostname);
  if (!productionIndexingEnabled || !recognizedProductionHost || privatePath) {
    headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  }
  if (
    pathname.startsWith("/api/")
    || pathname.startsWith("/admin-termine")
    || adminAuthPath(pathname)
  ) {
    const privateResponse = pathname.startsWith("/admin-termine") || adminAuthPath(pathname) || pathname === CONTACT_COUNTS_PATH;
    headers.set("Cache-Control", privateResponse ? "private, no-store" : "no-store");
  }
  if (
    pathname.startsWith("/admin-termine")
    || pathname.startsWith("/api/admin/")
    || adminAuthPath(pathname)
  ) {
    headers.set("Vary", "Authorization, Cookie");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function writeNodeResponse(nodeResponse, response) {
  nodeResponse.statusCode = response.status;
  nodeResponse.statusMessage = response.statusText;
  for (const [name, value] of response.headers) nodeResponse.setHeader(name, value);

  if (!response.body) {
    nodeResponse.end();
    return;
  }

  await new Promise((resolve, reject) => {
    const body = Readable.fromWeb(response.body);
    body.once("error", reject);
    nodeResponse.once("error", reject);
    nodeResponse.once("finish", resolve);
    body.pipe(nodeResponse);
  });
}

export async function createBunnyRuntime(options = {}) {
  const env = { ...process.env, ...(options.env || {}) };
  const database = options.database || await createBunnyDatabase(env);
  const adminAuthentication = createAdminAuthentication({ env, database, now: options.now || Date.now });
  const approvedAuthorities = new Set([...BUNNY_PUBLIC_AUTHORITIES, ...indexableHosts(env)]);
  if (adminAuthentication.origin) approvedAuthorities.add(new URL(adminAuthentication.origin).host);
  const contactMailer = options.contactMailer ?? createContactMailer(env);
  const assetDirectory = options.assetDirectory || env.ASSET_DIRECTORY || DEFAULT_ASSET_DIRECTORY;

  const contentRemovals = await readRemovalFile(path.join(assetDirectory,'hub-content-removals.json'),'utf8').then(JSON.parse).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  const agentNetworks = options.agentNetworks || createAgentNetworkRegistry();
  if (env.NODE_ENV === "production") agentNetworks.start?.();

  const workerEnv = {
    ...env,
    ASSETS: createAssetBinding(assetDirectory),
    AVAILABILITY_KV: database.kv,
    AGENT_AUDIT_DB: database.d1,
    AGENT_NETWORK_LOOKUP: (address) => agentNetworks.lookup(address),
    AGENT_RATE_LIMIT_DB: database.d1,
    PUBLIC_AVAILABILITY_RATE_LIMIT_DB: database.d1,
    DB: database.d1,
    CONTACT_DB: database.d1,
    ...(contactMailer ? { CONTACT_MAILER: contactMailer } : {}),
  };

  const server = createServer(async (nodeRequest, nodeResponse) => {
    // Capture arrival before buffering uploads. Never use a client-supplied time.
    const receivedAt = Date.now();
    let requestUrl;
    try {
      const metadata = readRequestMetadata(nodeRequest, env, approvedAuthorities);
      if (!metadata) {
        const response = new Response(nodeRequest.method === "HEAD" ? null : "Bad Request", {
          status: 400,
          headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
        });
        await writeNodeResponse(nodeResponse, withBunnyHeaders(response, env));
        return;
      }
      const { url } = metadata;
      requestUrl = url;
      if (url.pathname === CONTACT_COUNTS_PATH) {
        const credentials = nodeRequest.headersDistinct.authorization;
        const response = await handleContactCounts({
          method: nodeRequest.method,
          target: nodeRequest.url,
          authorization: credentials?.length === 1 ? credentials[0] : undefined,
        }, { database, now: options.now, publicKey: options.contactReportPublicKey });
        await writeNodeResponse(nodeResponse, withBunnyHeaders(response, env, url));
        return;
      }
      let request = await toWebRequest(nodeRequest, metadata);

      if (HEALTH_PATHS.has(url.pathname)) {
        let databaseReady = true;
        if (url.pathname === "/readyz") {
          try {
            await database.ready?.();
          } catch {
            databaseReady = false;
          }
        }
        const health = new Response(JSON.stringify({
          ok: databaseReady,
          database: database.persistent ? "bunny" : "ephemeral",
        }), {
          status: databaseReady ? 200 : 503,
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": "application/json; charset=utf-8",
          },
        });
        await writeNodeResponse(nodeResponse, withBunnyHeaders(health, env, url));
        return;
      }

      if (isAgentAvailabilityTrialPath(url.pathname)) {
        const response = await handleAgentAvailabilityTrial({ request, env: workerEnv });
        await writeNodeResponse(nodeResponse, withBunnyHeaders(response, env, url));
        return;
      }

      if (adminAuthPath(url.pathname)) {
        const loginResponse = await adminAuthentication.handle(request, url);
        await writeNodeResponse(
          nodeResponse,
          withBunnyHeaders(loginResponse, env, url),
        );
        return;
      }

      if (adminPath(url.pathname)) {
        const access = await adminAuthentication.authorize(request);
        if (!access.authorized) {
          const isAdminPage = url.pathname === "/admin-termine"
            || url.pathname.startsWith("/admin-termine/");
          const deniedResponse = access.configured && !access.unavailable && isAdminPage
            ? adminRedirect(new URL("/admin-login/?next=/admin-termine/", adminAuthentication.origin).href)
            : adminDenied(access.configured, access.unavailable);
          await writeNodeResponse(
            nodeResponse,
            withBunnyHeaders(deniedResponse, env, url),
          );
          return;
        }

        if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && !adminAuthentication.validWriteOrigin(request)) {
          await writeNodeResponse(nodeResponse, withBunnyHeaders(new Response("Forbidden", {
            status: 403,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          }), env, url));
          return;
        }

        const headers = new Headers(request.headers);
        headers.set(
          "Cf-Access-Authenticated-User-Email",
          String(env.ADMIN_EMAIL || env.CONTACT_TO || "info@artbild-fotografie.de"),
        );
        request = new Request(request, { headers });
      }

      const response = contentRemovalResponse(request,contentRemovals) || await worker.fetch(request, workerEnv, {
        receivedAt,
        waitUntil(promise) {
          Promise.resolve(promise).catch((error) => console.error("Background task failed", error));
        },
        passThroughOnException() {},
      });
      await writeNodeResponse(nodeResponse, withBunnyHeaders(response, env, url));
    } catch (error) {
      if (nodeResponse.headersSent || nodeResponse.destroyed) {
        nodeResponse.destroy();
        return;
      }
      const status = error instanceof RangeError ? 413 : 500;
      if (status === 500) console.error("Unhandled Bunny request error", error);
      const agentPayloadTooLarge = status === 413
        && requestUrl?.pathname === "/api/agent-availability";
      const response = agentPayloadTooLarge
        ? Response.json(
          { error: "payload_too_large", message: "Die Anfrage ist zu groß." },
          { status, headers: { "Cache-Control": "no-store" } },
        )
        : new Response(
          status === 413 ? "Die Anfrage ist zu groß." : "Internal Server Error",
          {
            status,
            headers: {
              "Cache-Control": "no-store",
              "Content-Type": "text/plain; charset=utf-8",
            },
          },
        );
      await writeNodeResponse(
        nodeResponse,
        withBunnyHeaders(response, env, requestUrl),
      ).catch(() => nodeResponse.destroy());
    }
  });

  return {
    database,
    server,
    async listen({ host = env.HOST || "0.0.0.0", port = Number(env.PORT || 8080) } = {}) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      return server.address();
    },
    async close() {
      agentNetworks.close?.();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (typeof database.close === "function") {
        await database.close();
      } else {
        database.client?.close?.();
      }
    },
  };
}

async function main() {
  const runtime = await createBunnyRuntime();
  const address = await runtime.listen();
  const host = typeof address === "object" && address ? address.address : process.env.HOST || "0.0.0.0";
  const port = typeof address === "object" && address ? address.port : process.env.PORT || 8080;
  console.log(`Artbild Bunny runtime listening on ${host}:${port}`);
  if (!runtime.database.persistent) {
    console.warn("BUNNY_DATABASE_URL is not set; availability data is ephemeral.");
  }

  const shutdown = async () => {
    try {
      await runtime.close();
      process.exit(0);
    } catch (error) {
      console.error("Bunny runtime shutdown failed", error);
      process.exit(1);
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const entryFile = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (entryFile === import.meta.url) {
  main().catch((error) => {
    console.error("Bunny runtime failed to start", error);
    process.exit(1);
  });
}
