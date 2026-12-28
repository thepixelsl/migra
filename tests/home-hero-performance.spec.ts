import { expect, test } from "@playwright/test";

const baseUrl = process.env.ASTRO_URL ?? "http://127.0.0.1:4321";
const heroImageNames = [
  "cropped-hochzeitsreportage_hamburg_festpreis",
  "paris_braut_fotoshooting-17",
  "paris_braut_fotoshooting-25",
];

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
});

test("mobile hero requests responsive modern images and only its immediate set", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const heroRequests = new Set<string>();
  const originalImageRequests = new Set<string>();

  page.on("response", (response) => {
    // Astro's development toolbar also fetches full-size diagnostic copies.
    // Measure browser image delivery for the slider, not those dev-only audits.
    if (response.request().resourceType() !== "image") return;
    const url = response.url();
    const pathname = new URL(url).pathname;

    if (heroImageNames.some((name) => url.includes(name))) {
      heroRequests.add(url);
    }
    if (pathname.startsWith("/images/") && pathname.includes("paris_braut_fotoshooting")) {
      originalImageRequests.add(url);
    }
  });

  await page.goto(baseUrl, { waitUntil: "load" });

  const slider = page.locator(".hero-slider--mobile");
  const desktopSlider = page.locator(".hero-slider--desktop");
  await expect(slider.locator("button")).toHaveCount(0);
  await expect(desktopSlider.locator("button")).toHaveCount(0);

  await expect
    .poll(() => slider.locator(".hero-slider__slide img[src], .hero-slider__slide img[srcset]").count())
    .toBe(3);

  const delivery = await slider.evaluate((element) => {
    const activeImage = element.querySelector<HTMLImageElement>(
      '.hero-slider__slide[aria-hidden="false"] img',
    );
    const loadedImages = Array.from(
      element.querySelectorAll<HTMLImageElement>("img[src], img[srcset]"),
    );
    const activeBounds = activeImage?.getBoundingClientRect();

    return {
      activeCurrentSrc: activeImage?.currentSrc ?? "",
      activeNaturalWidth: activeImage?.naturalWidth ?? 0,
      activeDisplayWidth: Math.round(activeBounds?.width ?? 0),
      activeDisplayHeight: Math.round(activeBounds?.height ?? 0),
      loadedCurrentSources: loadedImages.map((image) => image.currentSrc),
      deferredCount: element.querySelectorAll("img[data-src], img[data-srcset]").length,
    };
  });

  expect(delivery.activeCurrentSrc).toMatch(/(?:\.webp(?:$|\?)|[?&]f=webp(?:&|$))/);
  expect(delivery.activeCurrentSrc).not.toContain("/images/paris_braut_fotoshooting");
  expect(delivery.activeNaturalWidth).toBeGreaterThanOrEqual(delivery.activeDisplayWidth);
  expect(delivery.activeDisplayWidth).toBeGreaterThanOrEqual(138);
  expect(delivery.activeDisplayHeight).toBeGreaterThanOrEqual(232);
  expect(delivery.loadedCurrentSources).toHaveLength(3);
  expect(delivery.deferredCount).toBe(7);
  expect([...originalImageRequests]).toEqual([]);
  expect(heroRequests.size).toBeLessThanOrEqual(3);
  await expect(slider.locator('img[fetchpriority="high"]')).toHaveCount(1);
  await expect(desktopSlider.locator('img[fetchpriority="high"]')).toHaveCount(0);
});

test("automatic first advance keeps the hero centered", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(baseUrl, { waitUntil: "load" });

  const slider = page.locator(".hero-slider--mobile");
  await expect(
    slider.locator('.hero-slider__slide[aria-hidden="false"] img'),
  ).toHaveAttribute("alt", "Braut beim Fotoshooting in Paris");
  await expect
    .poll(() =>
      slider.locator('.hero-slider__slide img[alt="Lachende Braut vor dem Eiffelturm"]')
        .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)
    )
    .toBe(true);

  await expect(
    slider.locator('.hero-slider__slide[aria-hidden="false"] img'),
  ).toHaveAttribute("alt", "Lachende Braut vor dem Eiffelturm");
  await expect
    .poll(() => slider.evaluate((element) => {
      const sliderBounds = element.getBoundingClientRect();
      const activeBounds = element
        .querySelector<HTMLElement>('.hero-slider__slide[aria-hidden="false"]')
        ?.getBoundingClientRect();

      if (!activeBounds) return Number.POSITIVE_INFINITY;
      const sliderCenter = sliderBounds.left + (sliderBounds.width / 2);
      const activeCenter = activeBounds.left + (activeBounds.width / 2);
      return Math.abs(sliderCenter - activeCenter);
    }))
    .toBeLessThan(1);

  const positions = await slider.evaluate((element) => {
    const sliderBounds = element.getBoundingClientRect();
    const active = element.querySelector<HTMLElement>(
      '.hero-slider__slide[aria-hidden="false"]',
    );
    const activeBounds = active?.getBoundingClientRect();
    const slides = Array.from(element.querySelectorAll<HTMLElement>(".hero-slider__slide"));

    return {
      sliderCenter: sliderBounds.left + (sliderBounds.width / 2),
      activeCenter: (activeBounds?.left ?? 0) + ((activeBounds?.width ?? 0) / 2),
      offsets: slides.map((slide) => slide.style.getPropertyValue("--offset-x")),
    };
  });

  expect(positions.activeCenter).toBeCloseTo(positions.sliderCenter, 1);
  expect(positions.offsets).toContain("0%");
  expect(positions.offsets).toContain("100%");
  expect(positions.offsets).toContain("-100%");
});

test("mobile hero starts and advances when external slider scripts are unavailable", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // Cover both hashed production assets and Astro's development script path.
  await page.route("**/hero-slider*.js*", (route) => route.fulfill({
    status: 404,
    contentType: "text/plain",
    body: "External slider script unavailable",
  }));
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });

  const slider = page.locator(".hero-slider--mobile");
  const activeImage = slider.locator('.hero-slider__slide[aria-hidden="false"] img');
  await expect(slider).toHaveClass(/is-ready/);
  await expect(slider.locator("button")).toHaveCount(0);
  await expect(page.locator(".hero-slider--desktop button")).toHaveCount(0);
  await expect.poll(() => activeImage.evaluate((image: HTMLImageElement) =>
    image.complete && image.naturalWidth > 0
  )).toBe(true);
  await expect(activeImage).toHaveAttribute("alt", "Braut beim Fotoshooting in Paris");
  await expect(activeImage).toHaveAttribute("alt", "Lachende Braut vor dem Eiffelturm");
});

test.describe("opening photographs without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  for (const [width, height, mode, focus, count] of [
    [390, 844, "mobile", "97% 99%", 3],
    [844, 390, "mobile", "97% 99%", 5],
    [1440, 980, "desktop", "72% 98%", 5],
  ] as const) {
    test(`opening strip at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const requests: string[] = [];
      page.on("request", (req) => {
        if (req.resourceType() === "image" && req.url().includes("paris_braut_fotoshooting-17")) {
          requests.push(req.url());
        }
      });
      await page.goto(baseUrl, { waitUntil: "load" });
      const track = page.locator(`.hero-slider--${mode}`);
      const first = track.locator(".is-initial img");
      await expect(first).toHaveAttribute("loading", "eager");
      await expect(first).toHaveAttribute("fetchpriority", "high");
      await expect(first).toHaveCSS("object-position", focus);
      await expect(first).toHaveAttribute("srcset", /240w/);
      const measured = await track.evaluate((root) => {
        const rect = root.getBoundingClientRect();
        const center = root.querySelector(".is-initial")!.getBoundingClientRect();
        const rendered = [...root.querySelectorAll("img")].filter(img => {
          const box = img.getBoundingClientRect();
          return box.right > rect.left + 1 && box.left < rect.right - 1 && img.naturalWidth;
        });
        return { count: rendered.length, error: Math.abs(center.x + center.width / 2 - rect.x - rect.width / 2) };
      });
      expect(measured.count).toBe(count);
      expect(measured.error).toBeLessThan(1);
      expect(requests).toHaveLength(1);
    });
  }
});
