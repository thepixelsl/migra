// The server issues the timestamp. Only the signed value can supply a start
// time and request ID. Opening the form creates neither a cookie nor a DB row.
const encoder = new TextEncoder();
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TOKEN_PATTERN = /^(\d{13})\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([0-9a-f]{64})$/;

function keyFor(secret) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" },
    false, ["sign", "verify"]);
}

function signedData(start, id) {
  return encoder.encode(`artbild:inquiry-start:v1:${start}:${id}`);
}

export async function onRequestPost({ env }) {
  const headers = { "Cache-Control": "no-store" };
  const secret = String(env.CONTACT_HASH_SALT || "").trim();
  if (secret.length < 32) return new Response(null, { status: 503, headers });
  const start = Date.now();
  const id = crypto.randomUUID();
  const signature = await crypto.subtle.sign("HMAC", await keyFor(secret), signedData(start, id));
  const hex = Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
  return Response.json({ token: `${start}.${id}.${hex}` }, { headers });
}

export async function readInquiryStart(token, secret, receivedAt) {
  if (typeof token !== "string" || token.length !== 115) return null;
  const match = TOKEN_PATTERN.exec(token);
  if (!match) return null;
  const [, start, id, hex] = match;
  const signature = Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
  const valid = await crypto.subtle.verify("HMAC", await keyFor(secret), signature, signedData(start, id));
  if (!valid) return null;
  const elapsedMs = receivedAt - Number(start);
  return { id, elapsedMs: elapsedMs >= 0 && elapsedMs <= MAX_AGE_MS ? elapsedMs : null };
}
