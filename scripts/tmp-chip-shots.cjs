const { chromium } = require("playwright");
const path = require("path");
(async () => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const file = "file:///" + path.resolve("docs/prototypes/harness-conclusion-file-links-v2.html").replace(/\\/g, "/");
  await page.goto(file);
  await page.waitForTimeout(300);
  await page.click('.toolbar button[data-view="new"]');
  const clip = { x: 130, y: 430, width: 1020, height: 320 };
  for (const v of ["classic", "underline", "fg", "plain"]) {
    await page.evaluate((vv) => { document.body.dataset.chip = vv; }, v);
    await page.waitForTimeout(120);
    await page.screenshot({ path: `docs/prototypes/shots/link-${v}.png`, clip });
  }
  await browser.close();
  console.log("done");
})();
