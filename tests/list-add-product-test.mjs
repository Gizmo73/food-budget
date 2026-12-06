/* Adding by hand an item that is bought as several products: each product is
   its own row, so the one you tap is the one that goes on the list, not
   whichever is cheapest. */
import { browser, BASE } from "./browser.mjs";
import { readFileSync } from "fs";
const FIXTURE = new URL("./fixtures/sample-list.json", import.meta.url).pathname;

const b = await browser();
const ctx = await b.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
const fail = []; const ok = (c, m) => { console.log((c ? "PASS  " : "FAIL  ") + m); if (!c) fail.push(m); };
const booted = () => p.waitForFunction(() => document.getElementById("app")?.dataset.booted === "1", null, { timeout: 15000 });
const db = () => p.evaluate(async () => (await import("./lib/store.js")).loadDb());
const results = () => p.$$eval("#add-live .pickrow .shop", (n) => n.map((e) => e.textContent.replace(/\s+/g, " ").trim()));

const data = JSON.parse(readFileSync(FIXTURE, "utf8"));
const base = data.ingredients.find((i) => i.id === "potatoes");
const mk = (id, name, price) => ({ ...base.products[0], id, name, pricePerPack: price, extraPacks: 0 });
base.products = [mk("pot-cheap", "Basic spuds", 1), mk("pot-posh", "Maris Piper", 3)];
base.extraPacks = 0;

await p.goto(`${BASE}/index.html`);
await booted();
await p.evaluate(async (json) => {
  const s = await import("./lib/store.js");
  await s.saveDb(s.migrate(JSON.parse(json)), true);
}, JSON.stringify(data));
await p.reload();
await booted();
await p.waitForTimeout(300);

await p.click('[data-act="openAdd"]');
await p.fill('[data-act="setAddQuery"]', "potatoes");
await p.waitForTimeout(150);
const rows = await results();
ok(rows.some((r) => /Basic spuds/.test(r)) && rows.some((r) => /Maris Piper/.test(r)), `each product has a row (${JSON.stringify(rows)})`);

await p.click('#add-live [data-act="addFromSheet"][data-product="pot-posh"]');
await p.waitForTimeout(300);
let pot = (await db()).ingredients.find((i) => i.id === "potatoes");
const by = (id) => pot.products.find((x) => x.id === id);
ok(by("pot-posh").extraPacks === 1, "the one tapped is on the list");
ok(!by("pot-cheap").extraPacks && !pot.extraPacks, "and the cheapest is not");

await p.click('#add-live [data-act="lessExtra"][data-product="pot-posh"]');
await p.waitForTimeout(300);
pot = (await db()).ingredients.find((i) => i.id === "potatoes");
ok(!by("pot-posh").extraPacks, "the minus takes it back off that product");

console.log("page errors:", errs.length ? errs : "none");
if (errs.length) fail.push("page errors");
await b.close();
console.log(fail.length ? `\n${fail.length} FAILED` : "\nall passed");
process.exit(fail.length ? 1 : 0);
