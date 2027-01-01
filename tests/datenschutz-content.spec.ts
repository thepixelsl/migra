import { expect, test } from "@playwright/test";
import { productionTrackingDefaults } from "../src/config/trackingDefaults.mjs";
import { trackingRelease } from "../src/config/trackingRelease.mjs";

const baseUrl = process.env.ASTRO_URL ?? "http://127.0.0.1:4321";

const removedLegacyTerms = [
  "WordPress",
  "Borlabs",
  "Google Site Kit",
  "Cloudflare",
  "Cloudflare Germany GmbH",
  "Bereitstellung über Cloudflare",
  "Cloudflare Worker konfiguriert",
  "Pinterest-Plugin",
  "Browser-Plugin",
  "Facebook-Plugins",
  "MailChimp",
  "Privacy Shield Framework",
];

const removedInfrastructureTerms = [
  "Astro-Website",
  "Node.js-Container",
  "Magic Containers",
  "Bunny-CDN-Endpunkt",
  "Bunny Database",
  "globales CDN",
  "HTTPS-Relay",
  "SHA-256-Hash",
  "geheimen Salt",
  "sessionStorage",
  "öffentlich erreichbaren Endpunkt",
  "Data Layer",
  "Containerkonfiguration",
  "Pixel-ID",
  "lokale Ereigniscode",
  "Dienstkennung",
  "produktiv hinterlegt",
  "muss vor der produktiven Aktivierung",
  "über den Tag Manager verwalteter Marketingdienst",
];

const requiredOptionalServiceTerms = [
  "Cookies und Einwilligungen",
  "artbild_consent",
  "Google Tag Manager",
  "Google Analytics",
  "Meta Pixel",
  "Microsoft Clarity",
  "Drittlandübermittlungen bei Statistik- und Marketingdiensten",
];

test("privacy page names providers, locations and processed data without infrastructure details", async ({
  page,
}) => {
  await page.goto(`${baseUrl}/datenschutz/`, { waitUntil: "domcontentloaded" });

  const main = page.locator("main");
  const mainText = await main.innerText();

  expect(mainText).toContain("Stand: 1. Januar 2027");
  expect(mainText).toContain("eine Buchungsanfrage über die Agentenseite vorbereiten");
  expect(mainText).toContain("spätestens nach 30 Minuten verworfen");
  expect(mainText).toContain("Eine Übermittlung an uns erfolgt erst");
  expect(mainText).toContain("Webhosting bei bunny.net");
  expect(mainText).toContain("BunnyWay d.o.o.");
  expect(mainText).toContain("Dunajska cesta 165");
  expect(mainText).toContain("Standort des Webservers ist Frankfurt am Main");
  expect(mainText).toContain("Website-Datenbank");
  expect(mainText).toContain("ausschließlich in Frankfurt am Main gespeichert");
  expect(mainText).toContain("IP-Adresse");
  expect(mainText).toContain("Datum und Uhrzeit des Aufrufs");
  expect(mainText).toContain("Angaben zu Browser, Betriebssystem und verwendetem Gerät");

  expect(mainText).toContain("aus der IP-Adresse gebildete pseudonymisierte Kennung");
  expect(mainText).toContain("nicht zusammen mit dem Formulardatensatz gespeichert");
  expect(mainText).toContain("Das Wunschdatum ist außer bei TFP-Anfragen ebenfalls erforderlich");
  expect(mainText).toContain("Es besteht keine gesetzliche Pflicht, diese Daten bereitzustellen");
  expect(mainText).toContain("pseudonymisierte IP-Kennung");
  expect(mainText).toContain("spätestens nach 30 Minuten entfernt");
  expect(mainText).toContain("Speicherdauer von 30 Tagen überschritten");
  expect(mainText).toContain("an unser E-Mail-Postfach bei STRATO übermittelt");
  expect(mainText).toContain("STRATO GmbH");
  expect(mainText).toContain("Für die Verarbeitung und Speicherung von E-Mails nutzen wir STRATO");
  expect(mainText).toContain("Kontakt über WhatsApp");
  expect(mainText).toContain("WhatsApp Ireland Limited");
  expect(mainText).toContain("vorgegebene Nachrichtentext an WhatsApp übermittelt");
  expect(mainText).toContain("höchstens drei unterschiedliche Kalendertage innerhalb von 24 Stunden");
  expect(mainText).toContain("Wiederholte Prüfungen desselben Datums erhöhen die Anzahl unterschiedlicher Tage nicht");
  expect(mainText).toContain("Begrenzte Terminabfrage für Buchungsagenten");
  expect(mainText).toContain("ein bis drei konkrete Wunschdaten");
  expect(mainText).toContain("höchstens zwei zur Kalenderabfrage angenommene Anfragen innerhalb von 24 Stunden");
  expect(mainText).toContain("Ein gemeinsames kurzfristiges Abfragelimit schützt die Terminprüfung zusätzlich");
  expect(mainText).toContain("protokollieren wir pro Stunde eine begrenzte Anzahl an Terminprüfungen");
  expect(mainText).toContain("pseudonyme Kurzzeitkennung");
  expect(mainText).toContain("abgeleitete Bot- oder Dienst-Kategorie");
  expect(mainText).toContain("konkret angefragten Wunschdaten");
  expect(mainText).toContain("jeweilige Verfügbarkeitsergebnis");
  expect(mainText).toContain("höchstens 30 Tage");
  expect(mainText).toContain("vollständige IP-Adresse, der vollständige User-Agent");
  expect(mainText).toContain("optional übermittelter API-Schlüssel werden nicht gespeichert");
  expect(mainText).toContain("keine sichere Identifizierung");
  expect(mainText).toContain("keine zusätzlichen Tracking-Cookies");
  expect(mainText).toContain("grobe Geräteklasse");
  expect(mainText).toContain("ohne zusätzliche Kennungen oder Besucherprofile");
  expect(mainText).toContain("Art. 6 Abs. 1 lit. f DSGVO");
  expect(mainText).toContain("im nächsten regelmäßigen Bereinigungslauf gelöscht");

  const config = JSON.parse(await page.locator("#artbild-tracking-config").textContent() || "{}");
  expect(config.providerRelease).toEqual(trackingRelease);
  expect(mainText).toContain("Cookie enthält die gewählten Services");
  expect(mainText).toContain("180 Tagen");
  expect(mainText).toContain("keine neuen Messdaten erhoben oder gesendet");
  expect(mainText).toContain("nicht automatisch gelöscht");
  expect(mainText).toContain("Google Ads und Conversion-Tracking");
  expect(mainText).toContain("OpenAI Ads");
  expect(mainText).toContain("EU-Standardvertragsklauseln");

  expect(mainText).toContain("PicDrop GmbH");
  expect(mainText).toContain("Am Kupfergraben 4/4a");
  expect(mainText).toContain("technische Protokolldaten eine Löschung nach 90 Tagen");

  for (const term of removedInfrastructureTerms) {
    expect(mainText).not.toContain(term);
  }
  for (const term of requiredOptionalServiceTerms) {
    expect(mainText).toContain(term);
  }

  await expect(main.locator('a[href="https://bunny.net/privacy/"]')).toHaveCount(1);
  await expect(main.locator('a[href="https://bunny.net/gdpr/sub-processors/"]')).toHaveCount(0);
  await expect(main.locator('a[href="https://www.strato.de/datenschutz/"]')).toHaveCount(1);
  await expect(main.locator('a[href="https://policies.google.com/privacy/frameworks?hl=de"]')).toHaveCount(2);
  await expect(main.locator('a[href="https://www.facebook.com/privacy/policies/data_privacy_framework/"]')).toHaveCount(1);
  await expect(main.locator('a[href="https://www.facebook.com/legal/terms/Privacy/GDTA"]')).toHaveCount(1);
  await expect(main.locator('a[href="https://www.dataprivacyframework.gov/list"]')).toHaveCount(1);
  await expect(main.locator('a[href^="https://www.e-recht24.de/"]')).toHaveCount(0);
  await expect(main.locator('a[href="https://www.e-recht24.de/dsg/13252-bunny-net-cdn.html"]')).toHaveCount(0);
  await expect(main.locator('a[href*="/wp-content/"]')).toHaveCount(0);
});

test("both privacy URLs render no obsolete CMS or plugin declaration", async ({
  page,
}) => {
  for (const pathname of ["/datenschutz/", "/datenschutzerklaerung/"]) {
    await page.goto(`${baseUrl}${pathname}`, { waitUntil: "domcontentloaded" });
    const mainText = await page.locator("main").innerText();

    expect(mainText).toContain("Webhosting bei bunny.net");
    expect(mainText).toContain("außerhalb des Europäischen Wirtschaftsraums");
    expect(mainText).toContain("Bunny Shield speichert Sicherheitsereignisse für drei Tage");
    expect(mainText).toContain("Die gesonderte Aufzeichnung des Anfrageinhalts ist deaktiviert");
    expect(mainText).toContain("Die Prüfung gilt für eine Stunde");
    for (const cookie of ["bunny_shield", "bunny_shield_chk"]) {
      await expect(page.locator("main").getByText(cookie, { exact: true })).toHaveCount(1);
    }
    for (const topic of ["metrics", "cookies"]) {
      await expect(page.locator(`main a[href="https://bunny.net/docs/shield/${topic}"]`)).toHaveCount(1);
    }
    for (const term of removedLegacyTerms) {
      expect(mainText).not.toContain(term);
    }
    for (const term of removedInfrastructureTerms) {
      expect(mainText).not.toContain(term);
    }
    for (const term of requiredOptionalServiceTerms) {
      expect(mainText).toContain(term);
    }
    await expect(page.locator('main a[href*="/wp-content/"]')).toHaveCount(0);
  }

  await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
    "content",
    "noindex, follow",
  );
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://artbild-fotografie.de/datenschutz/",
  );
});

test("provides consent settings for the configured production providers", async ({
  page,
}) => {
  await page.goto(`${baseUrl}/datenschutz/`, { waitUntil: "domcontentloaded" });

  await expect(page.locator("[data-consent-dialog]")).toHaveCount(1);
  await expect(page.locator("[data-consent-dialog]")).not.toBeVisible();
  await expect(page.locator("[data-consent-settings]")).toBeVisible();

  const trackingConfig = await page.locator("#artbild-tracking-config").textContent();
  expect(JSON.parse(trackingConfig ?? "{}")).toMatchObject({
    consentEnabled: true,
    gtmContainerId: process.env.PUBLIC_GTM_CONTAINER_ID || productionTrackingDefaults.gtmContainerId,
    googleAnalyticsId: process.env.PUBLIC_GA4_MEASUREMENT_ID || productionTrackingDefaults.googleAnalyticsId,
  });
});

test("contact form confirms notice instead of requesting unnecessary consent", async ({
  page,
}) => {
  await page.goto(`${baseUrl}/kontakt/?termin=2030-08-22`, { waitUntil: "domcontentloaded" });

  const privacyLabel = page.locator('label:has(input[name="privacy"])');
  await expect(privacyLabel).toContainText("Datenschutzerklärung zur Kenntnis genommen");
  await expect(privacyLabel).not.toContainText("Ich bin damit einverstanden");
  await expect(privacyLabel.locator("input")).toHaveAttribute("required", "");
  await expect(page.locator("[data-contact-date]")).toHaveValue("");
});

test("contact form sets current local date bounds and keeps a safe POST fallback", async ({ page }) => {
  await page.goto(`${baseUrl}/kontakt/`, { waitUntil: "domcontentloaded" });

  const dateField = page.locator("[data-contact-date]");
  const actual = await dateField.evaluate((input: HTMLInputElement) => ({
    min: input.min,
    max: input.max,
    describedBy: input.getAttribute("aria-describedby"),
  }));
  const expected = await page.evaluate(() => {
    const today = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    const iso = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const maximum = new Date(today.getFullYear() + 2, today.getMonth(), 1);
    const lastDay = new Date(maximum.getFullYear(), maximum.getMonth() + 1, 0).getDate();
    maximum.setDate(Math.min(today.getDate(), lastDay));
    return { min: iso(today), max: iso(maximum) };
  });

  expect(actual).toEqual({ ...expected, describedBy: null });
  await expect(page.locator("#kontaktformular")).toHaveAttribute("method", "post");
  await expect(page.locator("#kontaktformular")).toHaveAttribute("action", "/api/contact");
  await expect(page.locator("#contact-message")).not.toHaveAttribute("aria-describedby", /.+/);
  await expect(page.locator("body")).not.toContainText(
    "Optional, falls etwas Besonderes wichtig ist. Bitte keine Links oder Code-Fragmente senden",
  );
});
