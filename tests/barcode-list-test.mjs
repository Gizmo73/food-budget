/* Settings shows every stored barcode, one after another, for a till to scan.

   Items with no barcode are left out and counted. A code on the same thing in
   two shops shows once, with both shops. What is on the screen has to scan, so
   one of the drawn codes is read back off a screenshot by the app's decoder. */
import { browser, BASE, SHOTS } from "./browser.mjs";
import { readFileSync } from "fs";
const FIXTURE = new URL("./fixtures/sample-list.json", import.meta.url).pathname;

const fail = []; const ok = (c, m) => { console.log((c ? "PASS  " : "FAIL  ") + m); if (!c) fail.push(m); };

const db = JSON.parse(readFileSync(FIXTURE, "utf8"));
const REAL = "4006381333931";
const pies = db.ingredients.find((i) => /Steak Pies/.test(i.name));
pies.products[0].barcodes = [REAL];
// the same pies in another shop carry the same barcode
pies.products.push({ ...pies.products[0], id: "pies-asda", store: "Asda", barcodes: [REAL] });
// a product whose own name says more than its item's
const cheese = db.ingredients.find((i) => i.name === "Cheese");
cheese.products[0].name = "Mature Cheddar 400g";

// what the screen should hold, worked out here rather than asked of the app
const codes = new Map();
let without = 0;
for (const ing of db.ingredients) for (const p of ing.products || []) {
  if (!(p.barcodes || []).length) without += 1;
  for (const c of p.barcodes || []) if (!codes.has(c)) codes.set(c, ing.name);
}
const items = [...codes.values()].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));

const b = await browser();
const ctx = await b.newContext({ viewport: { width: 390, height: 820 }, deviceScaleFactor: 3, colorScheme: "dark", isMobile: true, hasTouch: true });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
p.on("console", (m) => m.type() === "error" && errs.push(m.text()));
const booted = () => p.waitForFunction(() => document.getElementById("app")?.dataset.booted === "1", null, { timeout: 15000 });
const load = async (data) => {
  await p.evaluate(async (json) => {
    const s = await import("./lib/store.js");
    await s.saveDb(s.migrate(JSON.parse(json)), true);
  }, JSON.stringify(data));
  await p.reload();
  await booted();
  await p.waitForTimeout(300);
};

await p.addInitScript(() => localStorage.setItem("fs-theme", "dark"));
await p.goto(`${BASE}/index.html`);
await booted();
await load(db);

console.log("--- the button is on the page Settings opens on ---");
await p.click('[data-act="openSettings"]');
await p.waitForSelector('.sheet [data-act="openCodes"]');
const btn = await p.$eval('[data-act="openCodes"]', (e) => ({
  text: e.textContent.trim(),
  disabled: e.disabled,
  note: e.nextElementSibling.textContent,
  h: e.getBoundingClientRect().height,
}));
ok(btn.text === "Show every barcode" && !btn.disabled, "Show every barcode, ready to tap");
ok(btn.note.includes(`${codes.size} stored`), `saying how many are stored (${codes.size})`);
ok(btn.h >= 44, `big enough to tap (${Math.round(btn.h)}px)`);

console.log("\n--- every stored code, in order ---");
await p.click('[data-act="openCodes"]');
await p.waitForSelector(".sheet .codeitem");
const shown = await p.evaluate(() => {
  const rows = [...document.querySelectorAll(".sheet .codeitem")];
  return {
    title: document.querySelector(".sheet h2").textContent.trim(),
    names: rows.map((r) => r.querySelector(".codename").firstChild.textContent.trim()),
    lines: rows.map((r) => r.querySelector(".codename").textContent.replace(/\s+/g, " ").trim()),
    drawn: rows.filter((r) => r.querySelector(".codecard svg")).length,
    digits: rows.map((r) => r.querySelector(".codedigits")?.textContent.replace(/\s/g, "")),
    leftOut: document.querySelector(".sheet .why")?.textContent || "",
    whole: rows.every((r) => {
      const svg = r.querySelector("svg");
      const per = (svg.getBoundingClientRect().width * devicePixelRatio) / Number(svg.dataset.modules);
      return Math.abs(per - Math.round(per)) < 0.01;
    }),
    inside: rows.every((r) => {
      const box = r.querySelector("svg").getBoundingClientRect();
      return box.left >= 0 && box.right <= window.innerWidth;
    }),
  };
});
ok(shown.title === "Every barcode", "headed Every barcode");
ok(shown.names.length === codes.size, `one entry per code (${shown.names.length} of ${codes.size})`);
ok(shown.drawn === codes.size, "each one drawn");
ok(JSON.stringify(shown.names.map((n) => n.split(" · ")[0])) === JSON.stringify(items), "sorted by item name");
ok(new Set(shown.digits).size === shown.digits.length && shown.digits.every((d) => codes.has(d)), "every code once, and only stored codes");
const pieLine = shown.lines.find((l) => l.startsWith("Steak Pies"));
ok(/at Tesco, Asda/.test(pieLine || ""), `a code in two shops shows once with both ("${pieLine}")`);
ok(shown.lines.some((l) => l.startsWith("Cheese · Mature Cheddar 400g")), "a product's own name is shown where it says more");
ok(shown.leftOut.includes(`${without} items have no barcode`), `and the ${without} items with none are counted as left out`);
ok(shown.whole, "every bar a whole number of screen pixels");
ok(shown.inside, "and every barcode inside the screen");

const card = p.locator(".sheet .codeitem", { hasText: "Steak Pies" }).locator(".codecard");
await card.scrollIntoViewIfNeeded();
const shot = await card.screenshot({ path: `${SHOTS}barcode-list-item.png` });
await p.screenshot({ path: `${SHOTS}barcode-list.png` });
const read = await p.evaluate(async (b64) => {
  const { decodeStill } = await import("./lib/scan.js");
  const blob = await (await fetch("data:image/png;base64," + b64)).blob();
  return decodeStill(blob, ["ean_13"]);
}, shot.toString("base64"));
ok(read === REAL, `one read off the screen scans as ${REAL} (${read})`);

await p.click('.sheet [data-act="openSettings"]');
await p.waitForSelector('.sheet [data-act="setSettingsGroup"]');
ok(true, "Back to settings goes back to Settings");

console.log("\n--- with nothing stored the button says so ---");
for (const ing of db.ingredients) for (const pr of ing.products || []) pr.barcodes = [];
await load(db);
await p.click('[data-act="openSettings"]');
await p.waitForSelector('.sheet [data-act="openCodes"]');
const none = await p.$eval('[data-act="openCodes"]', (e) => ({ disabled: e.disabled, note: e.nextElementSibling.textContent }));
ok(none.disabled && /None stored yet/.test(none.note), "it cannot be tapped and says none are stored");

ok(errs.length === 0, `no page errors${errs.length ? ": " + errs.join(" | ") : ""}`);
await b.close();
if (fail.length) {
  console.log(`\n${fail.length} failed`);
  process.exit(1);
}
console.log("\nall passed");
