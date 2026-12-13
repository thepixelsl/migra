import { createPublicKey, verify } from "node:crypto";
import { zonedIsoDate } from "../functions/_contact-date-bounds.js";

export const CONTACT_COUNTS_PATH = "/api/contact-counts";
// This service can verify reports but cannot create signed requests.
const HUB_PUBLIC_KEY = createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAPtSfOSe4X3851Qg773Co/OS+qk8+KX0VtuL2DAmM2iM=
-----END PUBLIC KEY-----`);
const TIME_ZONE = "Europe/Berlin";
const DAY = 86_400_000;
const BERLIN_OFFSET = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, timeZoneName: "longOffset" });
const AUTHORIZATION = /^Bearer ([0-9]{10})\.([A-Za-z0-9_-]{85}[AQgw])$/;

function authenticated(authorization, nowMs, publicKey) {
  // Ed25519 signatures are exactly 64 bytes, or 86 unpadded base64url characters.
  if (typeof authorization !== "string" || authorization.length !== 104) return false;
  const match = AUTHORIZATION.exec(authorization);
  if (!match || Math.abs(Math.floor(nowMs / 1000) - Number(match[1])) > 120) return false;
  const signed = Buffer.from(`GET\n${CONTACT_COUNTS_PATH}\n${match[1]}`);
  return verify(null, signed, publicKey, Buffer.from(match[2], "base64url"));
}

function berlinMidnight(date) {
  // Berlin transitions after 00:00 UTC. At Berlin midnight and at 00:00 UTC
  // on this calendar date the UTC offset is the same, including DST changes.
  const offset = BERLIN_OFFSET.formatToParts(new Date(date)).find(part => part.type === "timeZoneName").value.slice(3);
  return new Date(`${date}T00:00:00${offset}`).toISOString().slice(0, 19).replace("T", " ");
}

function report(body, status = 200, headers = {}) {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "Vary": "Authorization",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
      ...headers,
    },
  });
}

export async function handleContactCounts({ method, target, authorization }, {
  database, publicKey = HUB_PUBLIC_KEY, now = Date.now,
}) {
  if (method !== "GET") return report({ error: "method_not_allowed" }, 405, { Allow: "GET" });
  if (target !== CONTACT_COUNTS_PATH) return report({ error: "invalid_target" }, 400);
  const timestamp = now();
  if (!authenticated(authorization, timestamp, publicKey)) {
    return report({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  }
  const unavailable = () => report({ error: "contact_report_unavailable" }, 503);
  if (!database?.persistent) return unavailable();
  try {
    const today = zonedIsoDate(new Date(timestamp), TIME_ZONE);
    const daysAgo = days => new Date(Date.parse(today) - days * DAY).toISOString().slice(0, 10);
    const from = daysAgo(28);
    const through = daysAgo(1);
    // Both counts refer to the same contact form. The TFP count is a subset.
    // "delivered" records acceptance by the mail server, not inbox delivery.
    const result = await database.client.execute({
      sql: `SELECT COUNT(*) AS delivered, COUNT(CASE WHEN request_type = 'tfp' THEN 1 END) AS tfp
            FROM contact_requests
            WHERE status = 'delivered' AND created_at >= ? AND created_at < ?`,
      args: [berlinMidnight(from), berlinMidnight(today)],
    });
    const { delivered, tfp } = result.rows[0];
    if (!Number.isSafeInteger(delivered) || !Number.isSafeInteger(tfp) || tfp < 0 || tfp > delivered) {
      return unavailable();
    }
    return report({ from, through, timeZone: TIME_ZONE, delivered, tfp });
  } catch {
    return unavailable();
  }
}
