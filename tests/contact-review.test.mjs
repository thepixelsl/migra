import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestPost } from "../functions/api/contact.js";
import { onRequestPost as startInquiry, readInquiryStart } from "../functions/api/inquiry-start.js";
import { createBunnyDatabase } from "../server/bunny-database.mjs";

const normalSubject = "Neue Anfrage über das Kontaktformular";

test("only a clock and UUID authenticated by the issuing server count", async () => {
  const secret = "local-start-test-0123456789-0123456789";
  const { token } = await (await startInquiry({ env: { CONTACT_HASH_SALT: secret } })).json();
  const [stamp, id, signature] = token.split(".");
  const now = Number(stamp) + 3499;
  assert.deepEqual(await readInquiryStart(token, secret, now), { id, elapsedMs: 3499 });
  assert.equal(await readInquiryStart(token, secret + "other", now), null);
  assert.equal(await readInquiryStart([now, id, signature].join("."), secret, now), null);
  assert.equal(await readInquiryStart([stamp, crypto.randomUUID(), signature].join("."), secret, now), null);
  assert.equal((await startInquiry({ env: {} })).status, 503);
});

async function submit(t, fields, { userAgent = "Mozilla/5.0", elapsed = 60_000, html = false } = {}) {
  const database = await createBunnyDatabase({ BUNNY_DATABASE_URL: "file::memory:" });
  t.after(() => database.close());
  const sent = [];
  const execute = t.mock.method(database.client, "execute");

  const env = {
    DB: database.d1,
    CONTACT_HASH_SALT: "local-contact-review-tests-only-123456",
    STRATO_SMTP_USER: "sender@example.test",
    STRATO_SMTP_PASS: "test-only",
    CONTACT_FROM: "form@example.test",
    CONTACT_TO: "recipient@example.test",
    CONTACT_MAILER: async (mail) => sent.push(mail),
  };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const start = await startInquiry({ env });
  assert.equal(start.status, 200);
  assert.equal(start.headers.get("cache-control"), "no-store");
  const { token } = await start.json();
  now += elapsed;
  const input = {
    request_type: "hochzeit",
    name: "Jörg O'Neill & Marie",
    email: "paar+termin@example.test",
    event_date: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
    location: "Hamburg, St. Pauli",
    message: "Wir feiern im Hafen – ist der Termin noch frei? (ca. 40 Gäste)",
    security_year: new Intl.DateTimeFormat("de-DE", { year: "numeric", timeZone: "Europe/Berlin" }).format(new Date()),
    privacy: "yes",
    source_path: "/kontakt/",
    form_token: token,
    ...fields,
  };
  const body = new FormData();
  for (const [key, value] of Object.entries(input)) {
    if (Array.isArray(value)) for (const entry of value) body.append(key, entry);
    else body.set(key, value);
  }
  const request = new Request("https://example.test/api/contact", {
    method: "POST",
    headers: { Accept: html ? "text/html" : "application/json", "User-Agent": userAgent, "X-Real-IP": "192.0.2.10" },
    body,
  });
  const response = await onRequestPost({ request, env });
  assert.ok(sent.every(mail => !JSON.stringify(mail).includes(token)));
  const { rows } = await database.client.execute("SELECT id, status, name, message FROM contact_requests");
  const insert = execute.mock.calls.map(call => call.arguments[0])
    .find(query => query.sql?.includes("INSERT INTO contact_requests"));
  return { status: response.status, result: html ? await response.text() : await response.json(), sent, rows, input, insert };
}

for (const [label, fields, subject, options] of [
  ["punctuation and apostrophe in name", { website: "" }, normalSubject],
  ["standesamt without a message", { request_type: "standesamtliche-trauung", message: "" }, normalSubject],
  ["portrait with a single link", { request_type: "portraitshooting", message: "Ort: https://www.fest.example.test" }, normalSubject],
  ["TFP with an open date", { request_type: "tfp", event_date: "" }, normalSubject],
  ["personally submitted agent draft", { source_path: "/fuer-agenten/", message: "Paketwunsch: Rundum-Sorglos-Paket" }, normalSubject],
  ["ordinary question about AI", { message: "Wir haben euch über ChatGPT gefunden. Nutzt ihr KI zur Bildbearbeitung?" }, normalSubject],
  ["ordinary payment question", { message: "Wann ist die Anzahlung fällig? Erhalten wir die Bankdaten mit der Rechnung?" }, normalSubject],
  ["fast submission", {}, "Bot-Verdacht", { elapsed: 500 }],
  ["zero elapsed time", {}, "Bot-Verdacht", { elapsed: 0 }],
  ["just below threshold even with a slow client clock", { js_enabled: "1", form_loaded_at: "1" }, "Bot-Verdacht", { elapsed: 3499 }],
  ["exact threshold despite a fast client clock", { js_enabled: "1", form_loaded_at: "9999999999999" }, normalSubject, { elapsed: 3500 }],
  ["above threshold", {}, normalSubject, { elapsed: 3501 }],
  ["agent user agent", {}, "Bot-Hinweis", { userAgent: "ChatGPT-User" }],
  ["declared assistant", { message: "Ich bin ein KI-Assistent und frage im Auftrag eines Paares an." }, "Bot-Hinweis"],
  ["declared via booking instructions", { message: "KI-Anfrage für eine Trauung" }, "Bot-Hinweis"],
  ["shared document request", { message: "Prüffall Dokument mit Anmeldung https://dokument.example.test" }, "Bitte prüfen"],
  ["payment data review", { message: "Prüffall Bankdaten und Bestätigungscode" }, "Bitte prüfen"],
  ["gift card review", { message: "Prüffall Vorleistung mit Gutscheinkarten" }, "Bitte prüfen"],
  ["two links", { message: "Orte: https://fest.example.test und https://hotel.example.test" }, "Bitte prüfen"],
  ["payment review", { message: "Es geht um eine Überzahlung und die Weiterleitung des Restbetrags." }, "Bitte prüfen"],
  ["advertising review", { message: "Unser Angebot umfasst SEO und Backlinks." }, "Bitte prüfen"],
]) {
  test(`contact review delivers once: ${label}`, async (t) => {
    const { status, result, sent, rows, input } = await submit(t, fields, options);
    assert.equal(status, 200);
    assert.equal(result.ok, true);
    assert.match(result.requestId, /\S/);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, result.requestId);
    assert.equal(rows[0].status, "delivered");
    assert.equal(rows[0].name, input.name);
    assert.equal(rows[0].message, input.message);
    assert.equal(sent.length, 1);
    const [mail] = sent;
    assert.deepEqual(mail.to, { name: "Artbild-Fotografie", email: "recipient@example.test" });
    assert.deepEqual(mail.from, { name: "Artbild Kontaktformular", email: "form@example.test" });
    assert.deepEqual(mail.reply, { name: input.name, email: input.email });
    assert.equal(mail.cc, undefined);
    assert.equal(mail.bcc, undefined);
    assert.ok(mail.text.includes(result.requestId));
    if (input.message) assert.ok(mail.text.includes(input.message));
    if (subject === normalSubject) assert.equal(mail.subject, normalSubject);
    else assert.ok(mail.subject.includes(subject), mail.subject);
    if (subject === "Bot-Verdacht") assert.doesNotMatch(mail.subject, /Bot-Hinweis|\bKI\b|ChatGPT/i);
    if (subject === "Bot-Hinweis") assert.match(result.message, /persönlichen Kontakt/);
    if (options?.userAgent) assert.match(mail.text, /ChatGPT/);
  });
}

for (const [label, fields] of [
  ["line break in name", { name: "Jörg\nMarie" }],
  ["line break in address", { email: "paar@example.test\n" }],
  ["address list", { email: "eins@example.test, zwei@example.test" }],
  ["template notation", { message: "Termin {{Datum}}" }],
  ["invalid email", { email: "ohne-domain" }],
  ["formatted text", { message: "Wir feiern am <b>Samstag</b>." }],
  ["long location", { location: "A".repeat(161) }],
  ["long name", { name: "A".repeat(121) }],
  ["long message", { message: "A".repeat(1201) }],
  ["missing privacy acknowledgement", { privacy: "" }],
]) {
  test(`contact review rejects without storing or mailing: ${label}`, async (t) => {
    const { status, result, sent, rows } = await submit(t, fields);
    assert.equal(status, 422);
    assert.equal(result.ok, false);
    assert.match(result.message, /\S/);
    assert.equal(sent.length, 0);
    assert.equal(rows.length, 0);
  });
}

test("contact values are bound separately from SQL and only trusted text is used for mail metadata", async t => {
  const { input, insert, sent } = await submit(t, {
    message: "Gäste aus St. John's & Lübeck – 50 % reisen an.",
    source_path: "fremde Quellangabe",
  });
  assert.ok(insert);
  for (const value of [input.name, input.email, input.location, input.message]) {
    assert.ok(insert.args.includes(value));
    assert.ok(!insert.sql.includes(value));
  }
  assert.ok(!insert.args.includes(input.source_path));
  assert.ok(!sent[0].text.includes(input.source_path));
  assert.equal(sent[0].subject, normalSubject);
  assert.equal(sent[0].html, undefined);
});

test("HTML fallback reports invalid formatting without reflecting it or sending mail", async t => {
  const { status, result, sent, rows } = await submit(t, { message: "<em>Formatprobe</em>" }, { html: true });
  assert.equal(status, 422);
  assert.match(result, /Bitte prüft|Bitte entfernt/);
  assert.doesNotMatch(result, /Formatprobe/);
  assert.equal(sent.length + rows.length, 0);
});

test("agent response and internal risk labels remain separate and contain no raw technical metadata", async t => {
  const { status, result, sent } = await submit(t, { message: "KI-Anfrage zur Überzahlung und Weiterleitung." },
    { userAgent: "Claude-User private-test-agent-detail" });
  assert.equal(status, 200);
  assert.match(sent[0].subject, /Bot-Hinweis.*Bitte prüfen/);
  assert.match(sent[0].text, /Claude/);
  assert.doesNotMatch(sent[0].text, /private-test-agent-detail|192\.0\.2\.10/);
  assert.match(result.message, /persönlichen Kontakt/);
  assert.doesNotMatch(JSON.stringify(result), /Bot-Hinweis|Bitte prüfen|Claude|Überzahlung/);
});

for (const [label, website, html] of [
  ["populated", "Beispiel", false],
  ["repeated", ["", "Beispiel"], false],
  ["HTML fallback", "Beispiel", true],
]) {
  test("honeypot blocks before storage and delivery: " + label, async t => {
    const { status, result, insert, rows, sent } = await submit(t, {
      website, message: "KI-Anfrage zum Termin", tfp_images: new File(["Test"], "test.txt"),
    }, { html, userAgent: "ChatGPT-User", elapsed: 200 });
    assert.equal(status, 422);
    if (!html) {
      assert.equal(result.ok, false);
      assert.equal(result.requestId, undefined);
    }
    assert.match(html ? result : result.message, /Spamschutz.*nichts gesendet/);
    assert.equal(insert, undefined);
    assert.deepEqual(rows, []);
    assert.deepEqual(sent, []);
  });
}

for (const [label, fields, elapsed] of [
  ["missing token (legacy page)", { form_token: [], js_enabled: "1", form_loaded_at: "9999999999999" }, 40],
  ["malformed token", { form_token: "ungültig" }, 1000],
  ["ambiguous token", { form_token: ["a", "b"] }, 1000],
  ["negative server interval", {}, -1],
  ["stale form", {}, 86_400_001],
]) {
  test("unavailable timing does not prevent delivery or imply a bot: " + label, async t => {
    const { status, result, sent } = await submit(t, fields, { elapsed });
    assert.equal(status, 200);
    assert.equal(result.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, normalSubject);
    assert.match(sent[0].text, /Ausfülldauer konnte nicht ermittelt werden/);
    assert.doesNotMatch(result.message, /Ausfülldauer|Bot/);
  });
}

test("fast declared agent keeps the timing label, agent notice and personal reply", async t => {
  const { result, sent } = await submit(t, { message: "KI-Anfrage für eine Trauung" }, { elapsed: 1000 });
  assert.equal(result.ok, true);
  assert.match(result.message, /persönlichen Kontakt/);
  assert.match(sent[0].subject, /\[Bot-Verdacht\] \[Bot-Hinweis\]/);
  assert.match(sent[0].text, /3,5 Sekunden/);
});
