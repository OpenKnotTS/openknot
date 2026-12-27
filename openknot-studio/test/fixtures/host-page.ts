import type { Browser } from "playwright-core";

const address = "https://host.test/";

/**
 * The empty page of a host, at an address as every host has one. Chrome aborts when a page that has none, as
 * `about:blank`, frames a sandboxed document.
 */
export async function hostPage(browser: Browser, height = 900) {
  const page = await browser.newPage({ viewport: { width: 1500, height } });
  await page.route(address, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(address);
  return page;
}
