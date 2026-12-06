/* The List: an aisle on each product, a sort by it, no price-comparison hint,
   and a tap on a line that shows what uses the item and lets you pin a shop. */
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
const names = () => p.$$eval("[data-first] .ticket .name", (n) => n.map((e) => e.textContent.replace(/\s+/g, " ").trim()));

const data = JSON.parse(readFileSync(FIXTURE, "utf8"));
await p.goto(`${BASE}/index.html`);
await booted();
await p.evaluate(async (json) => {
  const s = await import("./lib/store.js");
  await s.saveDb(s.migrate(JSON.parse(json)), true);
}, JSON.stringify(data));
await p.reload();
await booted();
await p.waitForTimeout(300);

ok((await p.$$eval(".ticket .meta.save", (n) => n.filter((e) => /more a portion|cheapest of/.test(e.textContent)).length)) === 0,
  "no 'is more a portion' hint on any line");

// give the first shop's lines aisles in the reverse of their name order
const mark = () => p.evaluate(() => { document.querySelector(".group")?.setAttribute("data-first", "1"); });
await mark();
const shop = await p.$eval("[data-first] .gname", (e) => e.textContent.trim());
const lines = await p.$$eval("[data-first] .ticket .tap", (n) => n.map((e) => [e.dataset.id, e.dataset.product]));
ok(lines.length >= 2, `the first shop (${shop}) has lines to sort`);
await p.evaluate(async ([ls]) => {
  const s = await import("./lib/store.js");
  const d = await s.loadDb();
  ls.forEach(([id, pid], i) => {
    const ing = d.ingredients.find((x) => x.id === id);
    ing.products = ing.products.map((q) => (q.id === pid ? { ...q, aisle: String(ls.length * 2 - i * 2) } : q));
    ing.updatedAt = new Date().toISOString();
  });
  await s.saveDb(d, true);
}, [lines]);
await p.reload(); await booted(); await p.waitForTimeout(300); await mark();
ok(/aisle \d+/.test(await p.$eval("[data-first] .ticket", (e) => e.textContent)), "a line shows its aisle");
const before = await names();
await p.click('[data-act="setListSort"][data-sort="aisle"]');
await p.waitForTimeout(300); await mark();
const after = await names();
ok(JSON.stringify(after) === JSON.stringify([...before].reverse()), `by aisle reverses the order here (${before.join(", ")} -> ${after.join(", ")})`);
await p.click('[data-act="setListSort"][data-sort="shop"]');

console.log("\n--- tapping a line ---");
const [id] = lines[0];
await p.click(`.ticket .tap[data-id="${id}"]`);
await p.waitForSelector(".sheet");
const sheet = () => p.$eval(".sheet", (e) => e.textContent.replace(/\s+/g, " "));
ok(/Buy it from/.test(await sheet()) && /cheapest/.test(await sheet()), "the sheet says where it is bought, and that it is the cheapest");
ok(/On the plan|Also in|No meal uses it/.test(await sheet()), "and which meals use it");

// pin it by hand, then it reads as pinned
await p.click(`.sheet [data-act="pinProduct"][data-id="${id}"]`);
await p.waitForTimeout(300);
ok((await db()).ingredients.find((i) => i.id === id).preferredProductId !== "", "tapping a shop pins that product");
ok(/Pinned/.test(await sheet()), "and the sheet says pinned");
await p.click(".sheet >> text=Done");
await p.waitForTimeout(200);
ok(/pinned/.test(await p.$eval(`.ticket .tap[data-id="${id}"]`, (e) => e.textContent)), "the line carries a pinned tag");

console.log("page errors:", errs.length ? errs : "none");
if (errs.length) fail.push("page errors");
await b.close();
console.log(fail.length ? `\n${fail.length} FAILED` : "\nall passed");
process.exit(fail.length ? 1 : 0);
