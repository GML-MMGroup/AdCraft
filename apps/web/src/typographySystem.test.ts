import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appRoot = process.cwd();
const homeStyles = readFileSync(resolve(appRoot, "src/pages/home.css"), "utf8");
const styles = [
  "styles/base.css",
  "styles/layout.css",
  "styles/language-switcher.css",
  "pages/home.css",
  "pages/home/recent-projects.css",
  "pages/discover-orbit.css",
  "pages/projects.css",
  "pages/assets.css",
  "pages/api-space.css",
].map((path) => readFileSync(resolve(appRoot, "src", path), "utf8")).join("\n");
const indexHtml = readFileSync(resolve(appRoot, "index.html"), "utf8");
const labLoader = readFileSync(
  resolve(appRoot, "src/features/home-typography/webFontLoader.ts"),
  "utf8",
);
const fontFiles = [
  "manrope-latin-variable.woff2",
  "instrument-serif-latin.woff2",
  "instrument-serif-latin-italic.woff2",
  "jetbrains-mono-latin-variable.woff2",
  "water-brush-ad-film.woff2",
  "literata-latin-italic-700.woff2",
];
const approvedWeights = new Set([400, 500, 600, 700, 800, 900]);
const invalidWeights = [...styles.matchAll(/font-weight:\s*(\d+)/g)]
  .map((match) => Number(match[1]))
  .filter((weight) => !approvedWeights.has(weight));

describe("typography system", () => {
  it("applies the exported home typography settings to every homepage region", () => {
    const expectedRules = [
      ['[data-home-typography-region="heroMain"]', '"Trebuchet MS"', 'clamp(60px, 6.4vw, 96px)', '400', 'italic', '1.1', '0.05em'],
      ['[data-home-typography-region="heroAccent"]', '"Water Brush"', 'clamp(80px, 8.6vw, 128px)', '400', 'normal', '1.25', '0.12em'],
      ['[data-home-typography-region="heroBody"]', 'Arial', '16px', '400', 'italic', '1.5', '0.006em'],
      ['[data-home-typography-region="heroAction"]', '"JetBrains Mono"', '14px', '400', 'normal', '1.1', '0.004em'],
      ['[data-home-typography-region="navigation"]', '"Manrope"', '14px', '400', 'normal', '1.2', '0'],
      ['[data-home-typography-region="sectionHeading"]', '"Literata"', '53px', '700', 'italic', '1.05', '0.028em'],
      ['[data-home-typography-region="sectionBody"]', '"Manrope"', '18px', '400', 'normal', '1.6', '0'],
      ['[data-home-typography-region="cardTitle"]', '"Libre Baskerville"', '16px', '400', 'italic', '1.1', '0.016em'],
      ['[data-home-typography-region="cardMeta"]', '"Times New Roman"', '13px', '400', 'normal', '1.1', '0.022em'],
    ] as const;

    for (const [region, family, size, weight, style, lineHeight, spacing] of expectedRules) {
      const rule = styles.split(region, 2)[1]?.match(/^[^{]*\{([^}]*)\}/)?.[1];
      expect(rule, region).toContain("font-family: " + family);
      for (const [name, value] of Object.entries({
        "font-size": size,
        "font-weight": weight,
        "font-style": style,
        "line-height": lineHeight,
        "letter-spacing": spacing,
      })) {
        expect(rule, region).toContain(name + ": " + value + ";");
      }
    }

    expect(homeStyles).toMatch(/\[data-home-typography-region="cardMeta"\]\s*\{[^}]*text-transform:\s*uppercase/s);
  });

  it("uses locally served typefaces instead of Google Fonts", () => {
    expect(indexHtml).not.toContain("fonts.googleapis.com");
    expect(indexHtml).not.toContain("fonts.gstatic.com");
    expect(styles).toContain('url("/fonts/manrope-latin-variable.woff2")');
    expect(styles).toContain('url("/fonts/instrument-serif-latin.woff2")');
    expect(styles).toContain('url("/fonts/instrument-serif-latin-italic.woff2")');
    expect(homeStyles).toContain('url("/fonts/water-brush-ad-film.woff2")');
    expect(styles).not.toContain('url("/fonts/dancing-script-latin-variable.woff2")');
    expect(styles).toContain('url("/fonts/jetbrains-mono-latin-variable.woff2")');
    expect(homeStyles).not.toContain('url("/fonts/space-grotesk-latin-variable.woff2")');
    expect(homeStyles).not.toContain('url("/fonts/inter-latin-variable.woff2")');
    expect(homeStyles).not.toContain('url("/fonts/barlow-condensed-black-italic.woff2")');

    for (const fontFile of fontFiles) {
      const path = resolve(appRoot, "public/fonts", fontFile);
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).size).toBeGreaterThan(0);
    }
  });

  it("keeps Google Fonts out of production styles while allowing the isolated lab loader", () => {
    expect(indexHtml).not.toContain("fonts.googleapis.com");
    expect(styles).not.toContain("fonts.googleapis.com");
    expect(labLoader).toContain("fonts.googleapis.com");
    expect(labLoader).toContain("dataset.homeTypographyFont");
  });

  it("defines the interface, brand, and technical font roles", () => {
    expect(styles).toContain('--font-ui: "Manrope"');
    expect(styles).toContain('--font-brand: "Instrument Serif"');
    expect(styles).toContain('--font-mono: "JetBrains Mono"');
    expect(styles).toContain("font-family: var(--font-ui)");
    expect(styles).toContain("font-family: var(--font-mono)");
  });

  it("keeps operational headings compact and gives the homepage its exported display scale", () => {
    expect(styles).toMatch(/\.page-title\s*\{[^}]*font-size:\s*clamp\(40px, 3\.4vw, 48px\)/s);
    expect(styles).toMatch(/\[data-home-typography-region="sectionHeading"\],\s*\.page-title\.page-title--editorial\s*\{[^}]*font-size:\s*53px/s);
    expect(homeStyles).toMatch(/@media \(max-width: 620px\)\s*\{\s*\.home-page \.home-product-hero__title\[data-home-typography-region="heroMain"\]\s*\{[^}]*font-size:\s*clamp\(30px, 10\.4vw, 48px\)/s);
    expect(homeStyles).toMatch(/\[data-home-typography-region="heroAccent"\]\s*\{[^}]*font-size:\s*clamp\(56px, 17vw, 76px\)/s);
    expect(invalidWeights).toEqual([]);
  });
});
