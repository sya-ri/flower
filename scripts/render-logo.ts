import { chromium } from "@playwright/test";
import { readFile } from "node:fs/promises";

/**
 * Render the font-independent SVG artwork at twice its display resolution.
 */
const browser = await chromium.launch({ channel: "chrome" });

try {
  const page = await browser.newPage({
    viewport: { width: 700, height: 200 },
    deviceScaleFactor: 2,
  });
  await page.setContent(await readFile("assets/logo.svg", "utf8"));
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator("svg").screenshot({ path: "assets/logo.png", omitBackground: true });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator("svg").screenshot({ path: "assets/logo-dark.png", omitBackground: true });
} finally {
  await browser.close();
}
