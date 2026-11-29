/* A stored barcode is drawn back as bars a till can scan.

   The proof that a drawing scans is to scan it, so every kind is drawn and then
   read back by the app's own decoder (the zxing fallback, since headless
   Chromium has no BarcodeDetector of its own), restricted to the kind it is
   meant to be. Between them the codes use every digit pattern, every EAN-13 and
   UPC-E parity, and every Code 128 value the encoder can write. Then the screen:
   a code in an item's Barcodes section opens full screen on white, and what is
   on the screen scans too. */
import { browser, BASE, SHOTS } from "./browser.mjs";
import { readFileSync } from "fs";
const FIXTURE = new URL("./fixtures/sample-list.json", import.meta.url).pathname;

const fail = []; const ok = (c, m) => { console.log((c ? "PASS  " : "FAIL  ") + m); if (!c) fail.push(m); };

/* The check digits worked out here independently of the app, so a mistake in
   its rule is not simply repeated by the test. */
const gs1 = (body) => {
  const sum = [...body].reverse().reduce((a, d, i) => a + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return String((10 - (sum % 10)) % 10);
};
const upcaOfUpce = (ns, d) => {
  const last = d[5];
  if ("012".includes(last)) return ns + d.slice(0, 2) + last + "0000" + d.slice(2, 5);
  if (last === "3") return ns + d.slice(0, 3) + "00000" + d.slice(3, 5);
  if (last === "4") return ns + d.slice(0, 4) + "00000" + d[4];
  return ns + d.slice(0, 5) + "0000" + last;
};

/* The zxing fallback reports a UPC as the 13-digit EAN it is part of, and a
   UPC-E with its zeros put back. A till does the same, looking up the full
   product number, so what has to match is that number, not the spelling. */
const gtin = (kind, code) =>
  kind === "upc_e" ? (upcaOfUpce(code[0], code.slice(1, 7)) + code[7]).padStart(13, "0") : code.padStart(13, "0");

const samples = [];
// every first digit, which is every EAN-13 parity, and between them every digit in L, G and R
for (let first = 0; first <= 9; first += 1) {
  const body = String(first) + String(first * 7919 + 123456789012).slice(-11);
  samples.push({ code: body + gs1(body), kind: "ean_13" });
}
samples.push({ code: "4006381333931", kind: "ean_13" });
samples.push({ code: "96385074", kind: "ean_8" });
samples.push({ code: "50123452", kind: "ean_8" });
samples.push({ code: "036000291452", kind: "upc_a" });
samples.push({ code: "725272730706", kind: "upc_a" });
// every UPC-E check digit in both number systems, which is every UPC-E parity
for (const ns of ["0", "1"]) {
  const seen = new Set();
  for (let n = 123450; seen.size < 10; n += 1) {
    const d = String(n).padStart(6, "0");
    const check = gs1(upcaOfUpce(ns, d));
    if (seen.has(check)) continue;
    seen.add(check);
    samples.push({ code: ns + d + check, kind: "upc_e" });
  }
}
// a 13-digit code that does not check out is drawn as Code 128, digits and all
samples.push({ code: "5012345000019", kind: "code_128" });
samples.push({ code: "123", kind: "code_128" });
samples.push({ code: "7", kind: "code_128" });
// every set C pair, ten to a code
for (let i = 0; i < 100; i += 10) {
  samples.push({ code: Array.from({ length: 10 }, (_, k) => String(i + k).padStart(2, "0")).join(""), kind: "code_128" });
}
// every printable character, which is every set B value; each has a letter, so none goes as set C
const printable = Array.from({ length: 95 }, (_, k) => String.fromCharCode(32 + k)).join("");
for (let i = 0; i < printable.length; i += 16) {
  samples.push({ code: "x" + printable.slice(i, i + 16) + "x", kind: "code_128" });
}

const b = await browser();
const ctx = await b.newContext({ viewport: { width: 390, height: 820 }, deviceScaleFactor: 3, colorScheme: "dark", isMobile: true, hasTouch: true });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
p.on("console", (m) => m.type() === "error" && errs.push(m.text()));
const booted = () => p.waitForFunction(() => document.getElementById("app")?.dataset.booted === "1", null, { timeout: 15000 });

await p.addInitScript(() => localStorage.setItem("fs-theme", "dark"));
await p.goto(`${BASE}/index.html`);
await booted();

console.log("--- every kind scans back as what was stored ---");
const results = await p.evaluate(async (list) => {
  const { barcodeFor, barcodeSvg } = await import("./lib/barcode.js");
  const { decodeStill } = await import("./lib/scan.js");
  const draw = (svg) =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext("2d").drawImage(img, 0, 0);
        c.toBlob(resolve, "image/png");
      };
      img.onerror = reject;
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    });
  const out = [];
  for (const s of list) {
    const bc = barcodeFor(s.code);
    const svg = barcodeSvg(bc, { width: 3 * (bc ? bc.modules.length + 24 : 0) });
    const read = svg ? await decodeStill(await draw(svg), [s.kind]) : null;
    out.push({ ...s, got: bc && bc.kind, read });
  }
  return out;
}, samples);
for (const r of results) {
  // a read UPC-E may come back in its own eight digits or as the 13-digit EAN
  const read = r.read === null ? null : r.kind === "upc_e" && r.read.length === 8 ? gtin("upc_e", r.read) : gtin("ean_13", r.read);
  const same = r.kind === "code_128" ? r.read === r.code : read === gtin(r.kind, r.code);
  ok(r.got === r.kind && same, `${r.kind} ${JSON.stringify(r.code)}${
    r.got !== r.kind ? ` drawn as ${r.got}` : !same ? ` read back as ${JSON.stringify(r.read)}` : ""}`);
}

console.log("\n--- what cannot be drawn says so ---");
const odd = await p.evaluate(async () => {
  const { barcodeFor, barcodeSvg } = await import("./lib/barcode.js");
  return { accent: barcodeFor("café"), blank: barcodeFor("  "), svg: barcodeSvg("café") };
});
ok(odd.accent === null && odd.blank === null && odd.svg === "", "a code with an accent, or nothing at all, draws nothing");

console.log("\n--- tapping a stored code shows it full screen ---");
const db = JSON.parse(readFileSync(FIXTURE, "utf8"));
const REAL = "4006381333931";
const pies = db.ingredients.find((i) => /Steak Pies/.test(i.name));
pies.products[0].barcodes = [REAL];
await p.evaluate(async (json) => {
  const s = await import("./lib/store.js");
  await s.saveDb(s.migrate(JSON.parse(json)), true);
}, JSON.stringify(db));
await p.reload();
await booted();
await p.waitForTimeout(300);

await p.click('[data-act="tab"][data-tab="items"]');
await p.waitForTimeout(300);
await p.evaluate(() => [...document.querySelectorAll('[data-act="openItem"]')].find((e) => /Steak Pies/.test(e.textContent)).click());
await p.waitForTimeout(300);
await p.evaluate(() => document.querySelector('.prodtitle[data-open="0"]')?.click());
await p.waitForTimeout(300);
await p.click('.foldhead[data-kind="barcodes"]');
await p.waitForTimeout(300);

const chip = await p.$eval(`[data-act="showCode"][data-code="${REAL}"]`, (e) => {
  const r = e.getBoundingClientRect();
  return { h: r.height, w: r.width, text: e.textContent.trim() };
});
ok(chip.text === REAL, "the code is a button in the Barcodes section");
ok(chip.h >= 44 && chip.w >= 44, `and big enough to tap (${Math.round(chip.w)}x${Math.round(chip.h)})`);

await p.click(`[data-act="showCode"][data-code="${REAL}"]`);
await p.waitForSelector(".codeshow svg");
const shown = await p.evaluate(() => {
  const svg = document.querySelector(".codeshow svg");
  const card = document.querySelector(".codecard");
  const r = svg.getBoundingClientRect();
  const modules = Number(svg.dataset.modules);
  return {
    title: document.querySelector("#code-title").textContent.trim(),
    digits: document.querySelector(".codedigits").textContent.trim(),
    note: document.querySelector(".codeshow .why").textContent,
    card: getComputedStyle(card).backgroundColor,
    width: r.width,
    left: r.left,
    right: window.innerWidth - r.right,
    perModule: (r.width * devicePixelRatio) / modules,
    itemOpen: !!document.querySelector('.prodtitle[data-open="1"]'),
    above: Number(getComputedStyle(document.querySelector(".codescrim")).zIndex),
    centred: (() => {
      const box = document.querySelector(".codeshow").getBoundingClientRect();
      return Math.abs(box.top - (window.innerHeight - box.bottom)) < 2;
    })(),
  };
});
ok(shown.title.length > 0, `it is headed with what it is ("${shown.title}")`);
ok(shown.digits === "4 006381 333931", `with the digits under it, grouped as printed ("${shown.digits}")`);
ok(/EAN-13/.test(shown.note), "and says what kind of barcode it is");
ok(shown.card === "rgb(255, 255, 255)", `on white in the dark theme (${shown.card})`);
ok(shown.width > 250 && shown.left >= 16 && shown.right >= 16, `as wide as the screen allows, inside it (${Math.round(shown.width)}px)`);
ok(Math.abs(shown.perModule - Math.round(shown.perModule)) < 0.01, `each bar a whole number of screen pixels (${shown.perModule.toFixed(3)})`);
ok(shown.itemOpen, "with the item still open underneath");
ok(shown.centred, "centred on the screen");
ok(shown.above > 60, `and above an undo toast (z-index ${shown.above})`);

// a screenshot of the phone's screen is what a till's scanner sees
const shot = await p.locator(".codecard").screenshot({ path: `${SHOTS}barcode-show.png` });
await p.screenshot({ path: `${SHOTS}barcode-layer.png` });
const fromScreen = await p.evaluate(async (b64) => {
  const { decodeStill } = await import("./lib/scan.js");
  const blob = await (await fetch("data:image/png;base64," + b64)).blob();
  return decodeStill(blob, ["ean_13"]);
}, shot.toString("base64"));
ok(fromScreen === REAL, `what is on screen scans as ${REAL} (${fromScreen})`);

await p.click('[data-act="closeCode"]');
await p.waitForSelector(".codeshow", { state: "detached" });
ok(await p.$('.prodtitle[data-open="1"]'), "Close goes back to the item, still open");

await p.click(`[data-act="showCode"][data-code="${REAL}"]`);
await p.waitForSelector(".codeshow");
await p.mouse.click(195, 30);
await p.waitForSelector(".codeshow", { state: "detached" });
ok(true, "a tap beside it closes it too");

await p.click(`[data-act="showCode"][data-code="${REAL}"]`);
await p.waitForSelector(".codeshow");
await p.locator(".codecard").click();
await p.waitForTimeout(200);
ok(await p.$(".codeshow"), "a tap on the barcode itself, as it is held to a scanner, leaves it up");

// turned sideways, the bars are redrawn to fit the short side and still scan
await p.setViewportSize({ width: 820, height: 390 });
await p.waitForTimeout(300);
const turned = await p.evaluate(() => {
  const svg = document.querySelector(".codeshow svg");
  const box = document.querySelector(".codeshow").getBoundingClientRect();
  const r = svg.getBoundingClientRect();
  return {
    fits: box.top >= 0 && box.bottom <= window.innerHeight,
    perModule: (r.width * devicePixelRatio) / Number(svg.dataset.modules),
    width: r.width,
  };
});
ok(turned.fits, "turned sideways it still fits on the screen");
ok(Math.abs(turned.perModule - Math.round(turned.perModule)) < 0.01 && turned.width !== shown.width,
  `redrawn to its new size, still in whole pixels (${Math.round(turned.width)}px)`);
const sideways = await p.locator(".codecard").screenshot({ path: `${SHOTS}barcode-sideways.png` });
const fromSide = await p.evaluate(async (b64) => {
  const { decodeStill } = await import("./lib/scan.js");
  const blob = await (await fetch("data:image/png;base64," + b64)).blob();
  return decodeStill(blob, ["ean_13"]);
}, sideways.toString("base64"));
ok(fromSide === REAL, `and scans (${fromSide})`);
await p.setViewportSize({ width: 390, height: 820 });
await p.click('[data-act="closeCode"]');

console.log("\n--- a code that cannot be drawn says why ---");
await p.evaluate(() => {
  const btn = document.querySelector('[data-act="showCode"]');
  btn.dataset.code = "café";
  btn.click();
});
await p.waitForSelector(".codeshow");
const why = await p.$eval(".codeshow", (e) => ({ svg: !!e.querySelector("svg"), err: e.querySelector(".err")?.textContent || "" }));
ok(!why.svg && /cannot be drawn/.test(why.err), "it shows no bars and says it cannot be drawn");

ok(errs.length === 0, `no page errors${errs.length ? ": " + errs.join(" | ") : ""}`);
await b.close();
if (fail.length) {
  console.log(`\n${fail.length} failed`);
  process.exit(1);
}
console.log("\nall passed");
