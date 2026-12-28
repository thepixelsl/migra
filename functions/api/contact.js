import {
  contactDateBoundsAt,
  validateContactDate,
} from "../_contact-date-bounds.js";
import { reviewContact } from "../_contact-review.js";
import { readInquiryStart } from "./inquiry-start.js";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const CONTACT_SOURCES = new Set(["/kontakt/", "/fuer-agenten/", "/standesamt-hamburg/"]);
const MAX_MESSAGE_LENGTH = 1200;
const MAX_TEXT_LENGTH = 220;
const MAX_TFP_IMAGES = 3;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const ALLOWED_REQUEST_TYPES = new Set([
  "hochzeit",
  "standesamtliche-trauung",
  "portraitshooting",
  "tfp",
]);
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const REQUEST_TYPE_LABELS = {
  hochzeit: "Hochzeit",
  "standesamtliche-trauung": "Standesamtliche Trauung",
  portraitshooting: "Portraitshooting",
  tfp: "TFP",
};
const CONTACT_SUBJECT = "Neue Anfrage über das Kontaktformular";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

function htmlMessage(title, message, status = 200) {
  return new Response(`<!doctype html>
<html lang="de">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} | Artbild-Fotografie</title>
  </head>
  <body>
    <main style="max-width:42rem;margin:10vh auto;padding:2rem;font-family:Georgia,serif;line-height:1.6">
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(message)}</p>
      <p><a href="/kontakt/">Zurück zum Kontaktformular</a></p>
    </main>
  </body>
</html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function wantsJson(request) {
  const accept = request.headers.get("accept") || "";
  const requestedWith = request.headers.get("x-requested-with") || "";
  return accept.includes("application/json") || requestedWith === "fetch";
}

function reply(request, body, status = 200) {
  if (wantsJson(request)) return json(body, status);
  return htmlMessage(body.title || "Kontaktformular", body.message || "Vielen Dank.", status);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function cleanText(value, maxLength = MAX_TEXT_LENGTH) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function cleanHeaderText(value, maxLength = MAX_TEXT_LENGTH) {
  return cleanText(value, maxLength).replace(/[\r\n]+/g, " ");
}

function validEmail(value) {
  return value.length <= 320 && !/[\u0000-\u001f\u007f<>,;:"\\()[\]]/u.test(value)
    && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

function currentYear() {
  return Number(new Intl.DateTimeFormat("de-DE", {
    timeZone: "Europe/Berlin",
    year: "numeric",
  }).format(new Date()));
}

function containsUnsafeCharacters(value) {
  return /[<>{}\[\]`]/.test(String(value || ""));
}

function containsCodePattern(value) {
  const text = String(value || "").toLowerCase();
  return /<\s*\/?\s*[a-z]|javascript:|data:text\/html|on[a-z]+\s*=|%3c|%3e|\{\{|\}\}|\$\{/.test(text);
}

function safeFileName(value) {
  return String(value || "bild")
    .split(/[\\/]/)
    .pop()
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 90);
}

function configuredSmtp(env) {
  const user = cleanHeaderText(env.STRATO_SMTP_USER, 320);
  const pass = String(env.STRATO_SMTP_PASS || "");
  const from = cleanHeaderText(env.CONTACT_FROM || env.STRATO_SMTP_USER, 320);
  const to = cleanHeaderText(env.CONTACT_TO, 320);

  if (!user || !pass || !from || !to) return null;
  if (
    !validEmail(user.toLowerCase())
    || !validEmail(from.toLowerCase())
    || !validEmail(to.toLowerCase())
  ) {
    return null;
  }

  return { user, pass, from, to };
}

function formatRequestType(value) {
  return REQUEST_TYPE_LABELS[value] || value || "Nicht angegeben";
}

function buildMailText(payload, review, requestId) {
  const submittedAt = new Intl.DateTimeFormat("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Berlin",
  }).format(new Date());
  const pagePath = payload.sourcePath || "/kontakt/";

  return [
    CONTACT_SUBJECT,
    ...(review.notes.length ? [
      "",
      "Interne Hinweise zur Prüfung (automatisch, Irrtum möglich)",
      ...review.notes.map((note) => "- " + note),
    ] : []),
    "",
    `Anfrage-ID: ${requestId}`,
    `Zeitpunkt: ${submittedAt}`,
    `Seite: ${pagePath}`,
    "",
    `Art der Anfrage: ${formatRequestType(payload.requestType)}`,
    `Name: ${payload.name}`,
    `E-Mail: ${payload.email}`,
    `Ort/Location: ${payload.location}`,
    `Wunschdatum: ${payload.eventDate || "offen"}`,
    `TFP-Bilder: ${payload.attachments.length ? payload.attachments.map((attachment) => attachment.filename).join(", ") : "keine"}`,
    "",
    "Nachricht:",
    payload.message || "Keine zusätzliche Nachricht.",
  ].join("\n");
}

async function sendSmtpMail(env, payload, review, requestId) {
  const smtp = configuredSmtp(env);
  if (!smtp) {
    throw new Error("smtp_not_configured");
  }

  const message = {
    from: {
      name: "Artbild Kontaktformular",
      email: smtp.from,
    },
    to: {
      name: "Artbild-Fotografie",
      email: smtp.to,
    },
    reply: {
      name: cleanHeaderText(payload.name, 120),
      email: payload.email,
    },
    subject: [...review.labels, CONTACT_SUBJECT].join(" "),
    text: buildMailText(payload, review, requestId),
    attachments: payload.attachments.map((attachment) => ({
      filename: attachment.filename,
      content: attachment.base64,
      mimeType: attachment.contentType,
    })),
  };

  if (typeof env.CONTACT_MAILER !== "function") {
    throw new Error("smtp_transport_not_configured");
  }
  await env.CONTACT_MAILER(message);
}

async function readImageAttachment(file) {
  if (!(file instanceof File) || file.size === 0) return null;
  if (file.size > MAX_IMAGE_BYTES) {
    return {
      error: `Das Bild "${safeFileName(file.name)}" ist zu groß. Bitte maximal 2 MB pro Bild hochladen.`,
    };
  }
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    return {
      error: `Das Bild "${safeFileName(file.name)}" hat kein erlaubtes Format. Bitte JPG, PNG oder WebP verwenden.`,
    };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng =
    bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a;
  const isWebp =
    bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50;

  const signatureMatches =
    (file.type === "image/jpeg" && isJpeg)
    || (file.type === "image/png" && isPng)
    || (file.type === "image/webp" && isWebp);

  if (!signatureMatches) {
    return {
      error: `Das Bild "${safeFileName(file.name)}" konnte nicht als echte Bilddatei erkannt werden.`,
    };
  }

  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return {
    attachment: {
      filename: safeFileName(file.name),
      contentType: file.type,
      size: file.size,
      base64: btoa(binary),
    },
  };
}

async function collectImageAttachments(form) {
  const files = form
    .getAll("tfp_images")
    .filter((file) => file instanceof File && file.size > 0);

  if (files.length > MAX_TFP_IMAGES) {
    return {
      error: `Bitte maximal ${MAX_TFP_IMAGES} Bilder hochladen.`,
    };
  }

  const attachments = [];
  for (const file of files) {
    const result = await readImageAttachment(file);
    if (result?.error) return result;
    if (result?.attachment) attachments.push(result.attachment);
  }

  return { attachments };
}

async function sha256(value) {
  const input = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function parsePayload(request) {
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > MAX_BODY_BYTES) {
    return {
      error: "Die Anfrage ist zu groß. Bitte maximal drei Bilder mit je 2 MB hochladen.",
      status: 413,
    };
  }

  const form = await request.formData();
  // The honeypot is a hard stop, including when a repeated field is populated.
  // Never acknowledge delivery, process images or reserve a database slot here.
  if (form.getAll("website").some((value) => value !== "")) {
    return {
      error: "Der Spamschutz hat die Anfrage gestoppt. Es wurde nichts gesendet. Bitte schreibt mir bei Problemen direkt an info@artbild-fotografie.de.",
      status: 422,
    };
  }
  // Check original values before normalizing whitespace or limiting their size.
  const textFields = ["name", "email", "request_type", "event_date", "location", "security_year", "message", "privacy"];
  if (textFields.some((key) => form.getAll(key).length > 1 || (form.has(key) && typeof form.get(key) !== "string"))) {
    return { error: "Bitte prüft die Angaben im Formular.", status: 422 };
  }
  const name = form.get("name") || "";
  const email = form.get("email") || "";
  const location = form.get("location") || "";
  const message = (form.get("message") || "").replace(/\r\n?/g, "\n");
  if ([name, email, location].some((value) => /[\u0000-\u001f\u007f\u2028\u2029]/u.test(value))) {
    return { error: "Bitte prüft Name, E-Mail-Adresse und Ort auf Zeilenumbrüche oder Steuerzeichen.", status: 422 };
  }
  if (name.length > 120 || location.length > 160 || email.length > 320) {
    return { error: "Bitte kürzt den Namen, die E-Mail-Adresse oder den Ort.", status: 422 };
  }
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(message)) {
    return { error: "Bitte entfernt Steuerzeichen aus der Nachricht.", status: 422 };
  }
  const source = form.get("source_path");
  const attachmentResult = await collectImageAttachments(form);
  if (attachmentResult.error) {
    return {
      error: attachmentResult.error,
      status: 422,
    };
  }

  return {
    payload: {
      name: cleanText(name),
      email: email.trim().toLowerCase(),
      requestType: (form.get("request_type") || "").trim(),
      eventDate: (form.get("event_date") || "").trim(),
      location: cleanText(location),
      message: message.trim(),
      securityYear: (form.get("security_year") || "").trim(),
      privacy: form.get("privacy") === "yes",
      formToken: form.getAll("form_token").length === 1 ? form.get("form_token") : null,
      sourcePath: CONTACT_SOURCES.has(source) ? source : "/kontakt/",
      attachments: attachmentResult.attachments || [],
    },
  };
}

function validate(payload) {
  if (!payload.name || payload.name.length < 2) return { error: "Bitte nennt euren Namen." };
  if (!validEmail(payload.email)) return { error: "Bitte tragt eine gültige E-Mail-Adresse ein." };
  if (!ALLOWED_REQUEST_TYPES.has(payload.requestType)) return { error: "Bitte wählt aus, worum es geht." };
  if (!payload.location || payload.location.length < 2) return { error: "Bitte nennt den Ort oder die Stadt." };
  if (payload.requestType !== "tfp" && !payload.eventDate) {
    return { error: "Bitte tragt euer Wunschdatum ein, damit ich die Verfügbarkeit prüfen kann." };
  }
  if (payload.eventDate) {
    const dateBounds = contactDateBoundsAt(new Date(), "Europe/Berlin");
    const dateValidation = validateContactDate(payload.eventDate, dateBounds);
    if (dateValidation === "invalid") {
      return { error: "Bitte verwendet ein gültiges Datum im Format JJJJ-MM-TT." };
    }
    if (dateValidation === "past") {
      return { error: "Das Wunschdatum darf nicht in der Vergangenheit liegen." };
    }
    if (dateValidation === "too_far") {
      return { error: `Das Wunschdatum darf höchstens bis zum ${dateBounds.maxDate} liegen.` };
    }
  }
  if (payload.message.length > MAX_MESSAGE_LENGTH) {
    return { error: "Die Nachricht ist zu lang. Bitte kürzt sie etwas." };
  }
  if (String(currentYear()) !== payload.securityYear) {
    return { error: `Bitte beantwortet die Sicherheitsfrage mit dem aktuellen Jahr ${currentYear()}.` };
  }
  if (!payload.privacy) return { error: "Bitte bestätigt den Datenschutz-Hinweis." };
  const textValues = [payload.name, payload.location, payload.message];
  if (textValues.some((value) => containsUnsafeCharacters(value) || containsCodePattern(value))) {
    return { error: "Bitte entfernt Sonderzeichen oder Code-Fragmente aus der Anfrage." };
  }
  if (payload.requestType !== "tfp" && payload.attachments.length > 0) {
    return { error: "Bilder können nur bei TFP-Anfragen hochgeladen werden." };
  }
  return {};
}

async function pruneStoredContactData(db) {
  await db
    .prepare(`
      UPDATE contact_requests
      SET ip_hash = NULL,
          user_agent = NULL,
          security_year = NULL
      WHERE created_at < datetime('now', '-15 minutes')
        AND (ip_hash IS NOT NULL OR user_agent IS NOT NULL OR security_year IS NOT NULL)
    `)
    .run();
  await db
    .prepare(`
      DELETE FROM contact_requests
      WHERE created_at < datetime('now', '-30 days')
    `)
    .run();
}

async function updateStoredRequestStatus(db, requestId, status) {
  if (!db || !requestId) return;
  await db
    .prepare(`
      UPDATE contact_requests
      SET status = ?
      WHERE id = ?
    `)
    .bind(status, requestId)
    .run();
}

async function reserveContactRequest(db, payload, ipHash, id) {
  // The quota and the row that consumes it are evaluated in one write.
  const result = await db
    .prepare(`
      INSERT INTO contact_requests (
        id,
        name,
        email,
        phone,
        request_type,
        event_date,
        location,
        coverage,
        guest_count,
        referral,
        message,
        security_year,
        attachment_count,
        attachment_names,
        source_path,
        user_agent,
        ip_hash
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (
        SELECT COUNT(*)
        FROM contact_requests
        WHERE created_at >= datetime('now', '-15 minutes')
          AND (ip_hash = ? OR email = ?)
      ) < 3
      ON CONFLICT(id) DO NOTHING
    `)
    .bind(
      id,
      payload.name,
      payload.email,
      "",
      payload.requestType,
      payload.eventDate,
      payload.location,
      "",
      "",
      "",
      payload.message,
      null,
      String(payload.attachments.length),
      payload.attachments.map((attachment) => attachment.filename).join(", "),
      payload.sourcePath,
      null,
      ipHash,
      ipHash,
      payload.email,
    )
    .run();
  const inserted = result?.meta?.changes ?? result?.rowsAffected;
  if (inserted === 0) {
    const existing = await db.prepare("SELECT id FROM contact_requests WHERE id = ?").bind(id).first();
    return existing ? "duplicate" : "limit";
  }
  if (inserted === 1) return "reserved";
  throw new Error("contact_reservation_result_unknown");
}

export function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      ...JSON_HEADERS,
      Allow: "POST, OPTIONS",
    },
  });
}

export function onRequestGet({ request }) {
  return reply(request, {
    title: "Kontaktformular",
    message: "Bitte nutzt das Formular auf der Kontaktseite.",
  }, 405);
}

export async function onRequestPost({ request, env, receivedAt = Date.now() }) {
  let parsed;
  try {
    parsed = await parsePayload(request);
  } catch {
    return reply(request, {
      ok: false,
      title: "Kontaktformular",
      message: "Die Anfrage konnte nicht gelesen werden.",
    }, 400);
  }

  if (parsed.error) {
    return reply(request, {
      ok: false,
      title: "Kontaktformular",
      message: parsed.error,
    }, parsed.status || 400);
  }

  const { payload } = parsed;
  const validation = validate(payload);
  if (validation.error) {
    return reply(request, {
      ok: false,
      title: "Bitte prüfen",
      message: validation.error,
    }, 422);
  }

  const db = env.DB || env.CONTACT_DB;
  const hashSalt = String(env.CONTACT_HASH_SALT || "").trim();
  if (hashSalt.length < 32) {
    return reply(request, {
      ok: false,
      title: "Kontaktformular noch nicht aktiv",
      message: "Das Kontaktformular ist technisch noch nicht vollständig konfiguriert. Bitte schreibt direkt an info@artbild-fotografie.de.",
    }, 503);
  }
  const ip = request.headers.get("x-real-ip") || request.headers.get("x-forwarded-for") || "unknown";
  const ipHash = await sha256(`${hashSalt}:${ip}`);
  const smtp = configuredSmtp(env);

  if (!smtp || typeof env.CONTACT_MAILER !== "function") {
    return reply(request, {
      ok: false,
      title: "Kontaktformular noch nicht aktiv",
      message: "Das Kontaktformular ist technisch vorbereitet, aber noch nicht mit dem Mailversand verbunden. Bitte schreibt direkt an info@artbild-fotografie.de.",
    }, 503);
  }

  let requestId = "";
  try {
    if (!db) throw new Error("missing_contact_database");
    await pruneStoredContactData(db);
    const timing = await readInquiryStart(payload.formToken, hashSalt, receivedAt);
    // The existing primary key also prevents a second delivery of the same form.
    const id = timing?.id ?? crypto.randomUUID();
    const reservation = await reserveContactRequest(db, payload, ipHash, id);
    if (reservation === "duplicate") {
      return reply(request, {
        ok: false,
        title: "Anfrage bereits erfasst",
        message: "Diese Anfrage wurde bereits erfasst und nicht erneut gesendet.",
      }, 409);
    }
    if (reservation === "limit") {
      return reply(request, {
        ok: false,
        title: "Zu viele Anfragen",
        message: "Die Anfrage wurde nicht gesendet. Bitte versucht es in 15 Minuten erneut oder schreibt an info@artbild-fotografie.de.",
      }, 429);
    }
    requestId = id;
    const review = await reviewContact(payload, request, timing?.elapsedMs);
    await sendSmtpMail(env, payload, review, requestId);
    try {
      await updateStoredRequestStatus(db, requestId, "delivered");
    } catch (error) {
      console.error("Contact delivery status update failed", error);
    }

    return reply(request, {
      ok: true,
      title: "Danke für eure Anfrage",
      message: review.bot
        ? "Vielen Dank, die Anfrage ist angekommen. Für die weitere Abstimmung bevorzuge ich den persönlichen Kontakt mit der interessierten Person."
        : "Vielen Dank. Eure Anfrage ist angekommen. Ich melde mich persönlich bei euch.",
      requestId,
    });
  } catch {
    try {
      await updateStoredRequestStatus(db, requestId, "delivery_failed");
    } catch {
      // The delivery error remains the primary failure reported to the visitor.
    }
    return reply(request, {
      ok: false,
      title: "Kontaktformular nicht erreichbar",
      message: "Die Anfrage konnte gerade nicht versendet werden. Bitte schreibt direkt an info@artbild-fotografie.de.",
    }, 503);
  }
}
