import { reportedAgentIdentity } from "./_agent-identity.js";

// A draft from /fuer-agenten/ can be submitted by the couple themselves.
// Signals route valid mail for manual review. They never decide admission.
const MIN_SUBMIT_TIME_MS = 3500;
const SELF_DECLARED = /(?:^|[.!?\n]\s*)(?:ki-anfrage\b|(?:ich bin|ich schreibe als) (?:ein(?:e)? )?(?:ki[- ](?:assistenz|assistent(?:in)?|agent(?:in)?)|chatbot)\b|i am an ai (?:assistant|agent)\b)/iu;

function reviewReasons(message) {
  const reasons = [];
  if ((message.match(/https?:\/\/(?:www\.)?|\bwww\./gi) || []).length > 1) {
    reasons.push("Mehrere Webadressen in der Nachricht.");
  }
  if (/überzahl|zuviel bezahlt|zu viel (?:bezahlt|überwiesen)|differenzbetrag|overpay|excess payment/iu.test(message)
      && /weiterleit|weiterüberweis|rücküberweis|zurücküberweis|dritte|forward|refund|send back/iu.test(message)) {
    reasons.push("Überzahlung mit möglicher Weiterleitung von Geld.");
  }
  if (/bankdaten|kontodaten|bank details|kontoangaben/iu.test(message)
      && /bestätigungscode|zugangsdaten|passwort|\b(?:tan|pin)\b|verification code|password/iu.test(message)) {
    reasons.push("Bankdaten und vertrauliche Zugangsdaten.");
  }
  if (/gutscheinkart|gift card/iu.test(message) && /vorleistung|bezahlen|zahlung|payment|purchase/iu.test(message)) {
    reasons.push("Aufforderung zur Zahlung mit Gutscheinkarten möglich.");
  }
  if (/https?:\/\/|\bwww\./iu.test(message) && /anmeld|einloggen|sign in|log ?in/iu.test(message)
      && /dokument|document|freigabe|datei|shared file/iu.test(message)) {
    reasons.push("Webadresse mit möglicher Aufforderung zur Anmeldung.");
  }
  if (/suchmaschinenoptimierung|\bseo\b|backlinks?|linkkauf/iu.test(message) && /werbung|angebot|anbieten|offer|service/iu.test(message)) {
    reasons.push("Mögliches Werbeangebot.");
  }
  return reasons;
}

export async function reviewContact(payload, request, elapsedMs) {
  // Only use the declared client category, without a network or IP lookup.
  const agent = await reportedAgentIdentity(request);
  const declared = SELF_DECLARED.test(payload.message);
  const bot = declared || agent.audience === "reported_bot";
  const signals = [];
  if (declared) signals.push("Die Nachricht bezeichnet sich als KI-Anfrage.");
  if (agent.botName) signals.push(`Gemeldete Bot-Kennung: ${agent.clientLabel} (ungeprüft).`);
  else if (agent.identitySource === "automation") signals.push("Technischer Hinweis auf eine automatisierte Übermittlung.");
  const fast = Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < MIN_SUBMIT_TIME_MS;
  if (fast) signals.push("In weniger als 3,5 Sekunden abgesendet, eventuell durch Vorbelegung.");
  if (!Number.isFinite(elapsedMs)) signals.push("Die Ausfülldauer konnte nicht ermittelt werden.");
  const reasons = reviewReasons(payload.message);
  const labels = [];
  if (fast) labels.push("[Bot-Verdacht]");
  if (bot) labels.push("[Bot-Hinweis]");
  if (reasons.length) labels.push("[Bitte prüfen]");
  return { bot, labels, notes: [...signals, ...reasons] };
}
