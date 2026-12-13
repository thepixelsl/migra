import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { initializePricingTracking, PRICING_STORAGE_KEY } from "../src/lib/pricingTracking.mjs";

const [runtime, component] = await Promise.all([
  readFile(new URL("../src/lib/consentRuntime.js", import.meta.url), "utf8"),
  readFile(new URL("../src/components/TrackingDataLayer.astro", import.meta.url), "utf8"),
]);
const inline = component.split("<script is:inline>")[1].split("</script>")[0];
const config = {
  allowedHosts: ["example.invalid"], consentVersion: "qa", consentEnabled: true,
  googleTrackingConfigured: true, googleAnalyticsId: "G-EXAMPLE", googleAdsId: "AW-EXAMPLE",
  googleAdsConfigured: true, googleAdsConversionLabel: "test",
  providerRelease: { googleAnalytics: true, googleAds: true },
};

// Run both shipped scripts without a network or real browser storage.
function fixture({ path = "/kontakt/", analytics = false, ads = false, priced = false,
  pricingFirst = false, intersection = true, hidden = false } = {}) {
  const listeners = new Map(), observers = [], loaded = [];
  const addEventListener = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
  };
  const removeEventListener = (name, fn) => listeners.get(name)?.delete(fn);
  const dispatch = (name, event = {}) => {
    for (const fn of listeners.get(name) || []) fn(event);
  };
  const sessionStorage = {
    getItem(key) { return this[key] ?? null; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  if (priced) sessionStorage[PRICING_STORAGE_KEY] = JSON.stringify({
    source: "hochzeitsfotograf_preise", at: Date.now(), package_name: "standesamt", contact_channel: "contact_form",
  });
  class Element {
    constructor(dataset) { this.dataset = dataset; this.inView = true; }
    closest(selector) {
      if (selector === "[data-track-form]") return form;
      if (selector === "[data-track-section]") return section;
      return null;
    }
    getClientRects() { return [this.getBoundingClientRect()]; }
    getBoundingClientRect() { return { left: 20, right: 200, top: this.inView ? 20 : 1000, bottom: this.inView ? 80 : 1100 }; }
  }
  class HTMLFormElement extends Element {}
  const section = new Element({ trackSection: "kontakt" });
  const form = new HTMLFormElement({ formId: "kontakt_anfrage_form", formType: "contact_request" });
  class IntersectionObserver {
    targets = new Set();
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  }
  class CustomEvent {
    constructor(type, { detail }) { this.type = type; this.detail = detail; }
  }
  const decision = { version: config.consentVersion, updatedAt: new Date().toISOString(),
    services: { googleAnalytics: analytics, googleAds: ads, microsoftClarity: false, metaPixel: false, openaiAds: false } };
  const document = {
    body: { dataset: {} }, documentElement: { dataset: {} },
    cookie: analytics || ads ? "artbild_consent=" + encodeURIComponent(JSON.stringify(decision)) : "",
    referrer: "https://example.org/page?name=private", readyState: "complete",
    visibilityState: hidden ? "hidden" : "visible", addEventListener,
    getElementById: () => ({ textContent: JSON.stringify(config) }),
    createElement: () => ({ dataset: {} }), head: { appendChild: node => loaded.push(node.dataset.artbildProvider) },
    querySelectorAll: selector => selector === "[data-track-section]" ? [section] : selector === "[data-track-form]" ? [form] : [],
  };
  const location = new URL(path, "https://example.invalid");
  let reloads = 0;
  location.reload = () => { reloads++; };
  const window = {
    addEventListener, removeEventListener, dispatchEvent: event => dispatch(event.type, event),
    innerWidth: 960, innerHeight: 700, document, sessionStorage, location, setInterval() {}, clearTimeout() {},
    IntersectionObserver: intersection ? IntersectionObserver : undefined,
  };
  const sandbox = { document, window, location, URL, URLSearchParams, CustomEvent, IntersectionObserver, HTMLFormElement, Element };
  runInNewContext(runtime, sandbox);
  const consent = (googleAnalytics, googleAds = ads) => window.artbildConsentApi.setConsent({ googleAnalytics, googleAds });
  if (pricingFirst) initializePricingTracking(window, document);
  runInNewContext(inline, sandbox);
  if (!pricingFirst) initializePricingTracking(window, document);
  const events = () => Array.from(commands("event"), args => args[1]);
  const scan = () => {
    for (const observer of observers) observer.cb([...observer.targets].map(target => ({ target, isIntersecting: target.inView })));
    dispatch("scroll");
  };
  const commands = key => window.dataLayer.filter(args => args[0] === key);
  const googleConfig = id => commands("config").find(args => args[1] === id)?.[2];
  return { window, document, events, consent, scan, loaded, form, section, dispatch, observers, sessionStorage,
    commands, googleConfig, reloads: () => reloads };
}

test("late consent counts what is visible now and only a new focus, once", () => {
  const f = fixture();
  f.scan();
  f.dispatch("focusin", { target: f.form });
  assert.deepEqual(f.loaded, []);
  assert.deepEqual(f.events(), []);
  assert.equal(f.observers.length, 0);
  f.section.inView = false;
  f.consent(true);
  f.scan();
  assert.deepEqual(f.events(), ["artbild_tracking_ready", "form_view"]);
  f.dispatch("focusin", { target: f.form });
  f.section.inView = true;
  f.scan();
  f.window.artbildConsentApi.sync();
  f.dispatch("focusin", { target: f.form });
  f.dispatch("pagehide");
  f.dispatch("pageshow");
  f.scan();
  assert.deepEqual(f.events(), ["artbild_tracking_ready", "form_view", "form_start", "section_view"]);
  assert.deepEqual(f.loaded, ["googleAnalytics"]);
});

test("hidden tabs and stale observer callbacks do not create impressions", () => {
  const f = fixture({ analytics: true, hidden: true });
  f.scan();
  assert.deepEqual(f.events(), ["artbild_tracking_ready"]);
  f.document.visibilityState = "visible";
  f.dispatch("visibilitychange");
  const stale = f.observers[0];
  f.dispatch("pagehide");
  stale.cb([{ target: f.section, isIntersecting: true }]);
  assert.deepEqual(f.events(), ["artbild_tracking_ready"]);
  f.dispatch("pageshow");
  f.scan();
  assert.deepEqual(f.events(), ["artbild_tracking_ready", "section_view", "form_view"]);
  f.consent(false);
  assert.equal(f.reloads(), 1);
  f.scan();
  assert.deepEqual(f.events(), []);
});

test("the non-observer fallback skips off-screen views until scrolled into view", () => {
  const f = fixture({ intersection: false });
  f.form.inView = false;
  f.consent(true);
  assert.deepEqual(f.events(), ["artbild_tracking_ready", "section_view"]);
  f.form.inView = true;
  f.scan();
  f.scan();
  assert.deepEqual(f.events(), ["artbild_tracking_ready", "section_view", "form_view"]);
});

test("only fixed combinations reach Analytics, never Ads. URL and referrer remain redacted", () => {
  for (const [query, source, medium] of [
    ["utm_source=chatgpt.com", "chatgpt.com", "ai-assistant"],
    ["utm_source=Perplexity.AI&utm_medium=referral", "perplexity.ai", "ai-assistant"],
    ["utm_source=google&utm_medium=cpc", "google", "cpc"],
    ["utm_source=bing&utm_medium=organic", "bing", "organic"],
    ["utm_source=IG&utm_medium=social", "instagram", "social"],
    ["utm_source=fb&utm_medium=paid_social", "facebook", "paid_social"],
    ["utm_source=chatgpt.com.private"], ["utm_source=private%40example.org&utm_medium=cpc"],
    ["utm_source=chatgpt.com&utm_medium=private"], ["utm_source=instagram&utm_medium=private"],
    ["utm_source=google&utm_source=bing&utm_medium=cpc"], ["utm_source=constructor&utm_medium=cpc"],
    ["utm_source=facebook&utm_medium=paid_social&utm_medium=private"],
  ]) {
    const f = fixture({ path: "/kontakt/?" + query + "&utm_campaign=private&email=private#private", ads: true });
    assert.equal(f.googleConfig(config.googleAnalyticsId), undefined);
    assert.equal(f.googleConfig(config.googleAdsId).campaign_source, undefined);
    assert.doesNotMatch(JSON.stringify(f.window.dataLayer), /campaign_source|private/);
    f.consent(true);
    const result = f.googleConfig(config.googleAnalyticsId);
    assert.equal(result.campaign_source, source, query);
    assert.equal(result.campaign_medium, medium, query);
    assert.equal(result.campaign_name, undefined);
    assert.equal(result.page_location, "https://example.invalid/kontakt/");
    assert.equal(result.page_referrer, "https://example.org");
    assert.doesNotMatch(JSON.stringify(f.window.dataLayer), /private/);
    assert.deepEqual(Object.keys(f.sessionStorage).filter(key => typeof f.sessionStorage[key] !== "function"), []);
  }
});

test("legacy pricing campaign retains its fixed name. Revocation clears pricing context on unrelated pages", () => {
  const f = fixture({ analytics: true, path: "/hochzeitsfotograf-preise/?utm_source=ig&utm_medium=social&utm_campaign=private" });
  const cfg = f.googleConfig(config.googleAnalyticsId);
  assert.equal(cfg.campaign_source, "instagram");
  assert.equal(cfg.campaign_medium, "social");
  assert.equal(cfg.campaign_name, "pricing");
  const unrelated = fixture({ path: "/about/", analytics: true });
  unrelated.sessionStorage[PRICING_STORAGE_KEY] = "test";
  unrelated.consent(false);
  assert.equal(unrelated.sessionStorage[PRICING_STORAGE_KEY], undefined);
});

const success = { detail: { formId: "kontakt_anfrage_form", formType: "contact_request", eventId: "11111111-2222-4333-8444-555555555555" } };
for (const pricingFirst of [false, true]) for (const priced of [false, true]) {
  test(`one confirmed lead, pricing first=${pricingFirst}, pricing referral=${priced}`, () => {
    const f = fixture({ analytics: true, ads: true, priced, pricingFirst });
    f.dispatch("artbild:form_error", success);
    f.dispatch("artbild:form_success", { detail: { ...success.detail, eventId: "invalid" } });
    assert.deepEqual(f.events(), ["artbild_tracking_ready", "form_error"]);
    f.dispatch("artbild:form_success", success);
    f.dispatch("artbild:form_success", success);
    const leads = f.commands("event").filter(args => ["form_success", "generate_lead"].includes(args[1]));
    assert.equal(leads.length, 1);
    assert.equal(leads[0][1], priced ? "generate_lead" : "form_success");
    assert.equal(leads[0][2].send_to, config.googleAnalyticsId);
    if (priced) assert.equal(leads[0][2].measurement_page, "hochzeitsfotograf_preise");
    else assert.equal(leads[0][2].form_id, "kontakt_anfrage_form");
    assert.doesNotMatch(JSON.stringify(leads), /11111111-2222/);
    assert.equal(f.events().filter(name => name === "conversion").length, 1);
    assert.equal(f.sessionStorage[PRICING_STORAGE_KEY], undefined);
  });
}

test("no Analytics events for declined consent or Ads-only consent", () => {
  for (const ads of [false, true]) {
    const f = fixture({ ads, priced: true });
    f.consent(false);
    f.scan();
    f.dispatch("focusin", { target: f.form });
    f.dispatch("artbild:form_success", success);
    assert.deepEqual(f.events(), ads ? ["conversion"] : []);
    assert.equal(f.googleConfig(config.googleAnalyticsId), undefined);
    assert.equal(f.sessionStorage[PRICING_STORAGE_KEY], undefined);
  }
});
