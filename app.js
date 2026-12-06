/* Weekly Shop.
   No framework and no build step, so this file can be edited on a phone and
   pushed straight to Pages. Rendering is a full innerHTML rebuild; inputs are
   uncontrolled and commit on "change" (blur or Enter), so a rebuild never
   interrupts typing. The camera overlay lives outside the render tree because
   a rebuild would kill the video stream. */

import {
  loadDb, saveDb, loadSettings, saveSettings, seed, migrate, newIngredient,
  resolveLine, resolveProduct, norm, uid, uniqueId, canonicalStore, storeNames,
  cleanOffer, mergeSnapshots, makeInvite, readInvite, newProduct, productKey,
  findProductByBarcode, findByBarcode, findAllByBarcode, copyToShop, moveProduct,
  tidyProductName, markDeleted, shiftPlan, daysBetween, SLOTS, PLAN_DAYS,
} from "./lib/store.js";
import {
  computeShopping, mealCost, portionCost, packCost, activeOffer,
  offerLabel, offerExpired, offerMeaning, groupByStore, searchItems,
  ukTime, ago, money, today, localDay, now, dayOf, isEarlierDay, daysSince, STALE_DAYS,
  stockPortions, packPortions, productStock,
  productsOf, productById, chooseProduct, isPinned, productPortionCost, mealStock,
  NUTRIENTS, PER100, emptyNutrition, addNutrition, hasNutrition, gramsPerPortion,
  labelToPer100, labelSizing,
  portionsPer, productNutrition, itemPortions, itemProduct, itemIsGrams,
  neededPortions, dayOverride, planItems, dayExtras, fuzzyScore,
} from "./lib/calc.js";
import { startScan, QR_FORMATS } from "./lib/scan.js";
import { qrSvg } from "./lib/qr.js";
import { barcodeFor, barcodeSvg } from "./lib/barcode.js";
import { readReceipt, readNutrition, providerName } from "./lib/vision.js";
import { lookupBarcode } from "./lib/foodfacts.js";
import { pull, push } from "./lib/sync.js";
import { note, entries as logEntries, clearLog, logText } from "./lib/log.js";

/* One week, Saturday to Friday, plus the Saturday after it: the day Friday's
   leftovers get eaten. The plan is still stored as fourteen days so an older copy
   of the app merges with it, but only these are shown. */
const WEEK = 7;
const SHOWN = WEEK + 1;
const root = document.getElementById("app");

const state = {
  db: null, settings: null, tab: "list", sheet: null, flash: null,
  calc: null, reveal: null, query: "", incoming: null,
  // a question asked over whatever is open, and the undo offered after a routine action
  dialog: null, toast: null,
  // a stored barcode drawn full screen for a till to scan, over whatever is open
  showCode: null,
  /* The day being moved, and whether the days that have gone are unfolded. */
  swapFrom: null, showPast: false,
};

/* ------------------------------- theming ------------------------------- */

function applyTheme(choice) {
  const wanted =
    choice === "system"
      ? window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : choice;
  document.documentElement.dataset.theme = wanted;
  // mirrored into localStorage purely so index.html can set it before first paint
  try {
    localStorage.setItem("fs-theme", choice);
  } catch (err) {
    /* storage can be blocked; the theme still applies for this session */
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", wanted === "dark" ? "#161826" : "#f3f5fe");
}

/* The colours offered. Not a free-for-all: every one of these has been checked
   for legible black or white text on top, because the accent is a background
   as often as it is a stroke. A custom colour is still allowed below, and gets
   the same check rather than being trusted. */
const ACCENTS = [
  { hex: "", name: "Nocturne blurple" },
  { hex: "#6f9bf0", name: "Blue" },
  { hex: "#2fb3a4", name: "Teal" },
  { hex: "#4fb246", name: "Green" },
  { hex: "#dba31d", name: "Amber" },
  { hex: "#e4653c", name: "Terracotta" },
  { hex: "#e25a93", name: "Pink" },
];

const HEX = /^#[0-9a-f]{6}$/i;

/* Relative luminance, the WCAG definition. Used to decide whether writing on
   the accent should be dark or light, which is not a thing to judge by eye:
   the yellow needs black on it and the violet needs white, and picking wrong
   makes every solid button unreadable. */
function luminance(hex) {
  const parts = [1, 3, 5].map((at) => {
    const v = parseInt(hex.slice(at, at + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2];
}

const onAccent = (hex) => (luminance(hex) > 0.42 ? "#161826" : "#f3f5fe");

function applyAccent(hex) {
  const el = document.documentElement.style;
  if (!HEX.test(hex || "")) {
    // back to whatever the stylesheet says, which differs by theme
    el.removeProperty("--accent");
    el.removeProperty("--on-accent");
  } else {
    el.setProperty("--accent", hex);
    el.setProperty("--on-accent", onAccent(hex));
  }
  // same reason as the theme: so it is right before the first paint, not after
  try {
    localStorage.setItem("fs-accent", hex || "");
  } catch (err) {
    /* storage can be blocked; the colour still applies for this session */
  }
}

/* Safari on iOS has ignored user-scalable=no since iOS 10, so the meta tag
   alone leaves pinch zoom live. Zooming out then shrinks the app inside a
   blank page it can never scroll back from, which reads as a broken layout.
   These are the only events that offer a way to refuse it. */
for (const ev of ["gesturestart", "gesturechange", "gestureend"]) {
  document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
}

/* Which copy of the app is running, asked of the service worker rather than
   baked into a constant, so it cannot be out of date by construction. This is
   what turns "I do not think the update came through" into something you can
   read off the screen. */
const build = { version: "", checking: false };

function askVersion() {
  const sw = navigator.serviceWorker;
  if (!sw || !sw.controller) return;
  sw.controller.postMessage("version");
}

if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (!e.data || !e.data.version || e.data.version === build.version) return;
    build.version = e.data.version;
    if (state.sheet && state.sheet.kind === "settings") draw();
  });
  navigator.serviceWorker.ready.then(askVersion).catch(() => {});
}

/* Installing to the home screen. The browser only fires beforeinstallprompt
   when it decides the app is installable, and the event is the only handle on
   its own prompt, so it is caught and kept for a button the user can press at a
   moment of their choosing rather than the browser's. Redraw the settings
   sheet if it is open, so the row appears or vanishes as the state changes. */
const install = { prompt: null };

const standalone = () =>
  window.matchMedia && window.matchMedia("(display-mode: standalone)").matches ||
  window.navigator.standalone === true;

/* Safari on iOS has no beforeinstallprompt and no programmatic install, so the
   only honest thing to offer there is the manual route. */
const iOS = /iP(hone|ad|od)/.test(navigator.platform || "") ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  install.prompt = e;
  if (state.sheet && state.sheet.kind === "settings") draw();
});

window.addEventListener("appinstalled", () => {
  install.prompt = null;
  if (state.sheet && state.sheet.kind === "settings") draw();
});

/* Whatever the app did not catch. These are the ones worth having most,
   since by definition nothing else knew about them. */
window.addEventListener("error", (e) => {
  if (e && e.message) note("Unhandled error", e.message);
});
window.addEventListener("unhandledrejection", (e) => {
  note("Unhandled failure", (e && e.reason && e.reason.message) || String((e && e.reason) || ""));
});

if (window.matchMedia) {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (state.settings && state.settings.theme === "system") applyTheme("system");
  });
}

/* Unsaved means the local copy has moved on since the last successful push. */
function isDirty() {
  if (!state.db || !state.settings) return false;
  if (!state.settings.owner || !state.settings.token) return false;
  return (state.db.updatedAt || "") > (state.settings.lastPush || "");
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const trim2 = (n) => String(Math.round(n * 100) / 100);

/* A stamp is either a receipt's day or an edit's minute. Showing "01 Aug,
   01:00" for a receipt would be inventing a time it never had. */
const stampText = (iso) => (String(iso).length > 10 ? ukTime(iso) : dayOf(iso));

function titleise(raw) {
  return String(raw)
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ")
    .slice(0, 30) || "New item";
}

/* ------------------------------ state plumbing ------------------------- */

let saveTimer = null;

function commit(mutator) {
  mutator(state.db);
  state.db.updatedAt = new Date().toISOString();
  /* The first edit means this is a real list now, not the demo one every
     install opens on. A merge uses that to tell "they have a list of their
     own" from "they have not started yet", and joining should not push a
     stranger's demo items onto somebody else's shopping. */
  state.db.demo = false;
  clearTimeout(saveTimer);
  // a failed write is shown, since typing on into something that is not saving is found out too late
  saveTimer = setTimeout(
    () =>
      saveDb(state.db).catch((err) => {
        note("Could not save your changes", err);
        flash("err", `Not saved: ${err.message}. Take a backup from Settings before closing the app.`);
      }),
    300
  );
  draw();
}

function setSheet(sheet) {
  state.sheet = sheet;
  draw();
}

function flash(kind, text) {
  state.flash = { kind, text };
  draw();
}

/* Questions are asked in the app, not by the browser: a native box shows the
   page address, breaks the look, and some browsers stop showing it after a few.
   These resolve to the answer, so an action reads straight down. A confirmation
   is for what cannot be taken back and says what will go; anything routine gets
   an undo toast instead, since people learn to click through a question they
   are asked every time. */
function openDialog(spec) {
  return new Promise((resolve) => {
    state.dialog = { ...spec, resolve };
    draw();
  });
}

// resolves true or false
const confirmDialog = ({ title, text = "", ok = "Delete", danger = true, cancel = "Cancel" }) =>
  openDialog({ title, text, ok, danger, cancel });

// resolves the typed text, or null if it was cancelled
const askDialog = ({ title, label, value = "", placeholder = "", ok = "Save", type = "text" }) =>
  openDialog({ title, input: { label, value, placeholder, type }, ok, danger: false, cancel: "Cancel" });

function closeDialog(answer) {
  const d = state.dialog;
  if (!d) return;
  state.dialog = null;
  draw();
  d.resolve(answer);
}

const dialogNo = () => closeDialog(state.dialog && state.dialog.input ? null : false);
const dialogYes = () => closeDialog(state.dialog && state.dialog.input ? state.dialog.input.value : true);

/* Choosing from a list is one control everywhere: a search box over the rows and
   a tap on the one wanted, in a layer above whatever is open. It resolves to the
   id picked, "" for the row that means none or any, or null if it was dismissed,
   so an action reads straight down like a question does. A short list skips the
   search. No native <select> is left to scroll through a hundred items. */
const PICK_SEARCH_FROM = 8;

function openPicker(spec) {
  return new Promise((resolve) => {
    state.picker = { query: "", ...spec, resolve };
    draw();
  });
}

function closePicker(answer) {
  const p = state.picker;
  if (!p) return;
  state.picker = null;
  draw();
  p.resolve(answer);
}

// lead rows are the ways out that are not one of your items, such as "ignore" or "something new"
const pickItem = ({ current = "", title = "Choose an item", lead = [], exclude = "" } = {}) =>
  openPicker({ kind: "item", title, current, lead, exclude });
const pickMeal = ({ current = "", title = "Choose a meal" } = {}) =>
  openPicker({ kind: "meal", title, current, none: "Nothing" });
// options are { id, name, detail } and the first may be the "any" row, whose id is ""
const pickOne = ({ options, current = "", title }) => openPicker({ kind: "list", title, current, options });

function pickerRows(p) {
  const q = (p.query || "").trim();
  const ranked = (list, text) =>
    q
      ? list
          .map((x) => ({ x, score: fuzzyScore(q, text(x)) }))
          .filter((r) => r.score > 0.12)
          .sort((a, b) => b.score - a.score)
          .map((r) => r.x)
      : list;

  if (p.kind === "item") {
    const mine = (q ? searchItems(q, state.db.ingredients) : ingredientsAZ()).filter((ing) => ing.id !== p.exclude);
    return (p.lead || []).concat(
      mine.map((ing) => {
        const c = chooseProduct(ing);
        return {
          id: ing.id,
          name: ing.name,
          detail: c ? `${c.store || "No shop yet"} · £${money(c.pricePerPack)} a pack` : "Nothing to buy yet",
        };
      })
    );
  }
  if (p.kind === "meal") {
    const meals = state.db.meals.slice().sort((a, b) => a.name.localeCompare(b.name));
    const byId = Object.fromEntries(state.db.ingredients.map((i) => [i.id, i]));
    return [{ id: "", name: p.none, detail: "" }].concat(
      ranked(meals, (m) => m.name).map((m) => ({
        id: m.id,
        name: m.name,
        detail: `£${money(mealCost(m, byId))} a serving`,
      }))
    );
  }
  return ranked(p.options, (o) => o.name);
}

// the part that follows the typing, redrawn alone so the keyboard stays up
function pickerLive(p) {
  const rows = pickerRows(p);
  if (!rows.length) return `<p class="muted">Nothing matches &ldquo;${esc((p.query || "").trim())}&rdquo;.</p>`;
  return rows
    .map(
      (r) => `<button class="pickrow subcard${r.id === p.current ? " on" : ""}" data-act="pickChoose"
        data-value="${esc(r.id)}"><span class="shop">${esc(r.name)}</span>${
        r.detail ? `<span class="detail">${esc(r.detail)}</span>` : ""
      }</button>`
    )
    .join("");
}

function viewPicker() {
  const p = state.picker;
  if (!p) return "";
  const searchable = p.kind !== "list" || p.options.length >= PICK_SEARCH_FROM;
  return `<div class="scrim pickscrim" data-pickdismiss="1"><div class="sheet picker${searchable ? "" : " short"}" role="dialog" aria-modal="true" aria-labelledby="picker-title">
    <div class="row mb-12"><h2 id="picker-title" class="grow">${esc(p.title)}</h2>
      <button class="btn small ghost" data-act="pickCancel">Cancel</button></div>
    ${
      searchable
        ? `<div class="search"><span class="mag">&#9906;</span>
            <input class="inp" type="search" value="${esc(p.query)}" placeholder="Search" data-act="setPickerQuery"
              data-field="name" autocomplete="off" aria-label="Search"></div>`
        : ""
    }
    <div class="pickrows" id="picker-live">${pickerLive(p)}</div>
  </div></div>`;
}

// a field that opens the picker
const pickBtn = (text, attrs, label = "") =>
  `<button class="inp pickbtn" ${attrs}${label ? ` aria-label="${esc(label)}"` : ""}><span>${esc(text)}</span><i class="ph ph-caret-down"></i></button>`;

/* The undo offered after something routine. The closure puts things back the
   way they were, and the toast goes by itself so it never piles up. */
let toastTimer = null;
function toast(text, undo = null) {
  const id = (state.toast ? state.toast.id : 0) + 1;
  state.toast = { id, text, undo };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (state.toast && state.toast.id === id) {
      state.toast = null;
      draw();
    }
  }, 7000);
  draw();
}

/* Offer to photograph the label, but only where there is something to gain:
   nutrition that is not filled in, on a product that has just been scanned.
   Asking about something already recorded would train you to dismiss it. */
function askForLabel(id, productId) {
  const product = productOf(id, productId);
  if (!product || hasNutrition(product)) return;
  /* A barcode is a free lookup before it is a photograph. Only when that
     comes back empty is the camera worth asking for. */
  if ((product.barcodes || []).length) lookupLabel(id, productId, true);
  else setSheet({ kind: "labelAsk", id, productId });
}

/* The same sheet a photographed label fills, filled from Open Food Facts.
   Asked after a scan, a miss quietly becomes the offer to photograph it;
   asked by hand, it says so and offers the camera. */
async function lookupLabel(id, productId, afterScan = false) {
  const product = productOf(id, productId);
  if (!product) return;
  const ticket = {};
  setSheet({ kind: "label", id, productId, busy: true, lookup: true, ticket, err: "" });
  let out = null;
  for (const code of product.barcodes || []) {
    out = await lookupBarcode(code);
    if (out) break;
  }
  // closed, or replaced by something else, while the lookup was out
  if (!state.sheet || state.sheet.ticket !== ticket) return;

  const read = out && labelToPer100(out);
  if (!read) {
    if (afterScan) setSheet({ kind: "labelAsk", id, productId, missed: true });
    else setSheet({ kind: "label", id, productId, busy: false, err: "Open Food Facts has no nutrition for this barcode. A photo of the label will do it." });
    return;
  }
  setSheet({
    kind: "label",
    id,
    productId,
    busy: false,
    err: "",
    out,
    values: read.values,
    why: "Open Food Facts, which shoppers fill in, so check it against the pack",
    warn: !!read.warn,
    sizing: labelSizing(out, productOf(id, productId)),
  });
}

/* A second key quietly doing the work is worth knowing about, or the first
   one could be dead for months before anybody noticed. */
function saidFallback(out) {
  if (out && out.fellBackFrom) {
    toast(`${providerName(out.fellBackFrom)} could not read it, so ${providerName(out.via)} did.`);
  }
}

/* Which of an ingredient's products is unfolded. It lives on the open sheet so
   it forgets itself when you close the ingredient, and these two are set just
   before a commit, whose redraw shows the result. Adding or copying something
   opens it, because a new product is blank and a blank collapsed header says
   nothing at all; removing one forgets the choice so the default takes over. */
function showProduct(id) {
  if (state.sheet && state.sheet.kind === "item") state.sheet = { ...state.sheet, openProduct: id };
}

function forgetOpenProduct() {
  if (!state.sheet || state.sheet.kind !== "item") return;
  const { openProduct, ...rest } = state.sheet;
  state.sheet = rest;
}

/* Every edit to a meal stamps it, and every edit to the plan stamps the plan.
   Without their own stamps there was nothing for a merge to compare: a meal
   held by both phones always kept the local copy, so a meal you rewrote never
   reached the other person, and the plan was decided by whichever database
   had been saved last, which any unrelated price edit was enough to change. */
function editMeal(db, id, change) {
  const meal = db.meals.find((m) => m.id === id);
  if (!meal) return;
  change(meal);
  meal.updatedAt = new Date().toISOString();
}

function touchPlan(db) {
  db.planUpdatedAt = new Date().toISOString();
}

const ingredient = (id) => state.db.ingredients.find((i) => i.id === id);

/* Every list you pick an ingredient from, in the order you would look for one.
   The stored order is whatever things happened to be added in, which is fine
   for a database and useless for a dropdown of forty. */
const ingredientsAZ = () =>
  state.db.ingredients.slice().sort((a, b) => (a.name || "").localeCompare(b.name || ""));

/* A shop in progress, kept on this phone and not shared: what has gone in the
   trolley so far. Ticking a line turns its packs into stock, which shrinks the
   list, so this is what keeps the cost of the shop in view while it happens. */
const shopping = () => state.settings.shopping || null;
const trolleyTotal = (sh) => (sh ? sh.trolley.reduce((sum, t) => sum + (Number(t.cost) || 0), 0) : 0);
async function setShopping(next) {
  state.settings = { ...state.settings, shopping: next };
  await saveSettings(state.settings);
  draw();
}

const isShut = (which, name) => (state.settings[which] || []).includes(name);

/* A new item is useless if you cannot see it. Expand its store group, open it,
   and scroll it into view, otherwise a collapsed group swallows it silently. */
async function revealItem(id) {
  const ing = state.db.ingredients.find((i) => i.id === id);
  const chosen = ing ? chooseProduct(ing) : null;
  const store = (chosen && chosen.store) || "Unassigned";
  const shut = state.settings.collapsedItems || [];
  if (shut.some((n) => n.toLowerCase() === store.toLowerCase())) {
    state.settings = {
      ...state.settings,
      collapsedItems: shut.filter((n) => n.toLowerCase() !== store.toLowerCase()),
    };
    await saveSettings(state.settings);
  }
  state.tab = "items";
  state.reveal = id;
  setSheet({ kind: "item", id });
}

async function toggleShut(which, name) {
  const list = state.settings[which] || [];
  const next = list.includes(name) ? list.filter((n) => n !== name) : [...list, name];
  state.settings = { ...state.settings, [which]: next };
  await saveSettings(state.settings);
  draw();
}

/* Every edit made by hand lands here, so this is the one place that has to
   record when it happened. A receipt writes its own stamp instead, because
   what matters there is the day the receipt was printed. */
function patchIngredient(id, changes) {
  commit((db) => {
    const i = db.ingredients.findIndex((x) => x.id === id);
    if (i >= 0) db.ingredients[i] = { ...db.ingredients[i], updatedAt: now(), ...changes };
  });
}

/* A product's id is built from its name and shop, so that two devices agree
   without talking. Renaming either therefore has to move the id, and carry the
   pin and any meal that named it along with it. */
function renameProduct(ing, product, changes) {
  const name = changes.name !== undefined ? changes.name : product.name;
  const store = changes.store !== undefined ? changes.store : product.store;
  const nextId = productKey(name, store);

  if (nextId !== product.id && productsOf(ing).some((p) => p.id === nextId)) {
    flash("err", `${ing.name} already has one called that. Edit that one, or remove it first.`);
    draw();
    return;
  }

  /* A product's id is made from its name and its shop, so both of those are
     renames. The editor you are typing in has to follow it, or setting a shop
     folds the editor shut under your hands. */
  if (state.sheet && state.sheet.kind === "item" && state.sheet.openProduct === product.id) {
    showProduct(nextId);
  }

  commit((db) => {
    const i = db.ingredients.findIndex((x) => x.id === ing.id);
    if (i < 0) return;
    const was = db.ingredients[i];
    db.ingredients[i] = {
      ...was,
      updatedAt: now(),
      preferredProductId: was.preferredProductId === product.id ? nextId : was.preferredProductId,
      products: (was.products || []).map((p) =>
        p.id === product.id ? { ...p, name, store, id: nextId } : p
      ),
    };
    if (nextId !== product.id) {
      const names = (m) =>
        m.items.some((it) => it.ingredientId === ing.id && it.productId === product.id);
      db.meals = db.meals.map((m) =>
        names(m)
          ? {
              ...m,
              // the meal now names a different id, which is an edit like any other
              updatedAt: now(),
              items: m.items.map((it) =>
                it.ingredientId === ing.id && it.productId === product.id
                  ? { ...it, productId: nextId }
                  : it
              ),
            }
          : m
      );
    }
  });
}

/* Edit one line of a meal. The mutator is handed the line and the ingredient
   it points at, since deciding what to change usually means knowing how big a
   portion of that product is. */
function patchMealItem(mealId, index, changes) {
  commit((db) =>
    editMeal(db, mealId, (meal) => {
      const it = meal.items[index];
      if (!it) return;
      const ing = db.ingredients.find((i) => i.id === it.ingredientId) || null;
      Object.assign(it, changes(it, ing) || {});
    })
  );
}

/* Switching a line between portions and grams seeds the empty side from the
   other, so the amount does not vanish. */
function switchBy(it, ing, to) {
  const by = to === "grams" ? "grams" : "portions";
  const changes = { by };
  const per = ing ? gramsPerPortion(itemProduct(ing, it)) : 0;
  if (by === "grams" && !(Number(it.grams) > 0) && per > 0)
    changes.grams = Math.round((Number(it.portions) || 0) * per);
  if (by === "portions" && !(Number(it.portions) > 0) && per > 0)
    changes.portions = Math.round(((Number(it.grams) || 0) / per) * 100) / 100;
  return changes;
}

const mealItemAt = (el) => {
  const meal = state.db.meals.find((m) => m.id === el.dataset.id);
  return (meal && meal.items[Number(el.dataset.i)]) || null;
};

/* Edit one product. The ingredient's own stamp moves too, because changing
   what the Aldi one costs is a change to the ingredient as far as sharing is
   concerned. */
function patchProduct(id, productId, changes) {
  commit((db) => {
    const i = db.ingredients.findIndex((x) => x.id === id);
    if (i < 0) return;
    const ing = db.ingredients[i];
    const products = (ing.products || []).map((p) =>
      p.id === productId ? { ...p, ...changes } : p
    );
    db.ingredients[i] = { ...ing, products, updatedAt: now() };
  });
}

const productOf = (id, productId) => productById(ingredient(id), productId);

/* --------------------------------- views ------------------------------- */

/* Identify a field across a rebuild, so focus and caret survive it. */
function fieldKey(el) {
  if (!el || !el.dataset || !el.dataset.act) return null;
  const d = el.dataset;
  return [d.act, d.id || "", d.field || "", d.i || "", d.key || "", d.which || ""].join("|");
}

/* A rebuild that throws leaves the old screen on display and nothing updating,
   which reads as the app having frozen for no reason. Say what happened
   instead, and record it, since the reason will be gone by the time anybody
   thinks to look. */
function draw() {
  try {
    render();
  } catch (err) {
    note("The screen could not be drawn", err);
    root.dataset.booted = "1";
    root.innerHTML =
      `<div class="wrap"><div class="err"><strong>Something went wrong drawing this screen.</strong><br>` +
      `${esc(err && err.message ? err.message : String(err))}</div>` +
      `<p class="muted">Your data is untouched. Settings holds a record of this, and a backup.</p>` +
      `<button class="btn tonal wide" data-act="openSettings">Open settings</button></div>`;
  }
}

function render() {
  state.calc = computeShopping(state.db);
  state.drawnDay = today();
  const sheetScroll = document.querySelector(".sheet") ? document.querySelector(".sheet").scrollTop : null;
  const pageScroll = window.scrollY;

  // A rebuild replaces every node, so remember where the cursor was.
  // Without this, tabbing from one number field to the next loses focus.
  const active = document.activeElement;
  const focusKey = active && root.contains(active) ? fieldKey(active) : null;
  let selStart = null;
  let selEnd = null;
  if (focusKey) {
    try {
      selStart = active.selectionStart;
      selEnd = active.selectionEnd;
    } catch (err) {
      /* number and date inputs refuse selection access in some browsers */
    }
  }

  /* An edit can move the card you are working on: giving a product a shop
     files its item under a different heading. Restoring the old pixel offset
     then leaves you staring at whatever slid into that spot, which is the
     clunky part. Remember where the open card sits on screen instead. */
  const openId = state.sheet && state.sheet.kind === "item" ? state.sheet.id : null;
  const openCard = openId ? root.querySelector(`[data-scroll="${openId}"]`) : null;
  const anchorWas = openCard ? openCard.getBoundingClientRect().top : null;

  root.classList.toggle("has-pin", state.tab === "list");
  root.innerHTML = [
    viewMasthead(),
    `<div class="wrap">`,
    state.flash ? `<div class="${state.flash.kind === "err" ? "err" : "ok"}">${esc(state.flash.text)}</div>` : "",
    ({ list: viewList, plan: viewPlan, meals: viewMeals, items: viewItems }[
      state.tab
    ] || viewList)(),
    `</div>`,
    state.tab === "list" ? viewPinbar() : "",
    viewTabs(),
    viewSheet(),
    viewToast(),
    viewShowCode(),
    viewPicker(),
    viewDialog(),
  ].join("");

  /* Textareas do not grow themselves, and a rebuild throws away any height
     set last time, so every written line is re-sized to its own text before
     the scroll below is measured against it. */
  for (const t of root.querySelectorAll("textarea.jot")) fitJot(t);

  root.dataset.booted = "1";
  window.scrollTo(0, pageScroll);

  /* Put the card back under your thumb, wherever the rebuild moved it to.
     Twice, because the first correction can be cut short: restoring the old
     offset on a page that has become shorter clamps at the bottom, and the
     move then starts from somewhere other than where it was measured. */
  if (anchorWas !== null) {
    for (let i = 0; i < 2; i++) {
      const now = root.querySelector(`[data-scroll="${openId}"]`);
      if (!now) break;
      const off = now.getBoundingClientRect().top - anchorWas;
      if (Math.abs(off) < 1) break;
      window.scrollBy(0, off);
    }
  }
  if (sheetScroll !== null) {
    const s = document.querySelector(".sheet");
    if (s) s.scrollTop = sheetScroll;
  }

  // a question's box takes the cursor once, and the button that opened it must not take it back
  const dialogBox = state.dialog && state.dialog.input ? root.querySelector(".dialog input") : null;
  const dialogFresh = !!dialogBox && !state.dialog.focused;
  if (dialogFresh) {
    state.dialog.focused = true;
    dialogBox.focus();
    dialogBox.select();
  }

  // the picker's search takes the cursor once, on opening
  const pickBox = state.picker ? root.querySelector(".picker input") : null;
  const pickFresh = !!pickBox && !state.picker.focused;
  if (pickFresh) {
    state.picker.focused = true;
    pickBox.focus();
  }

  if (state.reveal) {
    const card = root.querySelector(`[data-scroll="${state.reveal}"]`);
    if (card) {
      if (card.scrollIntoView) card.scrollIntoView({ block: "center" });
      const nameField = card.querySelector('[data-field="name"]');
      if (nameField) {
        nameField.focus();
        if (nameField.select) nameField.select();
      }
    }
    state.reveal = null;
    return;
  }

  if (focusKey && !dialogFresh && !pickFresh) {
    const again = [...root.querySelectorAll("[data-act]")].find((el) => fieldKey(el) === focusKey);
    if (again) {
      /* preventScroll, or restoring focus drags the page to wherever the
         field ended up and undoes the anchoring just done above. */
      again.focus({ preventScroll: true });
      if (selStart !== null && again.setSelectionRange) {
        try {
          again.setSelectionRange(selStart, selEnd);
        } catch (err) {
          /* not a text-like input */
        }
      }
    }
  }
}

function viewToast() {
  const t = state.toast;
  if (!t) return "";
  return `<div class="toast" role="status"><span class="grow">${esc(t.text)}</span>${
    t.undo ? '<button class="btn small ghost" data-act="undoToast">Undo</button>' : ""
  }</div>`;
}

// the bars on white with the digits under them, as a till sees them
const codeCard = (bc, room) =>
  `<div class="codecard">${barcodeSvg(bc, { ...room, dpr: window.devicePixelRatio || 1 })}
    <p class="codedigits">${esc(bc.text)}</p></div>`;

/* A stored barcode, big enough for a till's scanner and on white even in the
   dark theme. It is a layer rather than a sheet so that closing it leaves the
   item open where it was. Redrawn on a resize, so the bars are always sized
   to the screen they are on. */
function viewShowCode() {
  const s = state.showCode;
  if (!s) return "";
  const bc = barcodeFor(s.code);
  // the scrim and the card each leave 16px a side, and the words around the bars take about 230px of height
  const wide = Math.min(window.innerWidth || 390, 560) - 64;
  const tall = (window.innerHeight || 820) - 230;
  return `<div class="scrim codescrim" data-codedismiss="1"><div class="codeshow" role="dialog" aria-modal="true" aria-labelledby="code-title">
    <div class="row gap-8 mb-12"><h2 id="code-title" class="grow">${esc(s.name || "Barcode")}</h2>
      <button class="btn small ghost" data-act="closeCode">Close</button></div>
    ${
      bc
        ? `${codeCard(bc, { width: wide, height: tall })}
           <p class="why mt-12 mb-0">${bc.label}. Turn the brightness up and hold the screen flat to the scanner.</p>`
        : `<div class="err mb-0">${esc(s.code)} has characters a barcode cannot carry, so it cannot be drawn.</div>`
    }
  </div></div>`;
}

function viewDialog() {
  const d = state.dialog;
  if (!d) return "";
  return `<div class="scrim dialogscrim"><div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title">
    <h2 id="dialog-title">${esc(d.title)}</h2>
    ${d.text ? `<p class="muted mt-8">${esc(d.text)}</p>` : ""}
    ${
      d.input
        ? `<label class="field mt-12"><span class="eyebrow">${esc(d.input.label)}</span>
            <input class="inp${d.input.type === "number" ? " mono" : ""}" value="${esc(d.input.value)}"
              placeholder="${esc(d.input.placeholder)}" data-act="setDialogValue" autocomplete="off"
              ${d.input.type === "number" ? 'type="number" inputmode="decimal" step="1" min="0"' : ""}></label>`
        : ""
    }
    <div class="row gap-8 mt-16">
      <button class="btn grow" data-act="dialogNo">${esc(d.cancel || "Cancel")}</button>
      <button class="btn solid grow${d.danger ? " danger" : ""}" data-act="dialogYes">${esc(d.ok)}</button>
    </div>
  </div></div>`;
}

/* The four pages, in the order a swipe moves through them. */
const TAB_ORDER = ["list", "plan", "meals", "items"];
const TABS = {
  list: { label: "List", icon: "list-bullets", title: "Shopping list" },
  plan: { label: "Plan", icon: "calendar-blank", title: "The week" },
  meals: { label: "Meals", icon: "bowl-food", title: "Meals" },
  items: { label: "Items", icon: "cube", title: "Items" },
};

function viewMasthead() {
  const tab = TABS[state.tab] || TABS.list;
  return `<header class="masthead"><div class="row">
    <div class="grow">
      <p class="eyebrow">Weekly Shop</p>
      <h1>${tab.title}</h1>
    </div>
    <button class="btn icon" data-act="openSettings" aria-label="Settings"><i class="ph ph-gear"></i></button>
  </div></header>`;
}

function viewTabs() {
  return `<nav class="tabs">${TAB_ORDER.map(
    (key) =>
      `<button data-act="tab" data-tab="${key}" data-on="${state.tab === key ? 1 : 0}">
        <span class="cnt"><i class="ph ph-${TABS[key].icon}"></i></span>${TABS[key].label}</button>`
  ).join("")}</nav>`;
}

/* ---- list ---- */

function viewList() {
  const c = state.calc;
  const sh = shopping();
  /* When nearly every price is old, a red dot on every line says nothing the
     banner has not already said, so the dots are kept for the exception. */
  const manyStale = c.staleCount > c.lines.length / 2;

  const notes = [];
  if (c.staleCount)
    notes.push(`<div class="warn"><strong>${c.staleCount}</strong> ${
      c.staleCount === 1 ? "price is" : "prices are"
    } over ${STALE_DAYS} days old. Shoot your next receipt to refresh them.</div>`);
  if (c.expiredCount)
    notes.push(`<div class="warn"><strong>${c.expiredCount}</strong> ${
      c.expiredCount === 1 ? "offer has" : "offers have"
    } passed the end date, so full price is being counted.</div>`);
  if (c.problems.length)
    notes.push(`<div class="err">${c.problems
      .map((i) => esc(i.name))
      .join(", ")} ${c.problems.length === 1 ? "is" : "are"} needed by a planned meal but ${
      c.problems.length === 1 ? "has" : "have"
    } no portions per pack, so ${
      c.problems.length === 1 ? "it is" : "they are"
    } missing from this list. Set it to 1 on the Items tab if the pack is not divided into servings.</div>`);

  /* Shops to show: the ones the plan needs something from, then any that carry
     nothing but hand-written lines. A shop with neither has no reason to take
     up room. */
  const jottings = state.db.jottings || [];
  const jotsFor = (name) => jottings.filter((j) => shopKey(j.store) === shopKey(name));
  /* Shops that exist only because something was written on them. Lines with
     no shop yet are not one of these: they have their own group below. */
  const jotShops = [...new Set(jottings.map((j) => j.store))].filter(
    (name) => shopKey(name) && !c.stores.some((st) => shopKey(st.name) === shopKey(name))
  );
  const byAisle = state.settings.listSort === "aisle";
  const groups = [...c.stores, ...jotShops.map((name) => ({ name, lines: [], total: 0 }))].map((g) =>
    byAisle ? { ...g, lines: g.lines.slice().sort(aisleOrder) } : g
  );

  const group = (store) => {
    const shut = isShut("collapsedList", store.name);
    const jots = jotsFor(store.name);
    const count = store.lines.length + jots.length;
    return `<div class="group">
        <button class="grouphead" data-act="toggleStore" data-which="collapsedList" data-store="${esc(store.name)}">
          <span class="chev"><i class="ph ph-caret-${shut ? "right" : "down"}"></i></span>
          <span class="grow">
            <span class="gname">${esc(store.name)}</span>
            <span class="d-block gmeta">${count} item${
      count === 1 ? "" : "s"
    } &middot; £${money(store.total)}</span>
          </span>
        </button>
        ${
          shut
            ? ""
            : `<section class="card">${store.lines.map((l) => ticket(l, !manyStale)).join("")}${jots.map((j) => jotting(j)).join("")}</section>`
        }
      </div>`;
  };

  /* Lines written before you knew where to get them, offered every shop to be
     filed under. Only there while there are some. */
  const loose = jottings.filter((j) => !shopKey(j.store));
  const looseShut = isShut("collapsedList", "\u0000loose");
  const looseGroup = loose.length
    ? `<div class="group">
      <button class="grouphead" data-act="toggleStore" data-which="collapsedList" data-store="&#0;loose">
        <span class="chev"><i class="ph ph-caret-${looseShut ? "right" : "down"}"></i></span>
        <span class="grow">
          <span class="gname">No shop yet</span>
          <span class="d-block gmeta">${loose.length} item${loose.length === 1 ? "" : "s"}</span>
        </span>
      </button>
      ${looseShut ? "" : `<section class="card">${loose.map((j) => jotting(j, listShops())).join("")}</section>`}
    </div>`
    : "";

  const sortToggle = groups.length
    ? `<div class="row mb-8">
        <span class="eyebrow grow">Sort</span>
        <div class="seg">
          <button data-act="setListSort" data-sort="shop" data-on="${byAisle ? 0 : 1}">By shop</button>
          <button data-act="setListSort" data-sort="aisle" data-on="${byAisle ? 1 : 0}">By aisle</button>
        </div>
      </div>`
    : "";

  const body =
    sortToggle +
    (groups.length || loose.length
      ? groups.map(group).join("")
      : `<div class="empty">Nothing to buy yet. Plan meals on the Plan tab, or add something above.</div>`) +
    looseGroup;

  /* The list is for today onward, so say so whenever days have been left out;
     otherwise a shorter list reads as a mistake. */
  const gone = state.db.planStart ? Math.min(c.firstDay, SHOWN) : 0;
  const fromToday = gone
    ? `<p class="muted mb-12">${
        gone >= SHOWN
          ? "The week on the plan has finished, so nothing is left to buy for it. Move on a week from the Plan tab."
          : `Counting from today. The ${gone} earlier day${gone === 1 ? "" : "s"} stay on the Plan but add nothing here.`
      }</p>`
    : "";

  const incoming = state.incoming
    ? `<div class="banner">
         <div class="row">
           <span class="grow"><strong>Changes waiting</strong><br>
             <span class="fs13">${esc(state.incoming.who || "Someone")} saved ${esc(
        ago(state.incoming.at)
      )}.</span></span>
           <button class="btn small" data-act="mergeIncoming">Merge</button>
         </div>
       </div>`
    : "";

  /* When the cupboard was last counted, said quietly. A count from before this
     week began is not one for this week, however recent it is. */
  const lastCount = state.db.ingredients
    .flatMap(productsOf)
    .reduce((latest, p) => ((p.stockCheckedAt || "") > latest ? p.stockCheckedAt : latest), "");
  const weekBegan = state.db.planStart ? `${dayOf(state.db.planStart)}T00:00:00.000Z` : "";
  const checked = !lastCount
    ? "The cupboard has not been checked yet."
    : weekBegan && lastCount < weekBegan
    ? "The cupboard has not been checked for this week yet."
    : `Cupboard checked ${ago(lastCount)}.`;

  return `
    ${incoming}
    <button class="addbar" data-act="openAdd"><i class="ph ph-plus"></i>Add to the list</button>
    <div class="row gap-8 mb-8">
      ${
        sh
          ? '<button class="btn solid grow" data-act="doneShopping">Done shopping</button>'
          : '<button class="btn solid grow" data-act="goShopping">Go shopping</button>'
      }
      <button class="btn tonal grow" data-act="openReceipt">Read a receipt</button>
    </div>
    <p class="muted mb-12">${
      sh
        ? `Shopping since ${esc(ukTime(sh.startedAt, false))}. Tick lines as they go in the trolley.`
        : esc(checked)
    }</p>
    ${notes.join("")}
    ${fromToday}
    <div class="${sh ? "shopping" : ""}">${body}</div>
    <div class="spacer"></div>`;
}

/* The total against the budget, pinned above the tab bar so it never scrolls
   away. In the shop it becomes the trolley against the budget, because ticking
   lines off makes the list shrink and would otherwise hide what the shop is
   costing: the trolley and what is still to get always add up to the shop. */
function viewPinbar() {
  const c = state.calc;
  const cap = Number(state.db.budget) || 0;
  const sh = shopping();
  const trolley = trolleyTotal(sh);
  const all = trolley + c.total;
  const over = cap > 0 && all > cap + 0.004;
  const pct = (n) => (cap > 0 ? Math.min(100, Math.round((n / cap) * 100)) : 0);
  const capButton = `<button class="cap" data-act="editBudget" aria-label="Change the budget">£${money(cap)}<i class="ph ph-pencil-simple"></i></button>`;
  const saves = c.saving > 0.004 ? `offers save £${money(c.saving)}` : "";
  const sub = (
    sh ? [`£${money(c.total)} still to get`, `budget ${capButton}`, saves] : [saves]
  ).filter(Boolean).join(" &middot; ");

  return `<div class="pinbar" role="region" aria-label="Total against the budget">
    <div class="row">
      <div class="grow">${
        sh
          ? `<span class="big num">£${money(trolley)}</span> <span class="muted">in the trolley</span>`
          : `<span class="big num">£${money(c.total)}</span> <span class="muted">of</span> ${capButton}`
      }</div>
      <span class="pinstate${over ? " over" : ""}">${
        over ? `£${money(all - cap)} over` : `£${money(cap - all)} left`
      }</span>
    </div>
    ${sub ? `<div class="muted pinsub">${sub}</div>` : ""}
    <div class="bar two${over ? " over" : ""}"><span class="plan" style="width:${pct(all)}%"></span><span class="got" style="width:${pct(trolley)}%"></span></div>
  </div>`;
}

/* One written line, grown to fit what is in it. */
function fitJot(t) {
  t.style.height = "auto";
  t.style.height = `${t.scrollHeight}px`;
}

/* Shops are compared by name, and a name typed by hand will not always match
   the capitals a receipt shouted. */
const shopKey = (s) => String(s || "").trim().toLowerCase();

/* Every shop the app knows by name, whether something is bought there or only
   written on its list. The first spelling met wins. */
function listShops() {
  const seen = new Map();
  const names = [...storeNames(state.db.ingredients), ...(state.db.jottings || []).map((j) => j.store)];
  for (const name of names) if (shopKey(name) && !seen.has(shopKey(name))) seen.set(shopKey(name), name);
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/* A hand-written line: something with no item behind it, typed onto a shop as
   you think of it. There is no product, no pack count and no price, which is
   exactly why "Got it" only strikes it off instead of putting anything into
   stock the way a real ticket does. */
function jotting(j, shops) {
  /* Written on a shop, it is just a line. Written with no shop yet, it also
     carries the shops it could be filed against, because an unfiled line is
     the one thing on this list that cannot tell you where to go. */
  const chips = shops
    ? `<div class="gap-6 wrap-row mt-8 row">
         <span class="mr-4 muted">Put it in</span>
         ${shops
           .map(
             (n) => `<button class="pill" data-act="fileJotting" data-id="${esc(j.id)}"
               data-store="${esc(n)}">${esc(n)}</button>`
           )
           .join("")}
         <button class="dashed pill" data-act="fileJottingNew"
           data-id="${esc(j.id)}">+ New shop</button>
       </div>`
    : "";
  return `<div class="d-block ticket jotline" data-scroll="${esc(j.id)}">
    <div class="row">
      <textarea class="inp jot grow" rows="1" data-act="setJotting" data-id="${esc(j.id)}"
        data-field="name" spellcheck="false"
        placeholder="Something not on the list">${esc(j.text)}</textarea>
      <button class="btn small ghost" data-act="gotJotting" data-id="${esc(j.id)}">Got it</button>
    </div>
    ${chips}
  </div>`;
}

/* Along a shop in aisle order: numbered aisles first, as numbers, then any
   with a name, then those with none. Same aisle falls back to the item's name. */
function aisleOrder(a, b) {
  const key = (l) => {
    const t = String((l.product && l.product.aisle) || "").trim();
    if (!t) return [2, 0, ""];
    const n = parseFloat(t);
    return Number.isFinite(n) ? [0, n, t] : [1, 0, t.toLowerCase()];
  };
  const [ra, na, ta] = key(a);
  const [rb, nb, tb] = key(b);
  return ra - rb || na - nb || ta.localeCompare(tb) || a.ing.name.localeCompare(b.ing.name);
}

/* Which planned meals (from today on) and which kept meals ask for an item. */
function usesOf(ing) {
  const byMeal = mealsById();
  const uses = (items) => (items || []).some((it) => it.ingredientId === ing.id);
  const start = state.db.planStart;
  const planned = new Map();
  const mark = (label, idx) => {
    if (!planned.has(label)) planned.set(label, []);
    const name = dayName(start, idx);
    if (!planned.get(label).includes(name)) planned.get(label).push(name);
  };
  const first = state.calc ? state.calc.firstDay || 0 : 0;
  (state.db.plan || []).forEach((day, idx) => {
    if (!day || idx < first) return;
    SLOTS.forEach((slot) =>
      [0, 1].forEach((who) => {
        const ov = dayOverride(day, slot.key, who);
        const meal = slotPair(day, slot.key)[who] ? byMeal[slotPair(day, slot.key)[who]] : null;
        const items = ov ? ov.items : meal ? meal.items : null;
        if (uses(items)) mark(ov ? (meal && meal.name) || ov.name || "Loose meal" : meal.name, idx);
      })
    );
    [0, 1].forEach((who) => {
      if (uses(dayExtras(day, who))) mark("Extras", idx);
    });
  });
  const others = state.db.meals.filter((m) => uses(m.items) && !planned.has(m.name)).map((m) => m.name);
  return { planned: [...planned.entries()], others: others.sort((a, b) => a.localeCompare(b)) };
}

/* Tap an item on the list: what needs it, whether it is pinned, and a way to
   buy it somewhere other than the cheapest without going into the plan. */
function sheetListItem(s) {
  const ing = ingredient(s.id);
  if (!ing) return "";
  const products = productsOf(ing);
  const chosen = chooseProduct(ing);
  const pinned = !!(chosen && isPinned(ing, chosen));
  const { planned, others } = usesOf(ing);

  const where = products
    .map((p) => {
      const on = chosen && p.id === chosen.id;
      const pp = portionsPer(p) > 0 ? ` &middot; £${money(productPortionCost(p))} a portion` : "";
      return `<button class="pickrow subcard${on ? " on" : ""}" data-act="pinProduct" data-id="${esc(ing.id)}"
        data-product="${esc(p.id)}"><span class="shop">${esc(p.name || ing.name)}${
        on ? ` <span class="qty">${pinned ? "pinned" : "cheapest"}</span>` : ""
      }</span><span class="detail">${esc(p.store || "No shop yet")} &middot; £${money(p.pricePerPack)} a pack${pp}${
        p.aisle ? ` &middot; aisle ${esc(p.aisle)}` : ""
      }</span></button>`;
    })
    .join("");

  const list = (rows) => `<ul class="uses">${rows.join("")}</ul>`;
  const usedBy =
    planned.length || others.length
      ? `${
          planned.length
            ? `<span class="d-block mt-12 mb-4 eyebrow">On the plan</span>${list(
                planned.map(([name, days]) => `<li>${esc(name)} <span class="muted">&middot; ${esc(days.join(", "))}</span></li>`)
              )}`
            : ""
        }${
          others.length
            ? `<span class="d-block mt-12 mb-4 eyebrow">Also in</span>${list(others.map((n) => `<li>${esc(n)}</li>`))}`
            : ""
        }`
      : `<p class="muted">No meal uses it. It is on the list because it was added by hand.</p>`;

  return shell(
    esc(ing.name),
    pinned ? "Pinned: the list always buys this one." : "The list buys the cheapest.",
    `<span class="d-block mb-4 eyebrow">Buy it from</span>
     ${where}
     ${
       pinned
         ? `<button class="btn small tonal mt-8" data-act="pinProduct" data-id="${esc(ing.id)}"
             data-product="${esc(chosen.id)}">Go back to the cheapest</button>`
         : `<p class="why mt-8">Tap a shop to pin it for this item. Tap it again to unpin.</p>`
     }
     ${usedBy}
     <button class="mt-16 btn tonal wide" data-act="closeSheet">Done</button>`,
    true
  );
}

function ticket(l, dots = true) {
  // the shelf price of one pack, then the offer if there is one. Stock, packs
  // left over and hand-added counts are deliberately not here: the line is
  // what to pick up and what it costs, nothing to reconcile in your head.
  const priced = Number(l.product && l.product.pricePerPack) > 0;
  const detail = [priced ? `£${money(l.product.pricePerPack)} each` : "price to come from the receipt"];
  if (l.offer) detail.push(l.offer);
  if (l.product && l.product.aisle) detail.push(`aisle ${esc(l.product.aisle)}`);

  /* The heading is the ingredient, because that is what the meal asked for.
     The product goes underneath, because that is what you pick off the shelf,
     and the two are different the moment an ingredient has more than one. */
  const product = l.product ? l.product.name : "";
  const named = product && product !== l.ing.name;

  return `<div class="ticket">
    <div class="grow tap" role="button" tabindex="0" data-act="openListItem" data-id="${l.ing.id}"
      data-product="${esc((l.product && l.product.id) || "")}" aria-label="${esc(l.ing.name)}: where it is used, and where to buy it">
      <div class="name trunc">${l.stale && dots ? '<span class="dot"></span>' : ""}${esc(l.ing.name)} <span class="qty">&times; ${l.packs}</span></div>
      ${named ? `<div class="meta">${esc(product)}</div>` : ""}
      <div class="meta">${detail.join(" &middot; ")}</div>
      ${l.saving > 0.004 ? `<div class="meta save">saves £${money(l.saving)}</div>` : ""}
      ${
        l.only && l.needed > 0
          ? `<div class="meta">this one only, asked for by name</div>`
          : l.only
          ? `<div class="meta">this one only, added by hand</div>`
          : isPinned(l.ing, l.product)
          ? `<div class="meta">pinned</div>`
          : ""
      }
    </div>
    <div class="ta-r">
      <div class="price">£${money(l.cost)}</div>
      <div class="gap-4 mt-4 jc-end row">
        ${
          l.extra
            ? `<button class="btn small ghost" data-act="clearExtra" data-id="${l.ing.id}"
                data-product="${esc((l.product && l.product.id) || "")}" title="Remove the hand-added packs">&times;</button>`
            : ""
        }
        <button class="btn small ghost" data-act="bought" data-id="${l.ing.id}"
          data-product="${esc((l.product && l.product.id) || "")}" data-packs="${l.packs}" data-cost="${l.cost}">Got it</button>
      </div>
    </div>
  </div>`;
}

/* ---- plan ---- */

/* Day names come from the start date, so the week says what day it begins on. */
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function planDate(start, index) {
  if (!start) return null;
  const t = new Date(`${dayOf(start)}T12:00:00`).getTime();
  if (!Number.isFinite(t)) return null;
  // midday, so British Summer Time cannot roll a date backwards
  return new Date(t + index * 86400000);
}

const dateText = (d, opts) => (d ? d.toLocaleDateString("en-GB", opts) : "");
const shortDate = (d) => dateText(d, { day: "numeric", month: "short" });
const longDate = (d) => dateText(d, { day: "numeric", month: "long" });
const dayName = (start, idx) => {
  const d = planDate(start, idx);
  return d ? WEEKDAYS[d.getDay()] : `Day ${idx + 1}`;
};

const mealsById = () => Object.fromEntries(state.db.meals.map((m) => [m.id, m]));

const slotPair = (day, key) => (day && Array.isArray(day[key]) ? day[key] : [null, null]);

/* A slot reads as one choice for both of you when you have the same meal in it
   and have either changed nothing or changed it the same way. Then it is shown
   once, and edited for both at a time. */
function sameCell(day, key) {
  const pair = slotPair(day, key);
  if (pair[0] !== pair[1]) return false;
  const a = dayOverride(day, key, 0);
  const b = dayOverride(day, key, 1);
  if (!a && !b) return true;
  return !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
}

// which people a control in the day sheet acts on: both, or the one it names
const bothOf = (el) => (el.dataset.both === "1" ? [0, 1] : [Number(el.dataset.which) || 0]);

/* What to show for one cell on the plan grid: the name of the meal (or the
   loose edit standing in for it), and whether it was edited just for this day.
   A loose edit with a base meal shows the base name so the grid reads the same
   whether or not you have tweaked it; the ✎ is what tells them apart. */
function cellSummary(day, slot, who, byMeal) {
  const ov = dayOverride(day, slot, who);
  if (ov) {
    const forSlot = Array.isArray(day[slot]) ? day[slot] : [null, null];
    const base = forSlot[who] ? byMeal[forSlot[who]] : null;
    return { label: (base && base.name) || ov.name || "Loose meal", edited: true };
  }
  const forSlot = Array.isArray(day[slot]) ? day[slot] : [null, null];
  const meal = forSlot[who] ? byMeal[forSlot[who]] : null;
  return { label: (meal && meal.name) || "", edited: false };
}

/* A fresh copy of a planned line, so a loose edit never shares an object with
   the meal it was forked from. */
function cloneItem(it) {
  return {
    ingredientId: it.ingredientId,
    productId: it.productId || "",
    portions: Number(it.portions) || 0,
    by: it.by === "grams" ? "grams" : "portions",
    grams: Number(it.grams) || 0,
  };
}

/* The item list an edit should write to, created on demand. For a slot this
   forks the base meal into a loose override the first time it is touched, so
   the shared meal is never changed by accident. For extras it is just that
   person's list. Called inside commit(), so it mutates the draft db. */
function dayItemsMutable(db, idx, slot, who) {
  const day = db.plan[idx];
  if (!day) return null;
  if (slot === "extra") {
    if (!Array.isArray(day.extras)) day.extras = [[], []];
    if (!Array.isArray(day.extras[who])) day.extras[who] = [];
    return day.extras[who];
  }
  if (!day.edits) day.edits = {};
  if (!Array.isArray(day.edits[slot])) day.edits[slot] = [null, null];
  if (!day.edits[slot][who]) {
    const forSlot = Array.isArray(day[slot]) ? day[slot] : [null, null];
    const base = forSlot[who] ? db.meals.find((m) => m.id === forSlot[who]) : null;
    day.edits[slot][who] = {
      name: base ? base.name : "",
      items: base ? base.items.map(cloneItem) : [],
    };
  }
  return day.edits[slot][who].items;
}

/* Drop a loose override, leaving the cell pointing at its base meal again (or
   empty if it never had one). Tidies the day so an untouched plan stays plain. */
function clearOverride(day, slot, who) {
  if (!day.edits || !Array.isArray(day.edits[slot])) return;
  day.edits[slot][who] = null;
  if (!day.edits[slot][0] && !day.edits[slot][1]) delete day.edits[slot];
  if (!Object.keys(day.edits).length) delete day.edits;
}

/* Forget an emptied extras list, so a day nobody logged extras on stays plain
   in the data and in a backup. */
function tidyExtras(day) {
  if (!day || !Array.isArray(day.extras)) return;
  if (!(day.extras[0] || []).length && !(day.extras[1] || []).length) delete day.extras;
}

/* Change one item in a day cell (meal edit or extra), forking the base meal
   into a loose override first if it has not been touched yet. Mirrors how a
   meal's own items are patched, so a swap on the day behaves the same. */
const slotTitle = (el) => (SLOTS.find((x) => x.key === el.dataset.key) || { label: "Meal" }).label;

// the line a day control points at, as the sheet drew it
const dayItemAt = (el) => {
  const day = state.db.plan[Number(el.dataset.id)];
  if (!day) return null;
  const who = Number(el.dataset.which) || 0;
  const items = el.dataset.key === "extra" ? dayExtras(day, who) : planItems(day, el.dataset.key, who, mealsById());
  return items[Number(el.dataset.i)] || null;
};

function editDayItem(el, mutate) {
  const idx = Number(el.dataset.id);
  const slot = el.dataset.key;
  const i = Number(el.dataset.i);
  commit((db) => {
    for (const who of bothOf(el)) {
      const items = dayItemsMutable(db, idx, slot, who);
      if (!items || !items[i]) continue;
      const ing = db.ingredients.find((x) => x.id === items[i].ingredientId) || null;
      items[i] = { ...items[i], ...(mutate(items[i], ing) || {}) };
    }
    touchPlan(db);
  });
}

/* Locator attributes shared by every control inside the day sheet. They double
   as the fields fieldKey() reads (id/key/which/i), so a portions box keeps
   focus and caret across the rebuild each keystroke triggers. */
const dloc = (idx, slot, who, i) =>
  `data-id="${idx}" data-key="${slot}" data-which="${who}"${i === undefined ? "" : ` data-i="${i}"`}`;

/* The products an item can be bought as, for the picker. The first row is the
   usual answer: any of it will do and the list buys the cheapest. */
function productChoices(ing, anyText = "Any") {
  const cheapest = chooseProduct(ing);
  return [
    {
      id: "",
      name: cheapest ? `${anyText} (now ${cheapest.name || cheapest.store || "cheapest"})` : anyText,
      detail: "The list buys the cheapest",
    },
  ].concat(
    productsOf(ing).map((p) => ({
      id: p.id,
      name: p.name || "Unnamed",
      detail: `${p.store ? `at ${p.store} · ` : ""}£${money(p.pricePerPack)} a pack`,
    }))
  );
}

/* One line of a meal, or of what a day changes: which item, how much, which
   product. The meal editor and the day sheet are this one editor pointed at
   different places, so a fix to one is a fix to both. */
const MEAL_LINE = {
  ing: "pickMealIng", product: "pickMealProduct", by: "setMealBy",
  grams: "setMealGrams", portions: "setMealPortions", del: "delMealIng",
};
const DAY_LINE = {
  ing: "pickDayIng", product: "pickDayProduct", by: "setDayBy",
  grams: "setDayGrams", portions: "setDayPortions", del: "delDayIng",
};

function itemLine(it, ing, at, acts) {
  const grams = itemIsGrams(it);
  const product = ing ? itemProduct(ing, it) : null;
  const per = gramsPerPortion(product);
  const unit = (product && product.packUnit) === "ml" ? "ml" : "g";
  const named = it.productId && ing ? productById(ing, it.productId) : null;
  const sum = grams
    ? per > 0
      ? `${trim2(Number(it.grams) || 0)}${unit} is ${trim2(itemPortions(ing, it))} portions of ${trim2(per)}${unit}`
      : `Set a pack size and portion on ${esc((product && product.name) || (ing && ing.name) || "this")} so the list can turn ${unit} into packs`
    : `${trim2(Number(it.portions) || 0)} portion${
        Math.abs((Number(it.portions) || 0) - 1) < 0.001 ? "" : "s"
      }${per > 0 ? ` of ${trim2(per)}${unit}` : ""}`;
  const cheapest = ing ? chooseProduct(ing) : null;
  const which = named
    ? `${named.name || "Unnamed"}${named.store ? ` at ${named.store}` : ""}`
    : `Any${cheapest ? ` (now ${cheapest.name || cheapest.store || "cheapest"})` : ""}`;

  return `<div class="subcard">
    <div class="row mb-8">
      ${pickBtn(ing ? ing.name : "Choose an item", `data-act="${acts.ing}" ${at}`, "Change the item")}
      <button class="btn small danger" data-act="${acts.del}" ${at} aria-label="Remove">&times;</button>
    </div>
    <div class="row mb-8">
      <div class="seg noshrink">
        <button data-act="${acts.by}" ${at} data-by="portions" data-on="${grams ? 0 : 1}">Portions</button>
        <button data-act="${acts.by}" ${at} data-by="grams" data-on="${grams ? 1 : 0}">${unit}</button>
      </div>
      ${
        grams
          ? `<input class="inp mono grow ta-r" type="number" step="1" min="0"
              value="${trim2(Number(it.grams) || 0)}" data-act="${acts.grams}" ${at}
              aria-label="${unit} of ${esc((ing && ing.name) || "it")}">`
          : `<input class="inp mono grow ta-r" type="number" step="0.05" min="0"
              value="${it.portions}" data-act="${acts.portions}" ${at} aria-label="Portions each">`
      }
    </div>
    ${ing ? pickBtn(which, `data-act="${acts.product}" ${at}`, "Change the product") : ""}
    <p class="why mt-4">${sum}. ${
    named
      ? `Only ${esc(named.name || "this one")} will do, so it goes on the list even with other ${esc(ing.name)} in.`
      : `Any ${esc((ing && ing.name) || "of it")} in the house counts, and the list buys the cheapest.`
  }</p>
  </div>`;
}

/* What one person has in one slot that can be changed for just this day: the
   items under the meal, the way to add one, and what a loose edit can become.
   `both` is set when the slot is shared, so every control acts on both of you. */
function cellItems(idx, slot, who, byId, byMeal, both) {
  const day = state.db.plan[idx];
  const base = slotPair(day, slot.key)[who] ? byMeal[slotPair(day, slot.key)[who]] : null;
  const ov = dayOverride(day, slot.key, who);
  const items = planItems(day, slot.key, who, byMeal);
  const at = dloc(idx, slot.key, who) + (both ? ' data-both="1"' : "");

  const rows =
    items.map((it, i) => itemLine(it, byId[it.ingredientId], dloc(idx, slot.key, who, i) + (both ? ' data-both="1"' : ""), DAY_LINE)).join("") ||
    '<p class="muted mb-8">No items: this meal is empty for today.</p>';

  const actions = ov
    ? `<div class="row gap-6 wrap-row">
         ${
           base
             ? `<button class="btn small tonal grow" data-act="overwriteMeal" ${at}>Save into ${esc(base.name)}</button>`
             : ""
         }
         <button class="btn small tonal grow" data-act="saveDayMeal" ${at}>Save as a new meal</button>
         <button class="btn small ghost" data-act="revertCell" ${at}>${base ? "Undo edits" : "Clear"}</button>
       </div>
       <p class="why mt-4">${
         base
           ? `Edited just for today. Nothing else using ${esc(base.name)} has changed.`
           : "A loose meal on this day only. Save it if you want to plan it again."
       }</p>`
    : base
    ? `<p class="why">Change an item and it becomes a one-day tweak; ${esc(base.name)} itself stays as it is
       until you save it back.</p>`
    : "";

  return `${rows}
    <button class="btn small tonal wide mb-8" data-act="addDayIng" ${at}${
    state.db.ingredients.length ? "" : " disabled"
  }>Add an item</button>${actions}`;
}

/* The day: a meal for each part of it, one choice for both of you unless you
   differ, with the changing-what-is-in-it kept out of the way until asked for. */
function sheetDay(s) {
  const idx = s.idx;
  const day = state.db.plan[idx];
  if (!day) return "";
  const people = state.db.people || ["Person 1", "Person 2"];
  const start = state.db.planStart || "";
  const when = planDate(start, idx);
  const dated = longDate(when);
  const byId = Object.fromEntries(state.db.ingredients.map((i) => [i.id, i]));
  const byMeal = mealsById();
  const cost = state.calc.dayCost[idx] || 0;
  const open = s.open || {};
  const split = s.split || {};
  const foldButton = (key, text, extra = "") => `<button class="foldlink" data-act="toggleDayFold" data-key="${key}">
      <i class="ph ph-caret-${open[key] ? "down" : "right"}"></i> ${text}${extra}</button>`;

  const slotBlock = (slot) => {
    const pair = slotPair(day, slot.key);
    const shared = sameCell(day, slot.key) && !split[slot.key];
    const present = [0, 1].some((w) => pair[w] || dayOverride(day, slot.key, w));
    const edited = [0, 1].some((w) => dayOverride(day, slot.key, w));
    const choose = (who, both) =>
      pickBtn(
        pair[who] && byMeal[pair[who]] ? byMeal[pair[who]].name : "Choose a meal",
        `data-act="${both ? "pickDaySlotBoth" : "pickDaySlot"}" ${dloc(idx, slot.key, who)}`,
        `${slot.label} meal`
      );

    const pickers = shared
      ? choose(0, true)
      : [0, 1]
          .map((w) => `<div class="row gap-8 mb-4"><span class="who">${esc(people[w])}</span>${choose(w, false)}</div>`)
          .join("");

    const inner = !open[slot.key]
      ? ""
      : shared
      ? cellItems(idx, slot, 0, byId, byMeal, true)
      : [0, 1]
          .map(
            (w) => `<div class="eyebrow mb-4">${esc(people[w])}</div>${
              pair[w] || dayOverride(day, slot.key, w)
                ? cellItems(idx, slot, w, byId, byMeal, false)
                : '<p class="muted mb-8">Nothing planned.</p>'
            }`
          )
          .join("");

    return `<div class="slotedit mb-16">
      <div class="row mb-4">
        <span class="slabel grow">${slot.label}</span>
        ${
          shared
            ? `<button class="btn small ghost" data-act="splitSlot" data-key="${slot.key}">Split</button>`
            : `<button class="btn small ghost" data-act="joinSlot" data-id="${idx}" data-key="${slot.key}">Same for both</button>`
        }
      </div>
      ${pickers}
      ${
        present
          ? foldButton(slot.key, "Change what&rsquo;s in it", edited ? ' <span class="edited">&middot; edited today</span>' : "")
          : ""
      }
      ${inner}
    </div>`;
  };

  /* Extras are single things outside a set meal. They are per person, so the
     fold holds a list for each. */
  const extras = `<div class="slotedit mb-16">
      ${foldButton("extras", "Extras", [0, 1].some((w) => dayExtras(day, w).length)
        ? ` <span class="edited">&middot; ${dayExtras(day, 0).length + dayExtras(day, 1).length}</span>` : "")}
      ${
        open.extras
          ? `<p class="why">Single things outside a set meal. They count against stock and the shopping list.</p>` +
            [0, 1]
              .map(
                (w) => `<div class="eyebrow mb-4 mt-8">${esc(people[w])}</div>
                  ${dayExtras(day, w).map((it, i) => itemLine(it, byId[it.ingredientId], dloc(idx, "extra", w, i), DAY_LINE)).join("")}
                  <button class="btn small tonal wide" data-act="addExtra" data-id="${idx}" data-which="${w}"${
                  state.db.ingredients.length ? "" : " disabled"
                }>Add an extra</button>`
              )
              .join("")
          : ""
      }
    </div>`;

  return shell(
    `${dayName(start, idx)}${dated ? ` &middot; ${esc(dated)}` : ""}`,
    `${cost > 0 ? `This day costs £${money(cost)}. ` : ""}Pick a meal for each part of the day.`,
    `${SLOTS.map(slotBlock).join("")}
     ${extras}
     <div class="row gap-8 wrap-row">
       <button class="btn small tonal grow" data-act="writeDay" data-idx="${idx}">Write a meal in</button>
       <button class="btn small tonal grow" data-act="startSwap" data-idx="${idx}">Swap with another day</button>
     </div>
     <p class="why mt-8">Writing a meal in is for a takeaway or a dinner out: it costs nothing and asks for nothing.</p>`
  );
}

/* The settings that belong to the plan rather than to a day. */
function sheetPlanSettings() {
  const people = state.db.people || ["Person 1", "Person 2"];
  const start = state.db.planStart || "";
  const when = planDate(start, 0);
  const f = state.flash;
  return shell(
    "Plan settings",
    "Who is eating, when the week starts, and what it may cost.",
    `${f ? `<div class="${f.kind === "err" ? "err" : "ok"}">${esc(f.text)}</div>` : ""}
     <div class="grid2 mb-12">
       <label class="field"><span class="eyebrow">${esc(people[0])}</span>
         <input class="inp" value="${esc(people[0])}" placeholder="Person 1" data-act="setPerson" data-person="0"></label>
       <label class="field"><span class="eyebrow">${esc(people[1])}</span>
         <input class="inp" value="${esc(people[1])}" placeholder="Person 2" data-act="setPerson" data-person="1"></label>
     </div>
     <label class="field mb-4"><span class="eyebrow">The week starts</span>
       <input class="inp mono" type="date" value="${esc(dayOf(start))}" data-act="setPlanStart"></label>
     <p class="muted mb-12">${
       when
         ? `A ${WEEKDAYS[when.getDay()]}. It runs for seven days, and the day after is kept for leftovers.`
         : "Pick the day you shop and every day shows its date, which is what lets the list count from today."
     }</p>
     <label class="field mb-4"><span class="eyebrow">Budget for the week, £</span>
       <input class="inp mono" type="number" step="1" min="0" inputmode="decimal" value="${state.db.budget}"
         data-act="setBudget" aria-label="Budget for the week in pounds"></label>
     <p class="muted mb-16">The most you want the shop to come to. It shows under the list.</p>
     <button class="btn danger wide" data-act="clearPlan">Clear the plan</button>`
  );
}

const macroSpans = (n) =>
  `<span class="macro"><b>${Math.round(n.protein)}</b>P</span>
   <span class="macro"><b>${Math.round(n.carbs)}</b>C</span>
   <span class="macro"><b>${Math.round(n.fat)}</b>F</span>`;

function viewPlan() {
  const c = state.calc;
  const people = state.db.people || ["Person 1", "Person 2"];
  const start = state.db.planStart || "";
  const byMeal = mealsById();
  const nutrition = !!state.settings.showNutrition;
  const swapping = state.swapFrom !== null && state.swapFrom !== undefined;

  // which day of the plan today is, and so which have gone and whether the week is over
  const todayAt = start ? daysBetween(start, today()) : -1;
  const over = !!start && todayAt >= WEEK;
  const gone = start ? Math.min(Math.max(todayAt, 0), SHOWN) : 0;

  /* A day reads once, as "Both", when everything on it is the same for both of
     you, which is most days. */
  const shared = (day) =>
    SLOTS.every((slot) => sameCell(day, slot.key)) && !dayExtras(day, 0).length && !dayExtras(day, 1).length;

  const mealsLine = (day, who) => {
    const cells = SLOTS.map((slot) => cellSummary(day, slot.key, who, byMeal));
    const ex = dayExtras(day, who).length;
    if (!cells.some((x) => x.label) && !ex) return "nothing planned";
    return (
      cells.map((x) => (x.label ? `${esc(x.label)}${x.edited ? " ✎" : ""}` : "—")).join(" &middot; ") +
      (ex ? ` &middot; <span class="edited">+${ex} extra</span>` : "")
    );
  };
  const line = (name, body) => `<div class="daysummary"><b>${esc(name)}</b> ${body}</div>`;

  const nutLine = (idx, who, name) => {
    if (!c.dayMeals[idx][who]) return "";
    const n = c.dayNutrition[idx][who];
    const partial = !c.dayComplete[idx][who];
    return `<div class="foodrow"><span class="pname grow">${esc(name)}</span>
      <span class="kcal num">${Math.round(n.kcal)}<span class="unit"> kcal</span>${
      partial ? '<span class="part" title="Some items have no nutrition filled in">*</span>' : ""
    }</span><span class="macros">${macroSpans(n)}</span></div>`;
  };

  const dayRow = (idx) => {
    const day = state.db.plan[idx] || {};
    const when = planDate(start, idx);
    const name = dayName(start, idx);
    const dated = shortDate(when);
    const armed = state.swapFrom === idx;
    const alike = shared(day);
    // while a day is being moved, a tap picks the one to swap it with
    const act = swapping ? "swapDay" : "openDay";

    return `<div class="dayblock"${armed ? ' data-armed="1"' : ""}${idx < gone ? ' data-past="1"' : ""}>
      <button class="dayrow" data-act="${act}" data-idx="${idx}"
        aria-label="${swapping ? "Swap with" : "Edit"} ${name}${dated ? ", " + esc(dated) : ""}">
        <div class="row">
          <span class="dname grow">${name}${dated ? ` <span class="muted fw4">${esc(dated)}</span>` : ""}${
      idx === todayAt ? ' <span class="pill on">Today</span>' : ""
    }${idx === WEEK ? ' <span class="muted fw4">&middot; leftovers</span>' : ""}</span>
          <span class="cost">${c.dayCost[idx] > 0 ? "£" + money(c.dayCost[idx]) : ""}</span>
          <span class="chev ml-6"><i class="ph ph-caret-right"></i></span>
        </div>
        ${alike ? line("Both", mealsLine(day, 0)) : line(people[0], mealsLine(day, 0)) + line(people[1], mealsLine(day, 1))}
        ${
          nutrition
            ? alike
              ? nutLine(idx, 0, "Each")
              : nutLine(idx, 0, people[0]) + nutLine(idx, 1, people[1])
            : ""
        }
      </button>
      ${(day.written || [])
        .map(
          (t, n) => `<div class="row writtenline">
            <span class="grow trunc">${esc(t)}</span>
            <button class="btn small ghost" data-act="unwriteDay" data-idx="${idx}"
              data-n="${n}" aria-label="Take it off this day">&times;</button>
          </div>`
        )
        .join("")}
    </div>`;
  };

  const days = Array.from({ length: SHOWN }, (_, i) => i);
  const earlier = days.filter((i) => i < gone);
  const upcoming = days.filter((i) => i >= gone);
  const range = start ? `${shortDate(planDate(start, 0))} – ${shortDate(planDate(start, WEEK - 1))}` : "This week";
  const weekCost = c.dayCost.slice(0, WEEK).reduce((a, b) => a + b, 0);

  const head = `<div class="row mb-12">
      <div class="grow">
        <div class="weekrange">${esc(range)}</div>
        <div class="muted">£${money(weekCost)} this week</div>
      </div>
      <button class="btn small tonal" data-act="openPlanSettings"><i class="ph ph-sliders-horizontal"></i>Week settings</button>
    </div>`;

  const noStart = start
    ? ""
    : `<section class="card"><label class="field"><span class="eyebrow">The week starts on</span>
        <input class="inp mono" type="date" value="" data-act="setPlanStart"></label>
        <p class="muted mt-8">Pick the day you shop. Every day then shows its date, which is what lets the list
        count from today.</p></section>`;

  const moveOn = over
    ? `<div class="banner">
        <strong>A new week has started</strong>
        <p class="muted mt-4 mb-8">The plan is still showing the one that finished.</p>
        <div class="row gap-8">
          <button class="btn solid grow" data-act="moveOn" data-keep="1">Move on, repeat meals</button>
          <button class="btn grow" data-act="moveOn" data-keep="0">Move on, empty</button>
        </div>
      </div>`
    : "";

  const swapNote = swapping
    ? `<div class="warn row">
         <span class="grow">Moving ${esc(dayName(start, state.swapFrom))}. Tap the day to swap it with.</span>
         <button class="btn small ghost" data-act="cancelSwap">Cancel</button>
       </div>`
    : "";

  const earlierBlock = earlier.length
    ? `<button class="foldlink" data-act="togglePast"><i class="ph ph-caret-${state.showPast ? "down" : "right"}"></i>
         Earlier this week (${earlier.length})</button>${state.showPast ? earlier.map(dayRow).join("") : ""}`
    : "";

  const fillers = SLOTS.map(
    (slot) => `<button class="btn small ghost grow" data-act="fillSlot" data-slot="${slot.key}">Repeat ${slot.label.toLowerCase()}</button>`
  ).join("");

  /* An average over the days that actually have meals on them. Dividing by
     seven when only five are planned would read as a crash diet. */
  const average = (who) => {
    const fed = days.filter((i) => i < WEEK && c.dayMeals[i][who] > 0);
    if (!fed.length) return null;
    const sum = fed.reduce((acc, i) => addNutrition(acc, c.dayNutrition[i][who]), emptyNutrition());
    return Object.fromEntries(NUTRIENTS.map((k) => [k, sum[k] / fed.length]));
  };
  const averages = nutrition
    ? `<section class="card">
        <div class="row mb-4"><span class="eyebrow grow">Average a day</span>
          <span class="muted">over the days with meals on them</span></div>
        ${[0, 1]
          .map((who) => {
            const a = average(who);
            return `<div class="foodrow"><span class="pname grow">${esc(people[who])}</span>${
              a
                ? `<span class="kcal num">${Math.round(a.kcal)}<span class="unit"> kcal</span></span>
                   <span class="macros">${macroSpans(a)}</span>`
                : '<span class="muted">no meals planned</span>'
            }</div>`;
          })
          .join("")}
        ${
          c.dayComplete.slice(0, WEEK).some((d) => !d[0] || !d[1])
            ? `<p class="muted mt-8">A <span class="part">*</span> means something in that day has no nutrition
               filled in, so the real figure is higher. Fill it in on the Items tab, or photograph the label.</p>`
            : ""
        }
      </section>`
    : "";

  return `${head}${noStart}${moveOn}${swapNote}
    <section class="card">${earlierBlock}${upcoming.map(dayRow).join("")}</section>
    ${averages}
    <div class="card">
      <div class="row gap-6">${fillers}</div>
      <p class="muted mt-8">Copies the first planned day's meal into the empty days of this week from today, for
      both of you. Tap a day to change its meals.</p>
    </div>
    <div class="row mb-12">
      <span class="grow"><span class="fw5">Nutrition</span><br>
        <span class="muted">Calories and macros under each day</span></span>
      <button class="pill${nutrition ? " on" : ""}" data-act="toggleFlag" data-key="showNutrition">${nutrition ? "On" : "Off"}</button>
    </div>
    <p class="muted">Day costs are portion costs, so they show what the meals are worth. The List tab rounds up to whole packs.</p>
    <div class="spacer"></div>`;
}

/* ---- meals ---- */

function viewMeals() {
  const byId = Object.fromEntries(state.db.ingredients.map((i) => [i.id, i]));
  const open = state.sheet && state.sheet.kind === "meal" ? state.sheet.id : null;

  const stockOnly = state.settings.mealFilter === "stock";
  const makeable = Object.fromEntries(state.db.meals.map((m) => [m.id, mealStock(m, byId)]));
  const canCount = state.db.meals.filter((m) => makeable[m.id].canMake).length;

  /* Sorted by name, and the one being edited is never filtered away: having a
     meal vanish because you just used up its last ingredient would be a
     strange way to find out. */
  const shown = state.db.meals
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter((m) => !stockOnly || makeable[m.id].canMake || m.id === open);

  const filter = `<div class="mb-12 row">
    <span class="eyebrow grow">Show</span>
    <div class="seg">
      <button data-act="setMealFilter" data-filter="all" data-on="${stockOnly ? 0 : 1}">All ${
    state.db.meals.length
  }</button>
      <button data-act="setMealFilter" data-filter="stock" data-on="${stockOnly ? 1 : 0}">Can make ${canCount}</button>
    </div>
  </div>`;

  const cards = shown
    .map((meal) => {
      const cost = mealCost(meal, byId);
      if (meal.id !== open) {
        const can = makeable[meal.id];
        /* What is stopping you, named. "Not enough in" is a dead end; "short
           of mince" is something you can act on. */
        const note = can.canMake
          ? `<span class="ok-note">everything in</span>`
          : can.lines === 0
          ? "nothing in it yet"
          : `short of ${can.short
              .slice(0, 2)
              .map((x) => esc(x.name).toLowerCase())
              .join(" and ")}${can.short.length > 2 ? ` and ${can.short.length - 2} more` : ""}`;

        return `<section class="card"><div class="row" data-act="openMeal" data-id="${meal.id}">
          <div class="grow">
            <div class="fw7 mealname">${esc(meal.name)}</div>
            <div class="muted">${meal.items.length} item${
          meal.items.length === 1 ? "" : "s"
        } &middot; ${note}</div>
          </div>
          <span class="fw7 num">£${money(cost)}</span>
          <button class="btn small ghost" data-act="openMeal" data-id="${meal.id}">Edit</button>
        </div></section>`;
      }

      const rows = meal.items
        .map((it, i) => itemLine(it, byId[it.ingredientId], `data-id="${meal.id}" data-i="${i}"`, MEAL_LINE))
        .join("");

      return `<section class="card" data-scroll="${meal.id}">
        <div class="row"><span class="eyebrow grow">Editing</span>
          <button class="btn small ghost" data-act="closeSheet">Close</button></div>
        <label class="mt-8 mb-8 field">
          <span class="eyebrow">Meal name</span>
          <input class="inp" value="${esc(meal.name)}" data-act="setMealName" data-field="name" data-id="${meal.id}">
        </label>
        ${rows || '<p class="muted">No items yet.</p>'}
        <div class="gap-8 mt-8 row">
          <button class="btn small grow" data-act="addMealIng" data-id="${meal.id}"${
        state.db.ingredients.length ? "" : " disabled"
      }>Add an item</button>
          <button class="btn small danger" data-act="delMeal" data-id="${meal.id}">Delete meal</button>
        </div>
        <p class="mt-0 mb-8 muted">Portions are for one person. Plan it for both of
        you and it counts twice.</p>
        <div class="mt-8 row"><span class="eyebrow grow">Cost per serving</span>
          <span class="fw7 num">£${money(cost)}</span></div>
      </section>`;
    })
    .join("");

  const nothing =
    stockOnly && !shown.length
      ? `<div class="empty">Nothing can be made from what is in right now. The List tab knows what to buy.</div>`
      : "";

  /* Adding sits at the top, as it does on Items. It is the only thing you
     come to this screen to press that is not one of the meals themselves. */
  return `<button class="mb-12 btn wide" data-act="addMeal">Write in a meal</button>
    ${filter}${nothing}${cards}<div class="spacer"></div>`;
}

/* ---- items ---- */

/* Shared by the Items tab and the scan sheet. Takes a plain
   { pricePerPack, offer } shape so it works before an item exists. */
function offerEditor(subject, acts) {
  const o = subject.offer || {};
  const kind = o.kind || "";
  const own = `${acts.id ? ` data-id="${acts.id}"` : ""}${
    acts.product ? ` data-product="${acts.product}"` : ""
  }`;
  const attrs = `data-act="${acts.kind}"${own}`;
  const field = (name) => `data-act="${acts.field}"${own} data-field="${name}"`;
  const opt = (v, label) => `<option value="${v}"${kind === v ? " selected" : ""}>${label}</option>`;

  let fields = "";
  if (kind === "loyalty") {
    fields = `<label class="field"><span class="eyebrow">Card price £ per pack</span>
      <input class="inp mono" type="number" step="0.01" min="0" value="${o.price || ""}" ${field("price")}></label>`;
  } else if (kind === "multibuy") {
    fields = `<div class="grid2">
      <label class="field"><span class="eyebrow">Buy this many</span>
        <input class="inp mono" type="number" step="1" min="2" value="${o.qty || ""}" ${field("qty")}></label>
      <label class="field"><span class="eyebrow">For a total of £</span>
        <input class="inp mono" type="number" step="0.01" min="0" value="${o.price || ""}" ${field("price")}></label></div>`;
  } else if (kind === "xfory") {
    fields = `<div class="grid2">
      <label class="field"><span class="eyebrow">Take this many</span>
        <input class="inp mono" type="number" step="1" min="2" value="${o.qty || ""}" ${field("qty")}></label>
      <label class="field"><span class="eyebrow">Pay for this many</span>
        <input class="inp mono" type="number" step="1" min="1" value="${o.pay || ""}" ${field("pay")}></label></div>`;
  }

  const live = activeOffer(subject);
  const expired = offerExpired(subject);

  return `<div class="subcard">
    <label class="field" style="margin-bottom:${kind ? "8px" : "0"}">
      <span class="eyebrow">Offer</span>
      <select class="inp" ${attrs}>
        ${opt("", "None, full price")}
        ${opt("loyalty", "Loyalty card price")}
        ${opt("multibuy", "N for a fixed price")}
        ${opt("xfory", "Buy N, pay for fewer")}
      </select></label>
    ${fields}
    ${
      kind
        ? `<label class="mt-8 field"><span class="eyebrow">Offer ends, optional</span>
           <input class="inp mono" type="date" value="${o.ends || ""}" ${field("ends")}></label>`
        : ""
    }
    ${
      expired
        ? `<p class="mt-8 mb-0 muted stale">Ended ${esc(o.ends)}, so full price is being used.</p>`
        : live
        ? `<p class="mt-8 mb-0 muted">${esc(offerMeaning(subject))}</p>`
        : kind
        ? `<p class="mt-8 mb-0 muted">Fill the numbers in and the offer starts counting.</p>`
        : ""
    }
  </div>`;
}

/* Filing a product under a different item. The item is the category a meal
   asks for, so something recorded as its own kind of thing when it is really
   one of the milks gets corrected here rather than deleted and retyped. Hidden
   when there is nowhere to move it to. */
function moveControl(ing, product) {
  if (state.db.ingredients.length < 2) return "";
  const last = productsOf(ing).length === 1;
  return `<button class="btn small tonal" data-act="pickMove" data-id="${ing.id}" data-product="${esc(product.id)}"
      title="${last ? `Moving this leaves ${esc(ing.name)} empty, so it goes too` : "File this one under a different item"}"
      aria-label="File ${esc(product.name || "this")} under a different item">Move to&hellip;</button>`;
}

/* A section of the product editor that can be folded away.

   Which sections are open is remembered by kind rather than per product, so
   closing nutrition closes it everywhere. That is the point of the request:
   somebody who is not editing calories does not want to see them on any of
   forty items, and would not want to close them forty times either.

   A closed section still carries its summary, so the fold hides the controls
   without hiding the state. A section you cannot read at a glance is worse
   than one that is simply long. */
function fold(kind, title, summary, body) {
  const open = (state.settings.openSections || []).includes(kind);
  return `<section class="fold${open ? " open" : ""}">
    <button class="foldhead" data-act="toggleSection" data-kind="${kind}"
      aria-expanded="${open ? "true" : "false"}">
      <span class="chev"><i class="ph ph-caret-${open ? "down" : "right"}"></i></span>
      <span class="foldtext">
        <span class="foldname">${title}</span>
        <span class="foldsum">${summary}</span>
      </span>
    </button>
    ${open ? `<div class="foldbody">${body}</div>` : ""}
  </section>`;
}

/* Nutrition as the label prints it: per 100. What a portion comes to is
   derived from the portion size and shown underneath, so redefining a portion
   visibly moves the calories rather than leaving a stale figure behind. */
function nutritionEditor(ing, product) {
  const per = gramsPerPortion(product);
  const unit = product.packUnit === "ml" ? "ml" : "g";
  const known = hasNutrition(product);
  const portion = productNutrition(product);

  const box = (key, label) =>
    `<label class="field"><span class="eyebrow">${label}</span>
      <input class="inp mono" type="number" step="0.1" min="0" value="${trim2(
        Number(product[`${key}100`]) || 0
      )}" data-act="setProductNumber" data-id="${ing.id}" data-product="${esc(
      product.id
    )}" data-field="${key}100" aria-label="${label} per 100${unit}"></label>`;

  /* The summary is what a closed section has to earn its place with: the
     calories a portion, which is the number anybody opening this wanted. */
  const summary = !known
    ? "not filled in"
    : per > 0
    ? `${Math.round(portion.kcal)} kcal a portion`
    : `${trim2(Number(product.kcal100) || 0)} kcal per 100${unit}, no portion weight`;

  return fold(
    "nutrition",
    `Nutrition`,
    summary,
    `<div class="mb-8 row">
      <span class="eyebrow grow">Per 100${unit}, as the label prints it</span>
      ${
        (product.barcodes || []).length
          ? `<button class="btn small tonal" data-act="lookupLabel" data-id="${ing.id}"
        data-product="${esc(product.id)}">Look up</button>`
          : ""
      }
      <button class="btn small tonal" data-act="shootLabel" data-id="${ing.id}"
        data-product="${esc(product.id)}">Scan the label</button>
    </div>
    <div class="mb-8 grid2">${box("kcal", "Calories")}${box(
    "protein",
    "Protein g"
  )}</div>
    <div class="mb-8 grid2">${box("carbs", "Carbs g")}${box("fat", "Fat g")}</div>
    <p class="m-0 why">${
      !known
        ? "Not filled in yet, so meals using this will not count towards the day."
        : per > 0
        ? `A ${trim2(per)}${unit} portion is <b>${Math.round(portion.kcal)} kcal</b>, ${trim2(
            portion.protein
          )}g protein, ${trim2(portion.carbs)}g carbs, ${trim2(portion.fat)}g fat.`
        : `Set a pack size and portion above and this becomes a figure per portion.`
    }${
    product.nutritionUpdated && known ? ` Read ${esc(ago(product.nutritionUpdated))}.` : ""
  }</p>`
  );
}

/* Pack size and what a portion of it is. These two decide the portion weight,
   which is what every calorie figure is scaled by and what turns a recipe
   written in grams into packs on the list. */
function portionEditor(ing, product) {
  const byWeight = product.portionBy === "weight";
  const unit = product.packUnit === "ml" ? "ml" : "g";
  const pack = Number(product.packAmount) || 0;
  const per = gramsPerPortion(product);
  const count = portionsPer(product);

  const attrs = (act, field) =>
    `data-act="${act}" data-id="${ing.id}" data-product="${esc(product.id)}"${
      field ? ` data-field="${field}"` : ""
    }`;

  const unitOption = (value, label) =>
    `<option value="${value}"${product.packUnit === value ? " selected" : ""}>${label}</option>`;

  /* Whichever side you are not editing is the derived one, so it is shown as
     a sentence rather than a box you could contradict. */
  const derived = byWeight
    ? pack > 0 && per > 0
      ? `That makes <b>${trim2(count)} portions</b> in a ${trim2(pack)}${unit} pack.`
      : `Add a pack size and the list can work out how many portions a pack holds.`
    : per > 0
    ? `That makes a portion <b>${trim2(per)}${unit}</b>.`
    : `Add a pack size and a portion gets a weight, which is what calories are worked out from.`;

  const summary = !product.packUnit
    ? `${trim2(count)} a pack, no weight`
    : byWeight
    ? `${trim2(Number(product.portionGrams) || 0)}${unit} each, ${trim2(count)} a pack`
    : `${trim2(count)} a pack${per > 0 ? `, ${trim2(Math.round(per))}${unit} each` : ""}`;

  return fold(
    "portion",
    "Name, pack and portion",
    summary,
    `<label class="field mb-8"><span class="eyebrow">What it is called</span>
      <input class="inp" value="${esc(product.name || "")}" placeholder="Cathedral City"
        data-act="setProductName" data-id="${ing.id}" data-product="${esc(product.id)}"></label>
    <div class="mb-8 grid2">
      <label class="field"><span class="eyebrow">Pack size</span>
        <input class="inp mono" type="number" step="1" min="0" value="${trim2(pack)}"
          ${attrs("setProductNumber", "packAmount")} aria-label="How much is in a pack"></label>
      <label class="field"><span class="eyebrow">Unit</span>
        <select class="inp" ${attrs("setPackUnit")} aria-label="Pack size unit">
          ${unitOption("g", "grams")}${unitOption("ml", "millilitres")}${unitOption("", "no weight")}
        </select></label>
    </div>
    <div class="mb-8 row">
      <span class="eyebrow grow">A portion is</span>
      <div class="seg">
        <button ${attrs("setPortionBy")} data-by="count" data-on="${byWeight ? 0 : 1}">Count</button>
        <button ${attrs("setPortionBy")} data-by="weight" data-on="${byWeight ? 1 : 0}">Weight</button>
      </div>
    </div>
    ${
      byWeight
        ? `<label class="mb-8 field"><span class="eyebrow">${unit} per portion</span>
            <input class="inp mono" type="number" step="1" min="0" value="${trim2(
              Number(product.portionGrams) || 0
            )}" ${attrs("setProductNumber", "portionGrams")} aria-label="How much one portion weighs"></label>`
        : `<label class="mb-8 field"><span class="eyebrow">Portions per pack</span>
            <input class="inp mono" type="number" step="0.5" min="0" value="${trim2(
              Number(product.portionsPerPack) || 0
            )}" ${attrs("setProductNumber", "portionsPerPack")} aria-label="Portions per pack"></label>`
    }
    <p class="m-0 why">${
      product.packUnit ? derived : "This pack has no weight, so calories cannot be worked out from a label."
    }</p>`
  );
}

/* One product: a thing you can actually put in a trolley. It has a name of its
   own, because "which cheddar is this" is a question the app has to be able to
   answer, and its own stock, because a meal may ask for this one specifically. */
function productCard(ing, product, chosen, expanded) {
  const age = daysSince(product.priceUpdated);
  const stale = age > STALE_DAYS;
  const pinned = isPinned(ing, product);
  const pp = portionsPer(product);
  const only = productsOf(ing).length === 1;
  const stock = productStock(product);
  const own = Math.max(0, Number(product.extraPacks) || 0);

  const codes = (product.barcodes || []).length
    ? (product.barcodes || [])
        .map(
          (b) => `<span class="pill on codechip"><button class="codeopen" data-act="showCode"
             data-code="${esc(b)}" data-name="${esc(product.name || ing.name)}"
             aria-label="Show barcode ${esc(b)} to scan"><i class="ph ph-barcode"></i>${esc(b)}</button>
           <button class="btn small ghost codex" data-act="delBarcode"
             data-id="${ing.id}" data-product="${esc(product.id)}" data-code="${esc(b)}">&times;</button></span>`
        )
        .join("")
    : `<span class="muted">none yet</span>`;

  /* The header stands alone, because with several kinds of the same thing
     under one ingredient the headers are how you find the one you want. It
     carries enough to choose by without opening anything: what it is, where
     it is from, what it costs, and how much of it is in. */
  const head = `<div class="prodhead">
    <button class="prodtitle" data-act="openProduct" data-product="${esc(product.id)}"
      data-open="${expanded ? 1 : 0}" aria-expanded="${expanded ? "true" : "false"}">
      <span class="chev"><i class="ph ph-caret-${expanded ? "down" : "right"}"></i></span>
      <span class="ptext">
        <span class="pname">${esc(product.name || "Unnamed")}${
    product.store ? ` <span class="muted">at ${esc(product.store)}</span>` : ""
  }</span>
        <span class="pmeta num${stale ? " stale" : ""}">£${money(product.pricePerPack)} a pack${
    pp > 0 ? ` &middot; £${money(productPortionCost(product))} a portion` : ""
  } &middot; ${trim2(stock)} in stock${own ? ` &middot; ${own} on the list` : ""}</span>
      </span>
      ${chosen ? `<span class="pill on">${pinned ? "pinned" : "cheapest"}</span>` : ""}
    </button>
    <button class="pill${pinned ? " on" : ""}" data-act="pinProduct" data-id="${ing.id}"
      data-product="${esc(product.id)}" title="Always buy this one">${pinned ? "Unpin" : "Pin"}</button>
  </div>`;

  if (!expanded) return `<div class="subcard shut">${head}</div>`;

  /* What you change is the shop, the price and the stock, so those come first
     and the rest stays folded until asked for. */
  return `<div class="subcard">
    ${head}
    <div class="grid2 mb-8">
      <label class="field"><span class="eyebrow">Shop</span>
        <input class="inp" list="fb-stores" value="${esc(product.store || "")}" placeholder="Not set"
          data-act="setProductStore" data-id="${ing.id}" data-product="${esc(product.id)}"></label>
      <label class="field"><span class="eyebrow">Price £ per pack</span>
        <input class="inp mono" type="number" step="0.01" min="0" value="${product.pricePerPack}"
          data-act="setProductPrice" data-id="${ing.id}" data-product="${esc(product.id)}"></label>
    </div>
    <label class="field mb-8"><span class="eyebrow">Aisle</span>
      <input class="inp" value="${esc(product.aisle || "")}" placeholder="e.g. 12" autocomplete="off"
        data-act="setProductAisle" data-id="${ing.id}" data-product="${esc(product.id)}"></label>
    <div class="row ai-end gap-8 mb-8">
      <label class="field grow"><span class="eyebrow">In stock, portions</span>
        <input class="inp mono" type="number" step="0.5" min="0" value="${trim2(stock)}"
          data-act="setProductNumber" data-id="${ing.id}" data-product="${esc(
    product.id
  )}" data-field="stockPortions"></label>
      <button class="btn tonal" data-act="lessStockPack" data-id="${ing.id}"
        data-product="${esc(product.id)}" title="Take a pack out of stock">&minus; pack</button>
      <button class="btn tonal" data-act="moreStockPack" data-id="${ing.id}"
        data-product="${esc(product.id)}" title="Put a pack into stock">+ pack</button>
    </div>
    <p class="why mb-8">${
      pp > 0
        ? `${trim2(stock / pp)} pack${Math.abs(stock / pp - 1) < 0.001 ? "" : "s"} of ${trim2(pp)}`
        : "Set how big a portion is and this counts packs too"
    }. ${product.priceUpdated ? `Priced ${esc(ago(product.priceUpdated))}` : "Never priced"}.</p>
    ${portionEditor(ing, product)}
    ${fold(
      "offer",
      "Offer",
      offerLabel(product) || (offerExpired(product) ? "ended, full price" : "none"),
      offerEditor(product, {
        kind: "setProductOfferKind",
        field: "setProductOfferField",
        id: ing.id,
        product: product.id,
      })
    )}
    ${nutritionEditor(ing, product)}
    ${fold(
      "barcodes",
      "Barcodes",
      (product.barcodes || []).length ? `${product.barcodes.length} scanned` : "none yet",
      `${(product.barcodes || []).length ? `<p class="why mt-0 mb-8">Tap a code to show it for a till to scan.</p>` : ""}
      <div class="mb-8">${codes}</div>
      <button class="btn small tonal" data-act="addBarcode" data-id="${ing.id}"
        data-product="${esc(product.id)}">Scan a barcode</button>`
    )}
    <div class="prodacts mt-8">
      <button class="btn small tonal" data-act="copyProduct" data-id="${ing.id}" data-product="${esc(
    product.id
  )}" title="Same thing, another shop">Copy to a shop</button>
      ${moveControl(ing, product)}
      <button class="btn small ghost" data-act="delProduct" data-id="${ing.id}" data-product="${esc(
    product.id
  )}"${only ? " disabled" : ""} title="${
    only ? "An item needs something to buy" : "Remove this one"
  }">Remove</button>
    </div>${
      only && state.db.ingredients.length > 1
        ? `<p class="why mt-8">The only one here, so moving it takes ${esc(ing.name)} with it.</p>`
        : ""
    }
  </div>`;
}

function viewItems() {
  const c = state.calc;
  const open = state.sheet && state.sheet.kind === "item" ? state.sheet.id : null;
  const stores = storeNames(state.db.ingredients);
  const q = state.query;
  const matches = searchItems(q, state.db.ingredients);
  const matchIds = new Set(matches.map((i) => i.id));

  const byName = state.settings.itemSort === "name";

  /* Demand can arrive either way round: "any cheddar" sits under the
     ingredient, "that cheddar" under a product of it. Both are this
     ingredient's business. */
  const needOf = (ing) => neededPortions(c, ing.id);

  const card = (ing) => {
    const chosen = chooseProduct(ing);
    const all = productsOf(ing);
    const age = daysSince(chosen && chosen.priceUpdated);
    const stale = age > STALE_DAYS;
    const extra = Number(ing.extraPacks) || 0;
    // what is on the list by hand in total: the loose "any of it" packs plus
    // every specific product's own
    const handTotal =
      extra + all.reduce((s, p) => s + Math.max(0, Number(p.extraPacks) || 0), 0);
    const live = activeOffer(chosen);
    const stock = stockPortions(ing);
    const pp = portionsPer(chosen);

    const head = `<div class="row head" data-act="openItem" data-id="${ing.id}">
      <div class="grow">
        <div class="trunc fw6">${stale ? '<span class="dot"></span>' : ""}${esc(ing.name)}</div>
        <div class="muted num">${
          // with the shop headings gone, the line has to say where it comes from
          byName && chosen && chosen.store ? `${esc(chosen.store)} &middot; ` : ""
        }${
          pp > 0 ? `${trim2(pp)}/pack` : '<span class="stale">portions not set</span>'
        } &middot; £${money(portionCost(ing))} a portion &middot; ${trim2(stock)} in stock${
      all.length > 1 ? ` &middot; ${all.length} to choose from` : ""
    }${live ? ` &middot; ${esc(offerLabel(chosen))}` : ""}${
      handTotal ? ` &middot; ${handTotal} on the list` : ""
    }</div>
      </div>
      <div class="ta-r">
        <div class="num fw7">£${money(chosen && chosen.pricePerPack)}</div>
        <div class="muted num${stale ? " stale" : ""}">${
      chosen && chosen.priceUpdated ? age + "d ago" : "never set"
    }</div>
      </div>
    </div>`;

    if (ing.id !== open) return `<section class="card" data-scroll="${ing.id}">${head}</section>`;

    /* A product is open when it is the only one, because there is nothing to
       choose between; with several, the headers are how you pick, and tapping
       one moves the open one rather than stacking editors. */
    const sheet = state.sheet || {};
    const openProduct = "openProduct" in sheet ? sheet.openProduct : all.length === 1 ? all[0].id : null;

    return `<section class="card editing" data-scroll="${ing.id}">${head}
      <div class="divided">
        <label class="field mb-8"><span class="eyebrow">Item</span>
          <input class="inp" value="${esc(ing.name)}" data-act="setField" data-id="${ing.id}" data-field="name"></label>
        ${
          all.length > 1
            ? `<div class="row mb-8"><span class="eyebrow grow">Products</span>
                <span class="muted">${trim2(stock)} in stock in total</span></div>`
            : ""
        }
        ${all
          .map((product) =>
            productCard(ing, product, product === chosen, product.id === openProduct)
          )
          .join("")}
        <button class="btn small tonal wide mb-12" data-act="addProduct"
          data-id="${ing.id}">Add another product</button>
        <div class="row">
          <span class="muted grow">Needs ${trim2(needOf(ing))} portions ${state.db.planStart ? "from today" : "across the plan"}${
            ing.updatedAt ? ` &middot; changed ${esc(ago(ing.updatedAt))}` : ""
          }</span>
          <button class="btn small danger" data-act="delItem" data-id="${ing.id}">Delete</button>
        </div>
      </div></section>`;
  };

  const groups = groupByStore(state.db.ingredients)
    .map((g) => {
      const shown = g.items.filter((i) => matchIds.has(i.id));
      if (q && !shown.length) return "";
      // a search opens every group that has a hit, otherwise results hide
      const shut = q ? false : isShut("collapsedItems", g.name);
      const holding = shown.filter(
        (i) => Number(i.extraPacks) > 0 || productsOf(i).some((p) => Number(p.extraPacks) > 0)
      ).length;
      const meta = [
        `${shown.length} item${shown.length === 1 ? "" : "s"}`,
        holding ? `${holding} on the list` : "",
        g.name === "Unassigned" ? "set a shop to file these" : "",
      ]
        .filter(Boolean)
        .join(" · ");

      return `<div class="group">
        <button class="grouphead" data-act="toggleStore" data-which="collapsedItems" data-store="${esc(g.name)}"${
        q ? " disabled" : ""
      }>
          <span class="chev">${q ? "" : `<i class="ph ph-caret-${shut ? "right" : "down"}"></i>`}</span>
          <span class="grow">
            <span class="gname">${esc(g.name)}</span>
            <span class="gmeta d-block">${esc(meta)}</span>
          </span>
        </button>
        ${shut ? "" : shown.map(card).join("")}
      </div>`;
    })
    .join("");

  const flat = matches
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(card)
    .join("");

  const sortToggle = `<div class="row mb-8">
    <span class="eyebrow grow">Sort</span>
    <div class="seg">
      <button data-act="setItemSort" data-sort="store" data-on="${byName ? 0 : 1}">By shop</button>
      <button data-act="setItemSort" data-sort="name" data-on="${byName ? 1 : 0}">A to Z</button>
    </div>
  </div>`;

  const search = `<div class="search">
    <span class="mag">&#9906;</span>
    <input class="inp" type="search" value="${esc(q)}" placeholder="Search items, shops, barcodes"
      data-act="setQuery" aria-label="Search items">
    ${q ? `<button class="btn small ghost clear" data-act="clearQuery">Clear</button>` : ""}
  </div>`;

  const nothing =
    q && !matches.length
      ? `<div class="empty">Nothing matches &ldquo;${esc(q)}&rdquo;.</div>`
      : "";

  /* Adding sits at the top. With 40-odd items the button was a scroll away
     from the only screen you would press it on. */
  return `${search}
    ${q ? `<p class="muted mt-0 mb-8">${matches.length} of ${state.db.ingredients.length} items</p>` : ""}
    <button class="btn tonal wide mb-8" data-act="addItem">Add an item</button>
    ${sortToggle}
    ${nothing}${byName ? flat : groups}
    <datalist id="fb-stores">${stores.map((st) => `<option value="${esc(st)}"></option>`).join("")}</datalist>
    <div class="spacer"></div>`;
}

/* -------------------------------- sheets ------------------------------- */

function viewSheet() {
  const s = state.sheet;
  if (!s) return "";
  if (s.kind === "receipt") return sheetReceipt(s);
  if (s.kind === "label") return sheetLabel(s);
  if (s.kind === "settings") return sheetSettings(s);
  if (s.kind === "scanned") return sheetScanned(s);
  if (s.kind === "help") return sheetHelp();
  if (s.kind === "codes") return sheetCodes();
  if (s.kind === "invite") return sheetInvite(s);
  if (s.kind === "join") return sheetJoin(s);
  if (s.kind === "stock") return sheetStocktake(s);
  if (s.kind === "planSettings") return sheetPlanSettings();
  if (s.kind === "labelAsk") return sheetLabelAsk(s);
  if (s.kind === "day") return sheetDay(s);
  if (s.kind === "add") return sheetAdd(s);
  if (s.kind === "listItem") return sheetListItem(s);
  return "";
}

/* ----------------------------- add to the list ------------------------- */

/* Open the heading something has just gone under, or it lands where nobody
   can see it. */
async function openListShop(store) {
  const key = store || "\u0000loose";
  const shut = state.settings.collapsedList || [];
  if (!shut.some((n) => shopKey(n) === shopKey(key))) return;
  state.settings = { ...state.settings, collapsedList: shut.filter((n) => shopKey(n) !== shopKey(key)) };
  await saveSettings(state.settings);
}

// your own items first: a pack, a price and a stock figure all hang off one
const addMatches = (s) => {
  const q = (s.query || "").trim();
  return q ? searchItems(q, state.db.ingredients).slice(0, 8) : [];
};

/* What a written line will say. Left alone it follows the search when nothing
   matched, so a miss is one tap from being written down. */
const writtenText = (s) =>
  s.text !== undefined ? s.text : addMatches(s).length ? "" : (s.query || "").trim();

/* The part of the sheet that follows the typing, redrawn by itself on every
   keystroke because a full rebuild would take the keyboard away. */
function addLive(s) {
  const q = (s.query || "").trim();
  const found = addMatches(s);

  /* An item with several products gets a row for each, so you add the soup you
     want and not whichever is cheapest. A lone product keeps the one plain row. */
  const rows = found
    .flatMap((ing) => {
      const all = productsOf(ing);
      return all.length > 1 ? all.map((p) => ({ ing, product: p })) : [{ ing, product: null }];
    })
    .map(({ ing, product }) => {
      const chosen = product || chooseProduct(ing);
      const pid = product ? ` data-product="${esc(product.id)}"` : "";
      const on = product
        ? Math.max(0, Number(product.extraPacks) || 0)
        : Math.max(0, Number(ing.extraPacks) || 0);
      const label = product ? `${ing.name} \u2013 ${product.name || "Unnamed"}` : ing.name;
      return `<div class="row gap-8 mb-8">
        <button class="m-0 pickrow subcard grow" data-act="addFromSheet" data-id="${esc(ing.id)}"${pid}>
          <span class="shop">${esc(label)}${on ? ` <span class="qty">&times; ${on}</span>` : ""}</span>
          <span class="detail">${
            chosen
              ? `${esc(chosen.store || "No shop yet")} &middot; £${money(chosen.pricePerPack)} a pack`
              : "Nothing to buy yet"
          }</span>
        </button>
        <button class="btn small tonal" data-act="boughtFromSheet" data-id="${esc(ing.id)}"${pid}
          title="Already bought: put a pack straight into stock">Bought</button>
        ${
          // the space is kept when there is nothing to take back, so rows stay one width
          on
            ? `<button class="btn small ghost" data-act="lessExtra" data-id="${esc(ing.id)}"${pid}
                aria-label="One fewer ${esc(label)}">&minus;</button>`
            : `<span class="invisible btn small ghost" aria-hidden="true">&minus;</span>`
        }
      </div>`;
    })
    .join("");

  const kept = state.db.ingredients.length;
  const hint = !kept
    ? `<p class="muted">You do not keep any items yet, so write it in below.</p>`
    : !q
    ? `<p class="muted">Start typing to search the ${kept} items you keep.</p>`
    : found.length
    ? ""
    : `<p class="muted">Nothing you keep matches &ldquo;${esc(q)}&rdquo;. Write it in below.</p>`;

  const chip = (name, label, on, extra = "") =>
    `<button class="pill${on ? " on" : ""}" data-act="pickAddShop" data-store="${esc(name)}"${extra}>${label}</button>`;
  const picked = s.shop || "";

  return `${s.msg ? `<div class="ok">${esc(s.msg)}</div>` : ""}${s.err ? `<div class="err">${esc(s.err)}</div>` : ""}
    ${rows}${hint}
    <h3>Not one of your items?</h3>
    <label class="field"><span class="eyebrow">Write it in</span>
      <input class="inp" value="${esc(writtenText(s))}" placeholder="Bin bags" data-act="setAddText"></label>
    <span class="d-block mt-12 mb-8 eyebrow">Which shop</span>
    <div class="gap-6 wrap-row row">
      ${chip("", "No shop yet", !picked && !s.newShop)}
      ${listShops()
        .map((n) => chip(n, esc(n), !s.newShop && shopKey(picked) === shopKey(n)))
        .join("")}
      <button class="dashed pill${s.newShop ? " on" : ""}" data-act="addShopNew">+ New shop</button>
    </div>
    ${
      s.newShop
        ? `<div class="mt-8" data-scroll="add-shop"><input class="inp" value="${esc(picked)}"
             placeholder="Shop name" data-act="setAddShop" data-field="name" aria-label="New shop"></div>`
        : ""
    }
    <button class="mt-12 btn solid wide" data-act="addWritten">Write it on the list</button>`;
}

function sheetAdd(s) {
  return shell(
    "Add to the list",
    "Search what you keep, scan something new, or write something in.",
    `<div class="row gap-8 mb-12">
       <div class="search grow flush" data-scroll="add-search">
         <span class="mag">&#9906;</span>
         <input class="inp" type="search" value="${esc(s.query || "")}" placeholder="Search your items"
           data-act="setAddQuery" data-field="name" autocomplete="off" aria-label="Search your items">
       </div>
       <button class="btn icon" data-act="openScan" aria-label="Scan the barcode on something new"><i class="ph ph-barcode"></i></button>
     </div>
     <div id="add-live">${addLive(s)}</div>
     <button class="mt-16 btn tonal wide" data-act="closeSheet">Done</button>`
  );
}

/* Asked straight after a scan, and only then, because that is the one moment
   the pack is in your hand. Nutrition typed later means finding the thing
   again, or reading it off a website and hoping; a photograph now costs one
   tap while you are already standing there. */
function sheetLabelAsk(s) {
  const ing = ingredient(s.id);
  const product = productOf(s.id, s.productId);
  if (!ing || !product) return "";
  const sized = Number(product.packAmount) > 0 && product.packUnit;

  return shell(
    "Photograph the label?",
    `${esc(product.name || ing.name)} has no calories or macros recorded.`,
    `${
      s.missed
        ? `<p class="mt-0 muted">Open Food Facts does not know this barcode, or could not be reached.</p>`
        : ""
    }<p class="mt-0 muted">You have it in your hand now. Later means finding it
     again or reading the figures off a website, so this is the cheap moment.</p>
     ${
       sized
         ? `<p class="mt-0 mb-12 why">Its pack size is already set at ${trim2(
             product.packAmount
           )}${esc(product.packUnit)}, so the label converts straight to a figure per portion.</p>`
         : `<p class="mt-0 mb-12 why">Its pack size is not set either, and the label
            usually says that too, so this can fill in both.</p>`
     }
     <button class="mb-8 btn solid wide" data-act="shootLabel"
       data-id="${esc(s.id)}" data-product="${esc(s.productId)}">Photograph the label</button>
     <button class="btn ghost wide" data-act="closeSheet">Not now</button>`,
    true
  );
}

/* A stock check, driven by the plan rather than by the whole list.

   Nothing takes stock out on its own. Meals are not the only thing that eats
   a cupboard, and nobody is going to record a snack, so the app does not
   pretend to track what leaves. Instead it asks once, at the moment it is
   worth asking: you have planned the week, so here are the things that
   plan needs and nothing else, with what the app currently believes.

   A count is stamped on the product, so a figure somebody has actually looked
   at outranks one that was only ever added up from receipts, and so the
   progress here survives the app being closed halfway round the kitchen. */
function sheetStocktake(s) {
  const c = state.calc;
  const wanted = state.db.ingredients
    .map((ing) => ({ ing, needs: neededPortions(c, ing.id) }))
    .filter((r) => r.needs > 0.0001)
    .sort((a, b) => a.ing.name.localeCompare(b.ing.name));

  const counted = (product) => (product.stockCheckedAt || "") >= s.startedAt;
  const products = wanted.flatMap((r) => productsOf(r.ing));
  const done = products.filter(counted).length;

  if (!wanted.length) {
    return shell(
      "Check the cupboard",
      "Nothing is planned yet, so there is nothing to count.",
      `<p class="muted">Plan some meals first. This then lists exactly what those
       meals need and nothing else, which is the difference between a stock check
       and reading the whole Items tab.</p>
       <button class="btn solid wide mb-8" data-act="startShopping">Start shopping anyway</button>
       <button class="btn ghost wide" data-act="closeSheet">Close</button>`
    );
  }

  const row = (ing, product, alone) => {
    const per = portionsPer(product);
    const stock = productStock(product);
    const is = counted(product);
    const attrs = `data-id="${ing.id}" data-product="${esc(product.id)}"`;
    return `<div class="countrow${is ? " counted" : ""}">
      ${
        alone
          ? ""
          : `<span class="d-block mb-4 eyebrow">${esc(
              product.name || "Unnamed"
            )}${product.store ? ` at ${esc(product.store)}` : ""}</span>`
      }
      <div class="row">
        <input class="qty ta-r inp mono" type="number" step="0.5" min="0"
          value="${trim2(stock)}" data-act="setStockCount" ${attrs}
          aria-label="Portions of ${esc(product.name || ing.name)} in stock">
        <span class="why grow">${
          per > 0
            ? `${trim2(stock / per)} pack${Math.abs(stock / per - 1) < 0.001 ? "" : "s"} of ${trim2(per)}`
            : "portions per pack not set"
        }</span>
        <button class="btn small ghost" data-act="setStockCount" data-value="0" ${attrs}>None</button>
        <button class="btn small ${is ? "solid" : "tonal"}" data-act="confirmStock" ${attrs}
          aria-label="${is ? "Counted" : "It is right as it is"}">${is ? "\u2713" : "Right"}</button>
      </div>
    </div>`;
  };

  const cards = wanted
    .map(({ ing, needs }) => {
      const all = productsOf(ing);
      const have = stockPortions(ing);
      const short = Math.max(0, needs - have);
      return `<section class="card">
        <div class="mb-8 row">
          <span class="fw6 grow">${esc(ing.name)}</span>
          <span class="muted num">${
            short > 0.0001 ? `short ${trim2(short)}` : `<span class="ok-note">enough</span>`
          }</span>
        </div>
        <p class="mt-0 mb-8 why">The plan needs ${trim2(needs)} portion${
        Math.abs(needs - 1) < 0.001 ? "" : "s"
      } &middot; ${
        (all[0] || {}).stockCheckedAt
          ? `last counted ${esc(ago(all.map((p) => p.stockCheckedAt || "").sort().pop() || ""))}`
          : "never counted"
      }</p>
        ${all.map((p) => row(ing, p, all.length === 1)).join("")}
      </section>`;
    })
    .join("");

  return shell(
    "Check the cupboard",
    `${wanted.length} thing${wanted.length === 1 ? "" : "s"} the plan still needs. ${done} of ${
      products.length
    } counted.`,
    `<div class="mb-12 bar"><span style="width:${
      products.length ? Math.round((done / products.length) * 100) : 0
    }%"></span></div>
     ${cards}
     <p class="muted">Only what the plan asks for, so this is a walk round the kitchen
     rather than a read of the whole list. <strong>Right</strong> means the figure is
     already correct and records that you looked; a count you make here outranks one
     the other phone worked out from a receipt.</p>
     <div class="sheetfoot">
       <button class="btn solid wide" data-act="finishStocktake">Start shopping</button>
       <button class="btn ghost wide mt-4" data-act="startShopping">Skip the check</button>
     </div>`
  );
}

/* Tapping beside a sheet does not close it, since each holds something half
   finished. Close is always in the corner. dismissable is for a sheet that is
   only reading, where there is nothing to lose. */
function shell(title, blurb, inner, dismissable = false) {
  return `<div class="scrim"${
    dismissable ? ' data-dismiss="1"' : ""
  }><div class="sheet" data-stop="1">
    <button class="btn small ghost close" data-act="closeSheet">Close</button>
    <h2>${title}</h2>
    <p class="mt-0 muted">${blurb}</p>
    ${inner}</div></div>`;
}

/* The item a typed new-item name will actually land on. A receipt saying
   "Milk" when Milk is already kept should join it, so this is what decides
   that, and it is shown while typing rather than sprung afterwards. */
function sameNamed(name) {
  const want = norm((name || "").trim());
  return want ? state.db.ingredients.find((i) => norm(i.name) === want) || null : null;
}

/* The stock control on a receipt line. Counted in portions like everywhere
   else, stepped by whole packs because that is how a receipt counts, and
   pre-filled from the quantity the model read off the paper. */
function receiptStockRow(r, i) {
  const add = rowStock(r);
  const perPack = rowPackPortions(r);
  const known = r.targetId === "__new__" ? sameNamed(r.newName) : ingredient(r.targetId);
  const now = known ? stockPortions(known) : 0;
  const packs = perPack > 0 ? add / perPack : 0;
  const plural = (n) => (Math.abs(n - 1) < 0.001 ? "" : "s");

  return `<div class="mt-4 row">
      <span class="eyebrow grow">Into stock</span>
      <button class="btn small ghost" data-act="lessRowStock" data-i="${i}" aria-label="One pack fewer">&minus;</button>
      <input class="qty ta-r inp mono" type="number" step="0.5" min="0"
        value="${trim2(add)}" data-act="setRowStock" data-i="${i}" aria-label="Portions to put into stock">
      <button class="btn small ghost" data-act="moreRowStock" data-i="${i}" aria-label="One pack more">+</button>
    </div>
    <p class="mt-4 mb-0 why">${trim2(add)} portion${plural(add)} &middot; ${trim2(
    packs
  )} pack${plural(packs)} of ${trim2(perPack)} &middot; ${
    r.stockTouched ? "your figure" : `none by default${r.qty > 1 ? `, ${r.qty} on the receipt` : ""}`
  } &middot; stock ${trim2(now)} &rarr; ${trim2(now + add)}</p>`;
}

function sheetReceipt(s) {
  const inner = [];
  if (s.err) inner.push(`<div class="err">${esc(s.err)}</div>`);

  inner.push(`<button class="btn solid wide" data-act="shootReceipt"${s.busy ? " disabled" : ""}>
    ${s.busy ? "Reading the receipt…" : s.rows ? "Photograph another receipt" : "Photograph the receipt"}</button>`);

  if (s.rows && s.rows.length) {
    const old = s.rows.filter((r) => r.outdated).length;
    inner.push(`<div class="mt-12 mb-8 grid2">
      <label class="field"><span class="eyebrow">Shop on this receipt</span>
        <input class="inp" value="${esc(s.store || "")}" placeholder="Tesco" data-act="setReceiptStore"></label>
      <label class="field"><span class="eyebrow">Date on this receipt</span>
        <input class="inp mono" type="date" value="${esc(dayOf(s.date))}" data-act="setReceiptDate"></label>
    </div>
    <p class="mt-0 mb-8 muted">${
      s.dateRead ? "Read off the receipt" : "Not legible on the photo, so today is assumed"
    }. Prices are recorded as of this date, and lines are switched off where the item has been updated since.${
      old ? ` <strong>${old} line${old === 1 ? "" : "s"} older than what you already have.</strong>` : ""
    }</p>`);

    /* Which one of that kind, at this shop. Blank is not offered: a receipt
       line is always a specific thing you actually bought. */
    const targetText = (r) => {
      if (r.targetId === "__new__") return "Add as a new item";
      const ing = r.targetId ? ingredient(r.targetId) : null;
      return ing ? `${ing.name} (now £${money((chooseProduct(ing) || {}).pricePerPack)})` : "Ignore this line";
    };
    const productText = (r) => {
      if (r.productId === "__new__") return "Something new";
      const ing = ingredient(r.targetId);
      const prod = ing ? productById(ing, r.productId) : null;
      return prod ? `${prod.name || "Unnamed"}${prod.store ? ` at ${prod.store}` : ""}` : "Something new";
    };

    /* The ingredients you already keep, offered to the new-item name box.
       Typing one of these files the new product under it instead of starting
       a second category with the same name. */
    const known = ingredientsAZ()
      .map((i) => `<option value="${esc(i.name)}"></option>`)
      .join("");

    inner.push(
      `<datalist id="fb-ingredients">${known}</datalist>` +
      `<div class="card">` +
        s.rows
          .map(
            (r, i) => `<div class="rline">
        <div class="row">
          <input type="checkbox"${r.use ? " checked" : ""} data-act="toggleRow" data-i="${i}" aria-label="Use this line">
          <span class="raw grow trunc">${esc(r.raw)}</span>
          <input class="qty ta-r inp mono" type="number" step="0.01"
            value="${r.price}" data-act="setRowPrice" data-i="${i}" aria-label="Unit price">
        </div>
        <div class="mt-4">${pickBtn(targetText(r), `data-act="pickRowTarget" data-i="${i}"`, "What this line is")}</div>
        ${
          r.targetId && r.targetId !== "__new__"
            ? `<div class="mt-4">${pickBtn(productText(r), `data-act="pickRowProduct" data-i="${i}"`, "Which one")}</div>`
            : ""
        }
        ${
          r.targetId === "__new__" || r.productId === "__new__"
            ? `${
                /* A brand new item needs both names, and they are different
                   things. The ingredient is the category a meal asks for; the
                   product is the thing on the shelf. Asking once and using the
                   answer for both left every scanned item as its own category,
                   which is how "Arla Lactofree Semi Skimmed Milk" ended up
                   being a kind of food rather than a kind of milk. */
                r.targetId === "__new__"
                  ? `<label class="mt-4 field">
                       <span class="eyebrow">Item, the kind of thing this is</span>
                       <input class="inp" list="fb-ingredients" value="${esc(r.newName)}"
                         placeholder="Milk" data-act="setRowName" data-i="${i}"></label>`
                  : ""
              }
               <div class="mt-4 grid2">
                 <label class="field"><span class="eyebrow">What it is called</span>
                   <input class="inp" value="${esc(r.newProductName)}"
                     placeholder="Arla Lactofree Semi Skimmed"
                     data-act="setRowProductName" data-i="${i}"></label>
                 <label class="field"><span class="eyebrow">Portions per pack</span>
                   <input class="inp mono" type="number" step="0.5" min="0.5" value="${r.newPortions}"
                     data-act="setRowPortions" data-i="${i}"></label>
               </div>
               <p class="mt-4 mb-0 why">${
                 r.targetId !== "__new__"
                   ? "A new kind of this, alongside the ones you already buy."
                   : sameNamed(r.newName)
                   ? `Goes under <strong>${esc(
                       sameNamed(r.newName).name
                     )}</strong>, which you already keep, rather than making a second one.`
                   : "Keep the item general, since that is what a meal asks for: Milk, not Arla Lactofree 2l. Type one you already have and it files itself there instead."
               }</p>`
            : ""
        }
        <div class="mt-4 row">
          <span class="why grow">${
              r.outdated
                ? `<strong class="stale">old price</strong> &middot; ${esc(
                    (productById(ingredient(r.targetId), r.productId) || {}).name || "this one"
                  )} was priced after ${esc(dayOf(s.date))}`
                : r.barcode
                ? "barcode " + esc(r.barcode)
                : r.targetId === "__new__" && sameNamed(r.newName)
                ? "nothing matched the wording, so the name you typed decides"
                : esc(r.why)
            }${r.qty > 1 ? ` &middot; ${r.qty} bought` : ""}</span>
          <button class="btn small ghost" data-act="scanRow" data-i="${i}">${
              r.barcode ? "Rescan" : "Scan barcode"
            }</button>
        </div>
        ${r.targetId ? receiptStockRow(r, i) : ""}
        <div class="mt-4 row">
          <span class="nowrap eyebrow">Paid</span>
          <select class="inp grow" data-act="setRowOfferKind" data-i="${i}">
            <option value="none"${r.offerKind === "none" ? " selected" : ""}>Full price</option>
            <option value="loyalty"${r.offerKind === "loyalty" ? " selected" : ""}>Card price, any quantity</option>
            <option value="multibuy"${r.offerKind === "multibuy" ? " selected" : ""}>Multibuy, needs several</option>
          </select>
        </div>
        ${
          r.offerKind === "multibuy"
            ? `<div class="mt-4 row">
                 <span class="nowrap eyebrow">Deal</span>
                 <input class="qty ta-r inp mono" type="number" step="1" min="2"
                   value="${r.offerQty}" data-act="setRowOfferQty" data-i="${i}" aria-label="Packs in the deal">
                 <span class="eyebrow">for £</span>
                 <input class="inp mono grow" type="number" step="0.01" min="0"
                   value="${r.offerTotal || ""}" data-act="setRowOfferTotal" data-i="${i}" aria-label="Total for the deal">
               </div>
               <p class="mt-4 mb-0 why">The base price is left alone, since a multibuy does not tell us what one pack costs.</p>`
            : ""
        }
      </div>`
          )
          .join("") +
        `</div>`
    );

    const live = s.rows.filter((r) => r.use && r.targetId && r.price > 0);
    const ready = live.length;
    const stocking = live.filter((r) => rowStock(r) > 0).length;
    inner.push(`<button class="mt-12 btn solid wide" data-act="applyReceipt"${
      ready ? "" : " disabled"
    }>Update ${ready} price${ready === 1 ? "" : "s"}${stocking ? " and stock" : ""}</button>
    <p class="muted">Confirming a line teaches the app that receipt wording, so it matches itself next time.
    Scanning binds the barcode too, which is what makes in-store scanning work later.
    A <strong>card price</strong> applies to every pack, a <strong>multibuy</strong> only once you buy enough. Both leave the base price alone.
    <strong>Into stock</strong> starts at nothing, since a receipt is for prices and <strong>Got it</strong> on the List tab is what turns a trolley into stock. Bump a line up if this is the moment you would rather stock it here.</p>`);
  }

  return shell(
    "Read a receipt",
    "Photograph the whole receipt flat, in good light. Nothing changes until you confirm.",
    inner.join("")
  );
}

/* Scanning opens this rather than sending you to the Items tab, where a
   collapsed store group or a long list would hide the new item completely.

   The whole sheet is a transaction: everything is edited in sheet state and
   nothing touches the item until you save. An abandoned scan halfway down an
   aisle therefore leaves no half-finished edits behind. */
function sheetScanned(s) {
  /* A barcode on more than one shop's entry. Which shop you are in is the
     only thing the scan cannot tell, so it is the only thing asked, and
     nothing else is shown until it is answered. */
  if (s.matches && s.matches.length > 1 && !s.chose) {
    const rows = s.matches
      .map((m) => {
        const ing = ingredient(m.ingId);
        const product = ing ? productById(ing, m.productId) : null;
        if (!product) return "";
        const age = product.priceUpdated ? ago(product.priceUpdated) : "never priced";
        return `<button class="pickrow subcard"
          data-act="pickScanMatch" data-id="${esc(m.ingId)}" data-product="${esc(m.productId)}">
          <span class="shop">${esc(product.store || "No shop set")}</span>
          <span class="detail">${esc(product.name || (ing && ing.name) || "")} &middot; £${money(
          product.pricePerPack
        )} &middot; priced ${esc(age)}</span>
        </button>`;
      })
      .join("");

    return shell(
      "Which shop are you in?",
      `That barcode is on ${s.matches.length} entries. They are the same thing in different shops,
       so pick where you are and the price you type lands on that one.`,
      `${rows}<p class="why">Scanned ${esc(s.code)}.</p>`
    );
  }

  const known = s.targetId ? ingredient(s.targetId) : null;
  const stores = storeNames(state.db.ingredients);
  const base = Number(s.price) || 0;
  const bought = Number(s.bought) || 0;

  /* Two steps, because a barcode identifies a product and a meal asks for an
     ingredient. First what kind of thing this is, then which one of them. */
  const here = known && s.productId ? productById(known, s.productId) : null;
  const making = !known || s.productId === "__new__";

  const productText = (p) =>
    `${p.name || "Unnamed"}${p.store ? ` at ${p.store}` : ""} · £${money(p.pricePerPack)}`;
  const whichText = !known
    ? ""
    : here
    ? productText(here)
    : "Something new";

  const was = here ? Number(here.pricePerPack) || 0 : 0;
  const delta =
    here && base > 0 && was > 0 && Math.abs(base - was) > 0.004
      ? `<p class="mt-0 mb-8 muted">Was £${money(was)}, so that is ${
          base > was ? "up" : "down"
        } £${money(Math.abs(base - was))}.</p>`
      : known && making
      ? `<p class="mt-0 mb-8 muted">A new kind of ${esc(
          known.name
        )}. What you already have priced is left alone.</p>`
      : "";

  // what the packs in the trolley actually cost, deal included
  const spend = bought > 0 ? packCost({ pricePerPack: base, offer: s.offer }, bought) : 0;
  const full = bought * base;
  // the trolley is counted in packs, stock is kept in portions
  const stockNow = here ? productStock(here) : 0;
  const perPack = here ? packPortions(here) : Math.max(0.5, Number(s.portions) || 1);
  const adding = bought * perPack;

  return shell(
    here ? esc(here.name || known.name) : known ? `New ${esc(known.name)}` : "New barcode",
    known
      ? "Say which one this is, then update its price and add what you put in the trolley."
      : "This barcode is new. Fill it in and it is saved when you tap the button.",
    `
    ${s.err ? `<div class="err">${esc(s.err)}</div>` : ""}
    <label class="mb-8 field"><span class="eyebrow">Barcode</span>
      <input class="inp code" value="${esc(s.code)}" data-act="setScanCode"></label>

    <label class="mb-8 field"><span class="eyebrow">This is a kind of</span>
      ${pickBtn(known ? known.name : "A new item", 'data-act="pickScanTarget"', "What kind of thing this is")}</label>

    ${
      known
        ? `<label class="mb-8 field"><span class="eyebrow">Which one</span>
             ${pickBtn(whichText, 'data-act="pickScanProduct"', "Which one")}</label>`
        : `<label class="mb-8 field"><span class="eyebrow">Call the item</span>
             <input class="inp" value="${esc(s.name)}" placeholder="Cheddar" data-act="setScanName"></label>`
    }

    ${
      making
        ? `<div class="mb-8 grid2">
             <label class="field"><span class="eyebrow">${
               known ? "What it is called" : "What this one is called"
             }</span>
               <input class="inp" value="${esc(s.productName)}" placeholder="Cathedral City"
                 data-act="setScanProductName"></label>
             <label class="field"><span class="eyebrow">Portions per pack</span>
               <input class="inp mono" type="number" step="0.5" min="0.5" value="${s.portions}"
                 data-act="setScanPortions"></label>
           </div>`
        : `<label class="mb-8 field"><span class="eyebrow">Portions per pack</span>
             <input class="inp mono" type="number" step="0.5" min="0.5" value="${trim2(perPack)}"
               data-act="setScanPortions"></label>`
    }

    <label class="mb-8 field"><span class="eyebrow">Shop you are in</span>
      <input class="inp" list="fb-scan-stores" value="${esc(s.store)}" placeholder="Leave blank to sort later"
        data-act="setScanStore">
      <datalist id="fb-scan-stores">${stores
        .map((st) => `<option value="${esc(st)}"></option>`)
        .join("")}</datalist></label>

    <label class="field mb-4"><span class="eyebrow">Shelf price £ per pack, if you have it</span>
      <input class="inp mono" type="number" step="0.01" min="0" inputmode="decimal"
        value="${s.price}" placeholder="Leave blank: the receipt will fill it in" data-act="setScanPrice"></label>
    ${delta}

    ${offerEditor({ pricePerPack: base, offer: s.offer }, { kind: "setScanOfferKind", field: "setScanOfferField" })}

    <div class="subcard">
      <div class="row">
        <div class="grow">
          <span class="d-block eyebrow">In the trolley</span>
          <span class="muted">${
            here
              ? `${trim2(stockNow)} portion${Math.abs(stockNow - 1) < 0.001 ? "" : "s"} of it in stock`
              : "Nothing of this one in stock yet"
          }</span>
        </div>
        <button class="btn small ghost" data-act="lessScanBought">&minus;</button>
        <span class="minw-24 ta-c fw7 fs16 num">${bought}</span>
        <button class="btn small ghost" data-act="moreScanBought">+</button>
      </div>
      ${
        bought > 0
          ? `<p class="mt-8 mb-0 muted">That is £${money(spend)}${
              full - spend > 0.004 ? `, saving £${money(full - spend)} on the offer` : ""
            }. ${bought} pack${bought === 1 ? "" : "s"} at ${trim2(perPack)} a pack is ${trim2(
              adding
            )} portions, so its stock goes to ${trim2(stockNow + adding)} on save.</p>`
          : `<p class="mt-8 mb-0 muted">Packs in the trolley. Leave at 0 to record the price only.</p>`
      }
    </div>

    <button class="btn solid wide" data-act="saveScan">${
      bought > 0
        ? `Save and add ${trim2(adding)} portions to stock`
        : base > 0
        ? "Save price"
        : "Save"
    }</button>
    <p class="muted">Saving binds this barcode to that one thing, so next time the scan comes
    straight here. A meal asking for ${esc(
      (known && known.name) || "the item"
    )} in general can be satisfied by any of them.</p>`
  );
}

/* The backup is read by people as often as it is pasted back, and a flat
   array in the order things happened to be created is hard to check against a
   shopping trip. Ordered the same way the Items tab groups them: by the shop
   the list would send you to, alphabetical within each, unassigned first so
   anything unfiled is obvious. Restoring is unaffected, since nothing anywhere
   depends on the order of this array. */
function backupJson(db) {
  const ordered = groupByStore(db.ingredients).flatMap((g) => g.items);
  const seen = new Set(ordered.map((i) => i.id));
  return JSON.stringify(
    // anything grouping somehow missed is kept rather than quietly dropped
    { ...db, ingredients: [...ordered, ...db.ingredients.filter((i) => !seen.has(i.id))] },
    null,
    2
  );
}

function sheetSettings(s) {
  const set = state.settings;
  const on = (p) => (set.provider === p ? " checked" : "");
  const configured = set.owner && set.repo && set.token;

  const themeBtn = (key, label) =>
    `<button data-act="setTheme" data-theme="${key}" data-on="${set.theme === key ? 1 : 0}">${label}</button>`;

  /* The swatch shows the colour itself and a tick in whatever writing that
     colour takes, so the choice previews the contrast it will produce. */
  const current = HEX.test(set.accent || "") ? set.accent : "#9184d9";
  const swatches = ACCENTS.map((a) => {
    const on = (set.accent || "") === a.hex;
    const shown = a.hex || "#9184d9";
    return `<button class="swatch${on ? " on" : ""}" data-act="setAccent" data-accent="${a.hex}"
      style="background:${shown};color:${onAccent(shown)}" title="${a.name}"
      aria-label="${a.name}"${on ? ' aria-current="true"' : ""}>${on ? '<i class="ph ph-check"></i>' : ""}</button>`;
  }).join("");

  const flag = (key, label, note) => `<div class="row mb-12">
      <span class="grow"><span class="fw6">${label}</span><br>
        <span class="muted">${note}</span></span>
      <button class="pill${set[key] ? " on" : ""}" data-act="toggleFlag" data-key="${key}">${
    set[key] ? "On" : "Off"
  }</button>
    </div>`;

  const repoBox = set.showRepo
    ? `
    <div class="mb-12 grid2">
      <label class="field"><span class="eyebrow">Owner</span>
        <input class="inp" value="${esc(set.owner)}" placeholder="your-username" data-act="setSetting" data-key="owner"></label>
      <label class="field"><span class="eyebrow">Repo</span>
        <input class="inp" value="${esc(set.repo)}" placeholder="shop-data" data-act="setSetting" data-key="repo"></label>
    </div>
    <div class="mb-12 grid2">
      <label class="field"><span class="eyebrow">File path</span>
        <input class="inp" value="${esc(set.path)}" data-act="setSetting" data-key="path"></label>
      <label class="field"><span class="eyebrow">Branch</span>
        <input class="inp" value="${esc(set.branch)}" data-act="setSetting" data-key="branch"></label>
    </div>
    <label class="mb-12 field"><span class="eyebrow">Access token</span>
      <input class="inp code" type="password" value="${esc(set.token)}" placeholder="github_pat_…"
        data-act="setSetting" data-key="token"></label>

    <h3>Receipt and label reading</h3>
    <span class="d-block mb-8 eyebrow">Try first</span>
    <div class="mb-12 row">
      <label class="row grow"><input type="radio" name="prov" value="gemini" data-act="setProvider"${on("gemini")}> Gemini</label>
      <label class="row grow"><input type="radio" name="prov" value="anthropic" data-act="setProvider"${on("anthropic")}> Claude</label>
    </div>
    <div class="mb-12 grid2">
      <label class="field"><span class="eyebrow">Gemini key</span>
        <input class="inp code" type="password" value="${esc(set.geminiKey)}" placeholder="AIza…"
          data-act="setSetting" data-key="geminiKey"></label>
      <label class="field"><span class="eyebrow">Gemini model</span>
        <input class="inp mono" value="${esc(set.geminiModel)}" data-act="setSetting" data-key="geminiModel"></label>
    </div>
    <div class="mb-12 grid2">
      <label class="field"><span class="eyebrow">Anthropic key</span>
        <input class="inp code" type="password" value="${esc(set.anthropicKey)}" placeholder="sk-ant-…"
          data-act="setSetting" data-key="anthropicKey"></label>
      <label class="field"><span class="eyebrow">Claude model</span>
        <input class="inp mono" value="${esc(set.anthropicModel)}" data-act="setSetting" data-key="anthropicModel"></label>
    </div>
    <p class="mt-0 muted">When the first is busy or down, the other is tried, if it has a key.
      Scanned barcodes are looked up on Open Food Facts before any of this, which needs no key.</p>

    <h3>Manual backup</h3>
    <textarea class="inp code" data-act="setBackup" spellcheck="false">${esc(backupJson(state.db))}</textarea>
    <div class="gap-8 mt-8 row">
      <button class="btn tonal grow" data-act="copyBackup">Copy</button>
      <button class="btn tonal grow" data-act="restoreBackup">Restore</button>
      <button class="btn danger" data-act="resetAll">Reset</button>
    </div>
    <p class="muted">Keys and tokens stay on this device and are never written into the shared database.</p>`
    : "";

  /* What went wrong, kept so that "it stopped syncing at some point" can be
     answered rather than guessed at. Folded away, because on a good week it is
     empty and nobody should have to look at an empty box. */
  const problems = logEntries();
  const problemBox = fold(
    "problems",
    "Problems",
    problems.length
      ? `${problems.length} recorded, last ${esc(ago(problems[0].at))}`
      : "none recorded",
    problems.length
      ? `<div class="mb-8 card">${problems
          .slice(0, 20)
          .map(
            (e) => `<div class="logrow">
              <div class="row"><span class="fw6 grow">${esc(e.what)}</span>
                <span class="muted num">${esc(ukTime(e.at))}</span></div>
              ${e.detail ? `<div class="why num">${esc(e.detail)}</div>` : ""}
            </div>`
          )
          .join("")}</div>
        ${problems.length > 20 ? `<p class="muted">${problems.length - 20} older ones are in the copy.</p>` : ""}
        <div class="gap-8 row">
          <button class="btn tonal grow" data-act="copyLog">Copy all of it</button>
          <button class="btn ghost" data-act="clearLog">Clear</button>
        </div>
        <p class="muted">A failed save, a sync that could not reach GitHub, a screen that would
        not draw. Copy this if something needs explaining: it carries the app version and the
        browser, and nothing about what you eat.</p>`
      : `<p class="muted">Nothing has gone wrong since this was last cleared. Failed saves,
         syncing that cannot reach GitHub and screens that will not draw are all recorded here,
         so a problem that fixed itself can still be looked at afterwards.</p>`
  );

  /* Install to the home screen. What can be offered depends on the browser:
     Chromium hands over a real prompt, iOS Safari has none so the manual route
     is all there is, and once installed there is nothing left to offer. */
  const installBox = standalone()
    ? `
    <h3>Install this app</h3>
    <p class="mt-0 mb-16 muted">Installed. You are running it as its own app,
    not a browser tab.</p>`
    : install.prompt
    ? `
    <h3>Install this app</h3>
    <button class="btn solid wide" data-act="installApp">Install to home screen</button>
    <p class="mt-8 mb-16 muted">Adds it to your home screen and app list, and
    runs it in its own window with no browser bar. Your data stays on this device either way.</p>`
    : iOS
    ? `
    <h3>Install this app</h3>
    <p class="mt-0 mb-16 muted">In Safari, tap the <strong>Share</strong> button, then
    <strong>Add to Home Screen</strong>. It then opens as its own app, with no browser bar.</p>`
    : `
    <h3>Install this app</h3>
    <p class="mt-0 mb-16 muted">From the browser menu, choose <strong>Install app</strong>
    or <strong>Add to Home screen</strong> to run it in its own window with no browser bar. If that is
    not offered, the app is either already installed or open over an insecure connection.</p>`;

  const version = `
    <h3>This copy of the app</h3>
    <div class="gap-8 row">
      <span class="muted grow num">${
        build.version ? esc(build.version) : "asking the offline copy\u2026"
      }</span>
      <button class="btn tonal" data-act="checkUpdate"${s.checking ? " disabled" : ""}>${
    s.checking ? "Checking\u2026" : "Check for an update"
  }</button>
    </div>
    <p class="muted">The app fetches itself fresh whenever there is signal, so this should look
    after itself. The button is for when you want to be sure.</p>`;

  const codeCount = storedCodes().list.length;
  const sync = `
    <div class="row gap-8 mb-8">
      <button class="btn tonal grow" data-act="pullNow"${configured ? "" : " disabled"}>Restore from database</button>
      <button class="btn solid grow" data-act="pushNow"${configured ? "" : " disabled"}>Update database</button>
    </div>
    <p class="muted mt-0 mb-16">${
      configured
        ? `${esc(set.owner)}/${esc(set.repo)} &middot; last updated ${esc(ago(set.lastPush))}${
            set.lastPush ? ` (${esc(ukTime(set.lastPush))})` : ""
          }${isDirty() ? " &middot; <strong>unsaved changes</strong>" : ""}`
        : "No database connected yet."
    }</p>

    <label class="field mb-12"><span class="eyebrow">Your name, shown in the change log</span>
      <input class="inp" value="${esc(set.person)}" placeholder="Lee" data-act="setSetting" data-key="person"></label>

    ${flag("autoMerge", "Merge on opening", "Pick up the other person's changes automatically.")}
    ${flag("warnOnLeave", "Save when leaving", "Update the database as you close or switch away.")}

    <h3>Share this list</h3>
    <div class="row gap-8 mb-8">
      <button class="btn tonal grow" data-act="openInvite"${configured ? "" : " disabled"}>Invite someone</button>
      <button class="btn tonal grow" data-act="openJoin">Enter an invite</button>
    </div>
    <p class="muted mt-0 mb-8">${
      configured
        ? "An invite hands over this database and its token, so their phone needs no GitHub account."
        : "Connect a database below first, then you can invite someone with one code."
    }</p>
    <button class="btn ghost wide mb-8" data-act="openHelp">The long way, with their own token</button>

    <h3>Barcodes</h3>
    <button class="btn tonal wide mb-8" data-act="openCodes"${codeCount ? "" : " disabled"}>Show every barcode</button>
    <p class="muted mt-0 mb-16">${
      codeCount
        ? `${codeCount} stored, one after another, for a till or handset to scan.`
        : "None stored yet. Scan one onto an item from its Barcodes section."
    }</p>

    <button class="btn ghost wide head" data-act="toggleRepoBox">
      <span class="chev"><i class="ph ph-caret-${set.showRepo ? "down" : "right"}"></i></span> Database, keys and backup
    </button>
    ${repoBox}`;

  const look = `
    <h3 class="mt-0">Theme</h3>
    <div class="seg mb-12">
      ${themeBtn("light", "Light")}${themeBtn("dark", "Dark")}${themeBtn("system", "System")}
    </div>
    <h3>Accent colour</h3>
    <div class="swatches">${swatches}</div>
    <label class="row mb-8">
      <span class="grow muted">Or pick your own</span>
      <input class="pickcol" type="color" value="${esc(current)}" data-act="setAccent"
        aria-label="A colour of your own">
    </label>
    <p class="muted mt-0">${
      set.accent
        ? `Set to ${esc(set.accent)}. Writing on it is ${
            onAccent(set.accent) === "#161826" ? "dark" : "light"
          }, worked out from the colour rather than guessed.`
        : "Nocturne's own blurple."
    } This is kept on this device, like the theme, so you and anyone
    sharing the list can each have your own.</p>`;

  /* What the page sees of Back. A blank page after it cannot be diagnosed from
     outside, and the trail survives closing the app, so it can be read after
     the next time it goes wrong. */
  const trail = navEntries().slice().reverse();
  const backBox = fold(
    "back",
    "Back button",
    !inApp()
      ? "running in a browser tab, guard off"
      : history.state && history.state.fs === "app"
      ? "running as an app, guard on"
      : "running as an app, guard waiting for a tap",
    `<p class="muted mt-0 mb-8">Display mode <strong>${esc(displayMode())}</strong>. ${history.length} history entr${
      history.length === 1 ? "y" : "ies"
    }, and you are on the <strong>${esc((history.state && history.state.fs) || "original")}</strong> one.</p>
    ${
      trail.length
        ? trail
            .slice(0, 14)
            .map(
              (e) => `<div class="logrow">
                <div class="row"><span class="grow fw6">${esc(e.what)}</span>
                  <span class="muted num">${esc(ukTime(e.at))}</span></div>
                <div class="why num">${esc(navDetail(e))}</div>
              </div>`
            )
            .join("")
        : `<p class="muted">Nothing recorded yet.</p>`
    }
    <div class="row gap-8 mt-8">
      <button class="btn tonal grow" data-act="copyNav">Copy the trail</button>
      <button class="btn ghost" data-act="clearNav">Clear</button>
    </div>`
  );

  const about = `${installBox}${backBox}${problemBox}${version}`;

  const group = s.group === "look" || s.group === "about" ? s.group : "sync";
  const tab = (key, label) =>
    `<button data-act="setSettingsGroup" data-group="${key}" data-on="${group === key ? 1 : 0}">${label}</button>`;

  return shell(
    "Settings",
    configured ? "Restore before you edit, update when you are done." : "Connect a database below to sync and share.",
    `
    ${s.msg ? `<div class="${s.err ? "err" : "ok"}">${esc(s.msg)}</div>` : ""}
    <div class="seg wide mb-16">${tab("sync", "Sync")}${tab("look", "Appearance")}${tab("about", "About")}</div>
    ${group === "look" ? look : group === "about" ? about : sync}`
  );
}

/* One code carries the database details and the token, so joining is a scan
   rather than a GitHub morning. The warning is not boilerplate: this really
   does hand over write access, and it belongs next to the code itself. */
function sheetInvite(s) {
  let code = "";
  let err = "";
  try {
    code = makeInvite(state.settings);
  } catch (e) {
    err = e.message;
  }

  if (err) {
    return shell(
      "Invite someone",
      "Nothing to share yet.",
      `<div class="err">${esc(err)}</div>
       <button class="btn tonal wide" data-act="openSettings">Back to settings</button>`,
      true
    );
  }

  return shell(
    "Invite someone",
    "One code is all they need. No GitHub account, no token, no waiting for an invite to be accepted.",
    `
    ${s.msg ? `<div class="ok">${esc(s.msg)}</div>` : ""}
    <div class="subcard">
      ${qrSvg(code, { label: "Invite code" })}
    </div>
    <p class="mt-0 muted">On their phone: <strong>Settings</strong>, then
    <strong>Enter an invite</strong>, then <strong>Scan the code</strong>.</p>

    <label class="mb-8 field"><span class="eyebrow">Or send them this</span>
      <textarea class="h-invite inp code" readonly spellcheck="false"
        data-act="selectInvite">${esc(code)}</textarea></label>
    <button class="mb-12 btn tonal wide" data-act="copyInvite">Copy the code</button>

    <p class="muted"><strong>This code is a key to your list.</strong> Anyone holding it can read and
    change your prices, and it works until you change the token on GitHub. Show it to the person in
    front of you rather than posting it somewhere it will sit forever.</p>
    <button class="btn ghost wide" data-act="openSettings">Back to settings</button>`
  );
}

function sheetJoin(s) {
  return shell(
    "Enter an invite",
    "Scan the code on the other phone, or paste one you were sent.",
    `
    ${s.err ? `<div class="err">${esc(s.err)}</div>` : ""}
    ${s.msg ? `<div class="ok">${esc(s.msg)}</div>` : ""}
    <button class="mb-12 btn solid wide" data-act="scanInvite">Scan the code</button>
    <label class="mb-8 field"><span class="eyebrow">Or paste the code</span>
      <textarea class="h-invite inp code" placeholder="FS1." spellcheck="false"
        data-act="setJoinCode">${esc(s.code || "")}</textarea></label>
    <button class="btn tonal wide" data-act="applyJoin">Join this list</button>
    <p class="muted">Joining replaces whichever database this phone was pointed at, and pulls their
    list in. Nothing you have is thrown away: the two are merged, and the higher stock count wins.</p>
    <label class="mt-8 field"><span class="eyebrow">Your name, so they can see who changed what</span>
      <input class="inp" value="${esc(state.settings.person)}" placeholder="Sam"
        data-act="setSetting" data-key="person"></label>`
  );
}

/* Every barcode stored, one per code, for scanning at a till one after
   another. A code copied to another shop is the same tin, so it shows once with
   both shops. Products with no code are left out, and the count of them says so. */
function storedCodes() {
  const byCode = new Map();
  let without = 0;
  for (const ing of state.db.ingredients) {
    for (const product of productsOf(ing)) {
      const codes = (product.barcodes || []).filter(Boolean);
      if (!codes.length) without += 1;
      for (const code of codes) {
        const e = byCode.get(code) || { code, item: ing.name, kind: "", shops: [] };
        // the product's own name only where it says more than the item's
        if (!e.kind && product.name && norm(product.name) !== norm(ing.name)) e.kind = product.name;
        if (product.store && !e.shops.includes(product.store)) e.shops.push(product.store);
        byCode.set(code, e);
      }
    }
  }
  const list = [...byCode.values()].sort(
    (a, b) => a.item.localeCompare(b.item, "en", { sensitivity: "base" }) || a.code.localeCompare(b.code)
  );
  return { list, without };
}

function sheetCodes() {
  const { list, without } = storedCodes();
  const room = { width: Math.min(window.innerWidth || 390, 560) - 34 };
  const rows = list
    .map((e) => {
      const bc = barcodeFor(e.code);
      return `<div class="codeitem">
        <p class="codename">${esc(e.item)}${e.kind ? ` &middot; ${esc(e.kind)}` : ""}${
        e.shops.length ? ` <span class="muted">at ${esc(e.shops.join(", "))}</span>` : ""
      }</p>
        ${bc ? codeCard(bc, room) : `<div class="err mb-0">${esc(e.code)} has characters a barcode cannot carry.</div>`}
      </div>`;
    })
    .join("");
  return shell(
    "Every barcode",
    list.length
      ? `${list.length} stored. Turn the brightness up and hold each one flat to the scanner.`
      : "None stored yet.",
    `${
      without
        ? `<p class="why mt-0 mb-16">${without} ${without === 1 ? "item has" : "items have"} no barcode stored, so ${
            without === 1 ? "it is" : "they are"
          } left out.</p>`
        : ""
    }
    ${list.length ? rows : `<p class="muted">Scan one onto an item from its Barcodes section.</p>`}
    <button class="btn ghost wide mt-8" data-act="openSettings">Back to settings</button>`
  );
}

function sheetHelp() {
  const set = state.settings;
  const owner = esc(set.owner || "your-username");
  const repo = esc(set.repo || "shop-data");

  return shell(
    "Sharing the long way",
    "About ten minutes for them, most of it waiting for GitHub.",
    `
    <p class="muted"><strong>Only do this if they need their own token.</strong> For a phone in the
    same room, <strong>Invite someone</strong> on the settings screen does the whole job with one
    code and no GitHub account. This way is for when you want each person's access revocable
    separately, at the cost of the setup below.</p>

    <h3>1. Invite them</h3>
    <ol>
      <li>Open <code>github.com/${owner}/${repo}</code></li>
      <li><strong>Settings</strong>, then <strong>Collaborators</strong> in the left menu</li>
      <li><strong>Add people</strong>, type their GitHub username, send the invite</li>
      <li>They accept it from their email or from GitHub notifications</li>
    </ol>

    <h3>2. They make a token</h3>
    <p class="muted">A token lets the app save on their behalf. It is theirs, not yours, and
    you never see it.</p>
    <ol>
      <li>They open <code>github.com/settings/personal-access-tokens/new</code></li>
      <li>Name it anything, set expiry to the longest offered</li>
      <li><strong>Resource owner:</strong> choose <strong>${owner}</strong>, not their own name</li>
      <li><strong>Repository access:</strong> Only select repositories, then <strong>${repo}</strong></li>
      <li><strong>Permissions:</strong> Repository permissions, find <strong>Contents</strong>, set to <strong>Read and write</strong></li>
      <li>Generate, then copy the token straight away. GitHub shows it once</li>
    </ol>

    <h3>3. They set up the app</h3>
    <ol>
      <li>Open this same web address on their phone</li>
      <li><strong>Settings</strong>, open <strong>Database, keys and backup</strong></li>
      <li>Owner <code>${owner}</code>, Repo <code>${repo}</code>, paste their token</li>
      <li>Put their name in the name box, so changes are labelled</li>
      <li>Tap <strong>Restore from database</strong> to pull everything down</li>
      <li>Add to Home screen from the browser menu</li>
    </ol>

    <h3>How it stays in step</h3>
    <ul>
      <li>Opening the app checks for their changes and merges them.</li>
      <li>Prices merge per item, whoever priced it most recently wins.</li>
      <li>Items, barcodes and meals are combined, never dropped.</li>
      <li>Stock takes the higher count, since a bought pack is real.</li>
      <li>The meal plan cannot be combined, so it comes from whoever saved last. Agree who owns it.</li>
    </ul>

    <h3>If something looks wrong</h3>
    <ul>
      <li><strong>Token rejected:</strong> it expired, or Resource owner was set to them instead of ${owner}.</li>
      <li><strong>Not found:</strong> they have not accepted the invite yet.</li>
      <li><strong>Their changes missing:</strong> they need to tap Update database, or leave Save when leaving on.</li>
    </ul>

    <p class="muted">Removing someone: take them off Collaborators on GitHub, and their token stops
    working. If instead you shared a code from <strong>Invite someone</strong>, that one token is the
    key for everybody, so revoking means making a new token on GitHub and re-inviting whoever stays.</p>
    <button class="mt-12 btn tonal wide" data-act="openSettings">Back to settings</button>`,
    true
  );
}

/* ---------------------------- camera overlay --------------------------- */
/* Kept out of the render tree: a rebuild would tear down the video stream. */

let cam = null;

function closeCamera() {
  if (cam) {
    if (cam.handle) cam.handle.stop();
    cam.el.remove();
    cam = null;
  }
}

async function openCamera(title, onCode, opts = {}) {
  closeCamera();
  const qr = opts.formats === QR_FORMATS;
  const el = document.createElement("div");
  el.className = "scrim";
  el.innerHTML = `<div class="sheet">
    <button class="btn small ghost close" data-cam="close">Close</button>
    <h2>${esc(title)}</h2>
    <p class="mt-0 muted">${
      qr ? "Point this phone at the code on the other one." : "Hold the barcode inside the frame."
    }</p>
    <div class="scanner">
      <video playsinline muted></video><div class="reticle"></div>
      <div class="hint">${qr ? "Looking for a code" : "Looking for a barcode"}</div>
      <button class="btn small torch" data-cam="torch">Light</button>
    </div>
    <label class="field"><span class="eyebrow">${qr ? "Or paste the code" : "Or type the number"}</span>
      <input class="inp code"${qr ? "" : ' inputmode="numeric"'} placeholder="${
      qr ? "FS1." : "5010000000000"
    }" data-cam="manual"></label>
    <button class="mt-8 btn solid wide" data-cam="useManual">${
      qr ? "Use this code" : "Use this number"
    }</button>
  </div>`;
  document.body.appendChild(el);
  cam = { el, handle: null, onCode, torchOn: false };

  const hint = el.querySelector(".hint");
  const handle = await startScan(
    el.querySelector("video"),
    (code) => {
      // an invite code is far too long to splash across the hint line
      hint.textContent = code.length > 24 ? code.slice(0, 24) + "\u2026" : code;
      if (navigator.vibrate) navigator.vibrate(40);
      const cb = cam && cam.onCode;
      closeCamera();
      if (cb) cb(code);
    },
    (err) => {
      hint.textContent = "Camera unavailable";
      const note = document.createElement("div");
      note.className = "err";
      note.textContent = err.message;
      el.querySelector(".sheet").prepend(note);
    },
    (status) => {
      hint.textContent = status;
    },
    opts.formats
  );
  if (cam) cam.handle = handle;
}

/* Swipe between the five pages.

   The page is drawn one tab at a time and the window carries the scroll, so
   this does not park all five on a track; it reads the gesture, and on a
   decisive horizontal drag hands over to the next tab and slides the new
   page in from the side it came from. A drag that is mostly vertical is
   left alone, so the list still scrolls normally, and a drag starting on a
   field, a sheet or the tab bar is ignored outright. */
function installSwipe() {
  let x0 = null, y0 = null, locked = null, id = null;
  const THRESH = 60;

  const startable = (t) =>
    !t.closest(".sheet, .scrim, .tabs, input, textarea, select, .scanner");

  addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!startable(e.target)) return;
    x0 = e.clientX; y0 = e.clientY; locked = null; id = e.pointerId;
  }, { passive: true });

  addEventListener("pointermove", (e) => {
    if (x0 === null || e.pointerId !== id) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (locked === null && Math.abs(dx) + Math.abs(dy) > 12) {
      locked = Math.abs(dx) > Math.abs(dy) * 1.4 ? "x" : "y";
    }
  }, { passive: true });

  const end = (e) => {
    if (x0 === null || e.pointerId !== id) return;
    const dx = e.clientX - x0;
    const wasX = locked === "x";
    x0 = y0 = id = null; locked = null;
    if (!wasX || Math.abs(dx) < THRESH) return;
    const at = TAB_ORDER.indexOf(state.tab);
    const to = TAB_ORDER[at + (dx < 0 ? 1 : -1)];
    if (!to) return;
    goToTab(to, dx < 0 ? 1 : -1);
  };
  addEventListener("pointerup", end, { passive: true });
  addEventListener("pointercancel", () => { x0 = y0 = id = null; locked = null; }, { passive: true });
}

/* Moving to a tab, optionally from a direction. Each page keeps its own
   scroll, because coming back to a long list at someone else's position is
   disorienting. */
const tabScroll = {};
function goToTab(to, dir) {
  tabScroll[state.tab] = window.scrollY;
  state.tab = to;
  state.sheet = null;
  draw();
  window.scrollTo(0, tabScroll[to] || 0);
  if (!dir) return;
  const el = document.querySelector(".wrap");
  if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  el.animate(
    [{ transform: `translateX(${dir * 26}px)`, opacity: 0.4 }, { transform: "none", opacity: 1 }],
    { duration: 220, easing: "cubic-bezier(.32,.72,0,1)" }
  );
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-cam]");
  if (!btn || !cam) return;
  const what = btn.dataset.cam;
  if (what === "close") closeCamera();
  if (what === "torch" && cam.handle) {
    cam.torchOn = !cam.torchOn;
    cam.handle.torch(cam.torchOn);
  }
  if (what === "useManual") {
    const value = cam.el.querySelector('[data-cam="manual"]').value.trim();
    if (!value) return;
    const cb = cam.onCode;
    closeCamera();
    if (cb) cb(value);
  }
});

/* Load an item into scan-sheet state. Offers are copied rather than
   referenced, so editing the sheet does not mutate the item before saving. */
function scanState(code, hit, keep = {}) {
  /* Which product is being edited, in order of how much it is worth trusting:
     the barcode, since it names one exact thing; then one already chosen; then
     the one this ingredient is normally bought as. */
  const byCode = hit && code ? findProductByBarcode(hit, code) : null;
  const asked = hit && keep.productId ? productById(hit, keep.productId) : null;
  /* A product you named beats one the barcode found. Both shops' entries carry
     the same barcode, so the lookup cannot tell them apart and would keep
     snapping back to whichever is listed first. */
  const here = asked || byCode || (hit ? chooseProduct(hit) : null);

  /* The same tin has the same barcode everywhere, so once it is recorded at
     two shops a scan cannot say which one you are standing in. Ask, rather
     than taking the first and writing tonight's price onto the wrong shop. */
  const matches = findAllByBarcode(state.db.ingredients, code);
  const ambiguous = matches.length > 1 && !keep.chose;

  if (ambiguous) {
    return {
      kind: "scanned",
      code: code || "",
      matches: matches.map((m) => ({ ingId: m.ing.id, productId: m.product.id })),
      // nothing is chosen yet, and nothing is editable until it is
      targetId: "",
      productId: "",
      name: "",
      productName: "",
      portions: 1,
      store: "",
      price: "",
      offer: null,
      bought: 0,
      err: "",
    };
  }

  return {
    kind: "scanned",
    code: code || "",
    matches: matches.map((m) => ({ ingId: m.ing.id, productId: m.product.id })),
    chose: true,
    targetId: hit ? hit.id : "",
    productId: here ? here.id : hit ? "__new__" : "",
    // the ingredient's name, when this is a whole new kind of thing
    name: keep.name || "",
    // the product's own name, which is what a shelf label actually says
    productName: keep.productName || "",
    portions: here ? packPortions(here) : keep.portions || 1,
    store: here ? here.store : keep.store || "",
    price: here ? String(here.pricePerPack || "") : "",
    offer: here && here.offer ? { ...here.offer } : null,
    bought: 0,
    err: "",
  };
}

/* ------------------------------- receipts ------------------------------ */

const filePicker = (() => {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.setAttribute("capture", "environment");
  input.style.display = "none";
  document.body.appendChild(input);
  return (onFile) => {
    input.value = "";
    input.onchange = () => {
      const f = input.files && input.files[0];
      if (f) onFile(f);
    };
    input.click();
  };
})();

function receiptRow(line, store) {
  const res = resolveLine(line, state.db.ingredients);
  // No match means something you have not recorded yet, and adding it is
  // nearly always what you want. Ignoring it silently loses the shop.
  const unmatched = !res.id;
  const ing = res.id ? ingredient(res.id) : null;
  /* The shop is known, so the product usually is too: the barcode said so, or
     its printed name matches one you already buy there, or that shop only
     sells you one of these. Otherwise it is something new under that kind. */
  const product =
    res.productId || (ing ? (resolveProduct(ing, store, line.name) || {}).id || "__new__" : "");

  return {
    raw: line.name,
    price: Number(line.unitPrice) || 0,
    qty: Number(line.qty) || 1,
    targetId: unmatched ? "__new__" : res.id,
    productId: unmatched ? "" : product,
    why: unmatched ? "nothing matched, so it will be added" : res.why,
    confident: res.confident,
    use: true,
    outdated: false,
    barcode: "",
    offerKind: line.offerKind || "none",
    offerQty: Number(line.offerQty) || 3,
    offerTotal: Number(line.offerTotal) || 0,
    newName: titleise(tidyProductName(line.name)),
    newProductName: titleise(tidyProductName(line.name)),
    newPortions: 1,
    // Stock stays derived from the receipt's quantity until you touch it, so
    // changing which item a line points at re-derives rather than going stale.
    stockAdd: 0,
    stockTouched: false,
  };
}

/* A receipt is evidence of a price on the day it was printed, not today. An
   older receipt must never walk back a price corrected since, so any line
   whose item was updated after the receipt date is switched off, with the
   reason shown rather than the line quietly vanishing.

   The comparison is by day. A receipt from this afternoon and a correction
   made this morning are treated as equal standing, because a receipt carries
   no time and guessing one would only annoy. */
function refreshRows(rows, date) {
  return rows.map((r) => {
    const ing = r.targetId && r.targetId !== "__new__" ? ingredient(r.targetId) : null;
    // Compared against the price this line would actually overwrite. A
    // three-week-old Asda receipt has nothing to say about the Tesco cheddar
    // and must not be blocked by it, but it must not walk back the Asda one.
    const product = ing && r.productId && r.productId !== "__new__"
      ? productById(ing, r.productId)
      : null;
    const outdated = !!(product && isEarlierDay(date, product.priceUpdated));
    if (outdated === r.outdated) return r;
    // Only lines whose standing actually changed are touched, so a line
    // switched off by hand stays off. Correcting the date, though, removes the
    // reason this line was switched off, so it comes back on with it.
    return { ...r, outdated, use: outdated ? false : !!r.targetId };
  });
}

/* One pack's worth of portions for whatever a receipt line points at, at the
   shop the receipt came from, since that is the pack being bought. */
function rowPackPortions(r) {
  if (r.targetId === "__new__" || r.productId === "__new__") {
    return Math.max(0.5, Number(r.newPortions) || 1);
  }
  const ing = r.targetId ? ingredient(r.targetId) : null;
  if (!ing) return 1;
  return packPortions(productById(ing, r.productId) || chooseProduct(ing));
}

/* Portions this line puts into stock. A receipt is read after shopping to
   update prices, and "Got it" on the List tab is where a trolley becomes
   stock, so a receipt adds nothing by default and each line starts at zero.
   Bump it up on a line where the receipt is the moment you want to stock it. */
function rowStock(r) {
  if (r.stockTouched) return Math.max(0, Number(r.stockAdd) || 0);
  return 0;
}

/* Step a line's stock by one pack, since a receipt counts in packs even
   though the number in the box is portions. */
function bumpRowStock(i, dir) {
  const rows = state.sheet.rows.slice();
  const r = rows[i];
  if (!r) return;
  const next = Math.max(0, rowStock(r) + dir * rowPackPortions(r));
  rows[i] = { ...r, stockAdd: Math.round(next * 100) / 100, stockTouched: true };
  setSheet({ ...state.sheet, rows });
}

/* ---------------------------- nutrition labels ------------------------- */

/* What a worked-out sizing changes on the product. Kept in one place so the
   figure previewed in the sheet is the one that gets saved. */
function sizingChanges(sizing) {
  if (!sizing) return {};
  const out = { packAmount: sizing.packAmount, packUnit: sizing.packUnit };
  if (sizing.portionGrams > 0) {
    out.portionBy = "weight";
    out.portionGrams = sizing.portionGrams;
  }
  if (sizing.portionsPerPack > 0) out.portionsPerPack = sizing.portionsPerPack;
  return out;
}

async function shootLabel(id, productId) {
  const ing = ingredient(id);
  const product = productOf(id, productId);
  if (!ing || !product) return;

  setSheet({ kind: "label", id, productId, busy: true, err: "" });
  filePicker(async (file) => {
    try {
      const out = await readNutrition(state.settings, file);
      saidFallback(out);
      const read = labelToPer100(out);
      setSheet({
        kind: "label",
        id,
        productId,
        busy: false,
        err: read ? "" : "No nutrition panel came back. Try filling the frame with the table itself.",
        out,
        values: read ? read.values : null,
        why: read ? read.why : "",
        warn: !!(read && read.warn),
        /* The photograph usually shows enough to size a portion as well, and
           without one these figures cannot reach a plate. Offer it rather
           than making them go and work it out, but never apply it silently. */
        // the product is passed in so a pack size you already recorded wins
        // over the one the label happens to be printed for
        sizing: labelSizing(out, product),
      });
    } catch (err) {
      setSheet({ kind: "label", id, productId, busy: false, err: err.message });
    }
  });
}

function sheetLabel(s) {
  const ing = ingredient(s.id);
  const product = productOf(s.id, s.productId);
  if (!ing || !product) return "";

  const inner = [];
  if (s.err) inner.push(`<div class="err">${esc(s.err)}</div>`);
  if (s.busy) {
    inner.push(`<p class="muted">${s.lookup ? "Looking up the barcode" : "Reading the label"}\u2026</p>`);
  }

  if (s.values) {
    const out = s.out || {};
    const unit = out.packUnit === "ml" || product.packUnit === "ml" ? "ml" : "g";
    /* Editable, because a photograph of a curved foil packet under supermarket
       lighting is a good guess and not a fact. Correcting a misread digit here
       costs one tap; noticing it a week later on the Food tab means finding
       the item, opening it, and unfolding nutrition to fix a number whose
       origin you have long forgotten. */
    const box = (key, label, suffix) =>
      `<label class="field"><span class="eyebrow">${label}</span>
        <input class="inp mono" type="number" step="0.1" min="0" inputmode="decimal"
          value="${trim2(s.values[key])}" data-act="setLabelValue" data-field="${key}"
          aria-label="${label} per 100${unit}${suffix}"></label>`;

    inner.push(`<div class="subcard">
      <span class="d-block mb-8 eyebrow">Per 100${unit}, correct anything it misread</span>
      <div class="mb-8 grid2">${box("kcal", "Calories", " in kcal")}${box(
      "protein",
      "Protein g",
      ""
    )}</div>
      <div class="grid2">${box("carbs", "Carbs g", "")}${box("fat", "Fat g", "")}</div>
      <p class="mt-8 mb-0 why">From ${esc(s.why)}.${
        s.edited ? " Changed by hand since." : ""
      }</p>
    </div>`);

    if (s.warn) {
      inner.push(`<p class="muted">Check these before saving. The label gave a serving column with no
        weight against it, so there is nothing to convert it to per 100${unit} with.</p>`);
    }

    /* What it will come to on a plate, worked out now, so a wrong portion size
       is obvious here rather than three screens away on the Food tab. */
    const sizing = s.sizing;
    const use = sizing && s.useSize !== false;
    const after = use ? { ...product, ...sizingChanges(sizing) } : product;
    const grams = gramsPerPortion(after);

    if (grams > 0) {
      const kcal = ((s.values.kcal || 0) * grams) / 100;
      inner.push(`<p class="muted">A ${trim2(Math.round(grams))}${unit} portion works out at
        <strong>${Math.round(kcal)} kcal</strong>${
        portionsPer(after) > 0 ? `, and a pack holds ${trim2(portionsPer(after))}` : ""
      }.</p>`);
    } else {
      inner.push(`<p class="muted">This product has no portion weight yet, so these will not count
        towards a day until you set a pack size and a portion on it.</p>`);
    }

    if (sizing) {
      const changes = sizingChanges(sizing);
      const same = Object.entries(changes).every(([k, v]) =>
        typeof v === "number" ? Math.abs((Number(product[k]) || 0) - v) < 0.01 : product[k] === v
      );
      if (!same) {
        inner.push(`<label class="mb-8 row">
          <input type="checkbox" data-act="toggleLabelSize"${s.useSize === false ? "" : " checked"}>
          <span class="grow">Also set the pack size to ${trim2(sizing.packAmount)}${esc(
          sizing.packUnit
        )}${
          sizing.portionGrams
            ? `, with a ${trim2(sizing.portionGrams)}${esc(sizing.packUnit)} portion`
            : ""
        }, from ${esc(sizing.why)}</span></label>`);
        /* The raw against cooked gap gets its own sentence. It is the one
           thing here that looks like an error until it is explained. */
        if (sizing.note) inner.push(`<p class="mt-0 mb-8 why">${esc(sizing.note)}</p>`);
      }
    }

    inner.push(`<div class="row">
      <button class="btn solid grow" data-act="applyLabel">Save to ${esc(
        product.name || ing.name
      )}</button>
      <button class="btn tonal" data-act="shootLabel" data-id="${s.id}" data-product="${esc(
      s.productId
    )}">${s.out && s.out.source === "off" ? "Photo instead" : "Retake"}</button>
    </div>`);
  } else if (!s.busy) {
    inner.push(`<button class="btn solid wide" data-act="shootLabel" data-id="${s.id}"
      data-product="${esc(s.productId)}">Take a photo</button>`);
  }

  return shell(
    "Nutrition label",
    `${s.lookup || (s.out && s.out.source === "off") ? "Looked up by barcode for" : "Point the camera at the panel on"} ${esc(product.name || ing.name)}${
      product.store ? ` from ${esc(product.store)}` : ""
    }. Figures are stored exactly as the label prints them, per 100g or 100ml.`,
    inner.join("")
  );
}

async function shootReceipt() {
  filePicker(async (file) => {
    setSheet({ ...state.sheet, busy: true, err: "" });
    try {
      const out = await readReceipt(state.settings, file);
      saidFallback(out);
      // an unreadable date falls back to today, which flags nothing as old
      const date = out.date || today();
      const store = canonicalStore(out.store, storeNames(state.db.ingredients));
      setSheet({
        kind: "receipt",
        busy: false,
        err: out.lines.length ? "" : "No product lines came back. Try a flatter photo with the whole receipt in frame.",
        store,
        date,
        dateRead: !!out.date,
        rows: refreshRows(out.lines.map((line) => receiptRow(line, store)), date),
      });
    } catch (err) {
      setSheet({ ...state.sheet, busy: false, err: err.message });
    }
  });
}

function applyReceipt() {
  const s = state.sheet;
  // the day on the receipt, not today, or a shop entered a week late would
  // outrank every correction made in between
  const stamp = dayOf(s.date) || today();
  const rows = s.rows.filter((r) => r.use && r.targetId && r.price > 0);
  let created = 0;
  let updated = 0;
  let stocked = 0;
  let stockedItems = 0;
  let addedProducts = 0;

  commit((db) => {
    for (const r of rows) {
      const alias = norm(r.raw);
      let target = r.targetId;
      let fresh = false;

      if (target === "__new__") {
        const wanted = (r.newName || "").trim() || titleise(r.raw);
        /* Typing the name of something already kept files this under it
           rather than starting a second one. Without this, "Milk" typed on a
           receipt would sit beside the Milk already there, holding its own
           stock that no meal ever counts. */
        const same = db.ingredients.find((i) => norm(i.name) === norm(wanted));
        if (same) {
          target = same.id;
        } else {
          // The receipt genuinely tells us the shop, so that one is not a guess.
          const made = newIngredient(s.store, wanted);
          made.updatedAt = stamp;
          // the product is built once below, for every case, so that a blank
          // product name cannot leave two of them under the same new item
          made.products = [];
          made.id = uniqueId(made.name, db.ingredients.map((i) => i.id));
          db.ingredients.push(made);
          target = made.id;
          fresh = true;
          created += 1;
        }
      }
      if (!fresh) updated += 1;

      const idx = db.ingredients.findIndex((i) => i.id === target);
      if (idx < 0) continue;
      const ing = { ...db.ingredients[idx] };

      /* The price belongs to one product of that ingredient, not to the
         ingredient itself. Buying a different cheddar therefore adds a cheddar
         to the cheddar you already have, instead of a second Cheddar that no
         meal knows about and whose stock never counts. */
      const wantNew = r.targetId === "__new__" || r.productId === "__new__";
      const existing = wantNew ? null : (ing.products || []).find((x) => x.id === r.productId);
      const product = existing
        ? { ...existing }
        : newProduct((r.newProductName || "").trim() || tidyProductName(r.raw) || ing.name, s.store, {
            // something new starts from the pack size of one already priced
            portionsPerPack: Math.max(0.5, Number(r.newPortions) || packPortions(chooseProduct(ing))),
          });
      // a brand new ingredient always brings a product, and the count above
      // already says so, so only count one added under something you had
      if (!existing && !fresh) addedProducts += 1;

      // An offer price must not overwrite the base price, or the base price
      // drifts down every time a promotion runs and never comes back up.
      // The kind matters: a card price applies to a single pack, a multibuy
      // does not, so storing a multibuy as a card price understates singles.
      if (r.offerKind === "loyalty") {
        product.offer = { kind: "loyalty", price: r.price, ends: "" };
        if (!product.pricePerPack) product.pricePerPack = r.price;
      } else if (r.offerKind === "multibuy" && r.offerQty > 1 && r.offerTotal > 0) {
        product.offer = { kind: "multibuy", qty: r.offerQty, price: r.offerTotal, ends: "" };
        // With no base price on record the deal rate is the only number we
        // have. It shows in the editor so it can be corrected.
        if (!product.pricePerPack) product.pricePerPack = r.offerTotal / r.offerQty;
      } else {
        product.pricePerPack = r.price;
      }
      product.priceUpdated = stamp;
      if (r.barcode) product.barcodes = [...new Set([...(product.barcodes || []), r.barcode])];

      // Stock is in portions and sits on the product, because a meal is
      // allowed to ask for this one specifically. The line was pre-filled from
      // the receipt's quantity and may have been corrected.
      const add = rowStock(r);
      if (add > 0) {
        product.stockPortions = (Number(product.stockPortions) || 0) + add;
        // buying it settles whatever was on the list by hand
        ing.extraPacks = 0;
        stocked += add;
        stockedItems += 1;
      }
      ing.products = [...(ing.products || []).filter((x) => x.id !== product.id), product];
      ing.updatedAt = stamp;
      // the wording is remembered against the ingredient, since that is what
      // the next receipt has to find first
      ing.aliases = [...new Set([...(ing.aliases || []), alias])];
      db.ingredients[idx] = ing;
    }
  });

  state.sheet = null;
  flash(
    "ok",
    `${updated} price${updated === 1 ? "" : "s"} updated${
      created ? `, ${created} new item${created === 1 ? "" : "s"} added` : ""
    }${
      addedProducts
        ? `, ${addedProducts} new thing${addedProducts === 1 ? "" : "s"} to buy under items you already had`
        : ""
    }${
      stockedItems
        ? `, ${trim2(stocked)} portions into stock across ${stockedItems} item${
            stockedItems === 1 ? "" : "s"
          }`
        : ""
    }.`
  );
}

/* --------------------------------- sync -------------------------------- */

/* On open, see whether the shared file has moved on since this device last
   pulled. Merging is almost always what you want, so with autoMerge on it
   just happens and reports what changed; otherwise a banner offers it. */
let checking = false;

async function checkForChanges() {
  const set = state.settings;
  if (!set || !set.owner || !set.repo || !set.token) return;
  if (checking) return;
  checking = true;
  try {
    const { db, sha } = await pull(set);
    if (!db) return;

    /* Whether the file has moved is decided by the file itself. Comparing the
       snapshot's timestamp against when this device last pulled compared two
       phones' clocks, and a phone running a few minutes slow than the other
       pushed changes that looked older than they were and were never picked
       up. The sha changes when, and only when, the contents change. */
    if (sha && sha === set.lastSha) return;

    state.incoming = { at: db.updatedAt || "", who: db.lastPushedBy || "", db, sha };
    if (set.autoMerge) {
      await acceptIncoming(true);
    } else {
      draw();
    }
  } catch (err) {
    /* Offline should never block the app from opening, and in a supermarket it
       is the normal case, so this stays quiet on screen. It does not stay
       quiet in the log: a token that expired three weeks ago looks exactly
       like no signal from here, and that is how syncing stops without anybody
       noticing. */
    note("Could not check the shared list", err);
  } finally {
    checking = false;
  }
}

async function acceptIncoming(quiet) {
  const incoming = state.incoming;
  if (!incoming) return;
  const { db: merged, notes } = mergeSnapshots(state.db, incoming.db);
  state.db = merged;
  state.incoming = null;
  await saveDb(state.db);
  state.settings = {
    ...state.settings,
    lastPull: new Date().toISOString(),
    lastSha: incoming.sha || state.settings.lastSha || "",
  };
  await saveSettings(state.settings);

  const bits = [];
  if (notes.added) bits.push(`${notes.added} new${notes.added === 1 ? "" : "s"}`);
  if (notes.updated) bits.push(`${notes.updated} updated`);
  if (notes.removed) bits.push(`${notes.removed} removed`);
  const who = incoming.who ? `${incoming.who}'s` : "Their";
  flash(
    "ok",
    bits.length
      ? `${who} changes merged: ${bits.join(", ")}.`
      : `${who} changes merged.`
  );
  if (!quiet) draw();
}

/* Take an invite. The joiner usually has a list of their own already, so this
   merges rather than replaces, on the same rules as any other pull. */
async function joinList(code) {
  let invite;
  try {
    invite = readInvite(code);
  } catch (err) {
    setSheet({ ...state.sheet, err: err.message, msg: "" });
    return;
  }

  setSheet({ ...state.sheet, err: "", msg: "Connecting…" });
  const before = state.settings;
  state.settings = {
    ...before,
    owner: invite.owner,
    repo: invite.repo,
    path: invite.path,
    branch: invite.branch,
    token: invite.token,
    // a different database entirely, so what this device last saw means nothing
    lastPull: "",
    lastPush: "",
    lastSha: "",
  };
  await saveSettings(state.settings);

  try {
    const { db, sha } = await pull(state.settings);
    if (!db) {
      setSheet({
        ...state.sheet,
        err: "",
        msg: "Connected, but there is no list there yet. Ask them to tap Update database, then try again.",
      });
      return;
    }

    const { db: merged, notes } = mergeSnapshots(state.db, db);
    state.db = merged;
    await saveDb(state.db);
    state.settings = { ...state.settings, lastPull: new Date().toISOString(), lastSha: sha || "" };
    await saveSettings(state.settings);

    const bits = [];
    if (notes.added) bits.push(`${notes.added} item${notes.added === 1 ? "" : "s"} picked up`);
    if (notes.updated) bits.push(`${notes.updated} price${notes.updated === 1 ? "" : "s"} newer than yours`);
    state.sheet = null;
    flash(
      "ok",
      `Joined ${invite.from ? invite.from + "'s" : "the shared"} list${bits.length ? `: ${bits.join(", ")}` : ""}.`
    );
  } catch (err) {
    // put the old connection back rather than stranding them on a broken one
    state.settings = before;
    await saveSettings(state.settings);
    setSheet({ ...state.sheet, err: `${err.message} Nothing was changed.`, msg: "" });
  }
}

async function pullNow() {
  setSheet({ ...state.sheet, msg: "Pulling…", err: false });
  try {
    const { db, sha } = await pull(state.settings);
    if (!db) {
      setSheet({ ...state.sheet, msg: "No file there yet. Push first to create it.", err: false });
      return;
    }

    // Merge rather than replace. Someone else may have priced things since
    // your last pull, and overwriting would silently discard their work.
    const { db: merged, notes } = mergeSnapshots(state.db, db);
    state.db = merged;
    await saveDb(state.db);
    state.settings = {
      ...state.settings,
      lastPull: new Date().toISOString(),
      lastSha: sha || "",
    };
    await saveSettings(state.settings);

    const bits = [];
    if (notes.added) bits.push(`${notes.added} new`);
    if (notes.updated) bits.push(`${notes.updated} newer than yours`);
    if (notes.removed) bits.push(`${notes.removed} they removed`);
    if (notes.kept) bits.push(`${notes.kept} of yours kept`);
    bits.push(`meal plan from ${notes.planFrom === "remote" ? "the repo" : "this device"}`);
    setSheet({ ...state.sheet, msg: `Merged: ${bits.join(", ")}.`, err: false });
  } catch (err) {
    setSheet({ ...state.sheet, msg: err.message, err: true });
  }
}

async function pushNow() {
  setSheet({ ...state.sheet, msg: "Pushing…", err: false });
  try {
    let remoteNewer = false;
    try {
      const { db, sha } = await pull(state.settings);
      // the file has moved since this device last saw it, whoever moved it
      if (db && sha && state.settings.lastSha && sha !== state.settings.lastSha) remoteNewer = true;
    } catch (err) {
      /* a missing file is fine, push will create it */
    }
    if (remoteNewer) {
      setSheet({
        ...state.sheet,
        msg: "Someone has pushed since your last pull. Tap Pull first, which merges their changes with yours, then push.",
        err: true,
      });
      return;
    }
    state.db.lastPushedBy = (state.settings.person || "").trim();
    const { sha } = await push(state.settings, state.db);
    state.settings = {
      ...state.settings,
      lastPush: new Date().toISOString(),
      lastPull: new Date().toISOString(),
      lastSha: sha || "",
    };
    await saveSettings(state.settings);
    setSheet({ ...state.sheet, msg: "Pushed. Git now holds this snapshot.", err: false });
  } catch (err) {
    setSheet({ ...state.sheet, msg: err.message, err: true });
  }
}

/* ------------------------------- actions ------------------------------- */

const actions = {
  dialogYes,
  dialogNo,
  pickChoose: (el) => closePicker(el.dataset.value),
  pickCancel: () => closePicker(null),
  showCode: (el) => {
    state.showCode = { code: el.dataset.code, name: el.dataset.name };
    draw();
  },
  closeCode: () => {
    state.showCode = null;
    draw();
  },
  setPickerQuery: (el) => {
    if (state.picker) state.picker.query = el.value;
  },
  setDialogValue: (el) => {
    if (state.dialog && state.dialog.input) state.dialog.input.value = el.value;
  },
  undoToast: () => {
    const t = state.toast;
    state.toast = null;
    clearTimeout(toastTimer);
    if (t && t.undo) t.undo();
    else draw();
  },

  tab: (el) => {
    state.flash = null;
    goToTab(el.dataset.tab, 0);
  },
  closeSheet: () => setSheet(null),
  openSettings: () => setSheet({ kind: "settings", msg: "", err: false, group: state.sheet && state.sheet.kind === "settings" ? state.sheet.group : "sync" }),
  setSettingsGroup: (el) => setSheet({ ...state.sheet, group: el.dataset.group }),
  openReceipt: () => setSheet({ kind: "receipt", busy: false, err: "", store: "", rows: null }),

  openPlanSettings: () => {
    state.flash = null;
    setSheet({ kind: "planSettings" });
  },

  /* A new week: the plan slides back seven days, so the Saturday after the old
     week becomes the first day of the new one and keeps whatever was planned on
     it. Repeating copies the week that finished into the new week's empty places
     only, so that leftovers day is never overwritten, and leaves the one-day
     edits behind: they belonged to that day. If the app was not opened for a
     while this moves on as many weeks as it takes to reach today. */
  moveOn: (el) => {
    const keep = el.dataset.keep === "1";
    const start = state.db.planStart;
    if (!start) return;
    const weeks = Math.max(1, Math.floor(daysBetween(start, today()) / WEEK));
    const before = state.db.plan;
    let repeated = 0;
    commit((db) => {
      const next = shiftPlan(db.plan, weeks * WEEK).plan;
      if (keep) {
        for (let i = 0; i < WEEK; i += 1) {
          for (const slot of SLOTS) {
            const was = slotPair(before[i], slot.key);
            const now = slotPair(next[i], slot.key);
            const filled = [now[0] || was[0], now[1] || was[1]];
            repeated += filled.filter(Boolean).length - now.filter(Boolean).length;
            next[i][slot.key] = filled;
          }
        }
      }
      db.plan = next;
      db.planStart = localDay(planDate(start, weeks * WEEK));
      touchPlan(db);
    });
    state.showPast = false;
    flash(
      "ok",
      `Moved on to the week of ${longDate(planDate(state.db.planStart, 0))}.${
        repeated ? ` ${repeated} meal${repeated === 1 ? "" : "s"} repeated from the last one.` : ""
      }`
    );
  },

  togglePast: () => {
    state.showPast = !state.showPast;
    draw();
  },

  copyLog: async () => {
    const text = logText(build.version || "");
    try {
      await navigator.clipboard.writeText(text);
      flash("ok", "Copied. Paste it wherever it needs reading.");
    } catch (err) {
      /* Clipboard access is refused often enough on phones that failing here
         must not lose the thing you were trying to copy. */
      setSheet({ ...state.sheet, msg: text, err: false });
    }
  },
  clearLog: () => {
    clearLog();
    draw();
  },
  copyNav: async () => {
    const text = navText();
    try {
      await navigator.clipboard.writeText(text);
      flash("ok", "Copied. Paste it wherever it needs reading.");
    } catch (err) {
      setSheet({ ...state.sheet, msg: text, err: false });
    }
  },
  clearNav: () => {
    try {
      localStorage.removeItem(NAV_KEY);
    } catch (err) {
      /* nothing useful to do about a storage that will not forget */
    }
    draw();
  },

  /* Go shopping starts with the check of the cupboard, since that is what is
     done before every shop. It remembers what the list came to, so that finishing
     can say what the count did to the total, and it can be skipped. */
  goShopping: () =>
    setSheet({ kind: "stock", startedAt: new Date().toISOString(), before: state.calc.total, shop: true }),

  startShopping: () => {
    state.sheet = null;
    return setShopping({ startedAt: now(), trolley: [] });
  },

  doneShopping: async () => {
    const total = trolleyTotal(shopping());
    await setShopping(null);
    flash("ok", total > 0 ? `Shopping done. £${money(total)} went in the trolley.` : "Shopping done.");
    const yes = await confirmDialog({
      title: "Scan the receipt now?",
      text: "It updates the prices and matches what you bought.",
      ok: "Scan receipt",
      cancel: "Not now",
      danger: false,
    });
    if (yes) actions.openReceipt();
  },

  editBudget: async () => {
    const said = await askDialog({
      title: "Budget for the week",
      label: "The most the shop should come to, in £",
      value: String(state.db.budget),
      type: "number",
      ok: "Set it",
    });
    if (said === null) return;
    commit((db) => {
      db.budget = Math.max(0, Number(said) || 0);
    });
  },

  setStockCount: (el) => {
    const value = el.dataset.value !== undefined ? el.dataset.value : el.value;
    patchProduct(el.dataset.id, el.dataset.product, {
      stockPortions: Math.max(0, Number(value) || 0),
      stockCheckedAt: now(),
    });
  },
  // the figure was already right, and saying so is itself worth recording
  confirmStock: (el) =>
    patchProduct(el.dataset.id, el.dataset.product, { stockCheckedAt: now() }),

  finishStocktake: async () => {
    const s = state.sheet;
    const before = s && typeof s.before === "number" ? s.before : null;
    const counted = state.db.ingredients
      .flatMap(productsOf)
      .filter((p) => (p.stockCheckedAt || "") >= (s ? s.startedAt : "")).length;
    state.sheet = null;
    draw();
    const after = state.calc.total;
    const moved = before === null ? 0 : after - before;
    flash(
      "ok",
      counted === 0
        ? "Nothing counted, so the list is unchanged."
        : `${counted} counted. The list is ${
            Math.abs(moved) < 0.005
              ? "unchanged at"
              : `£${money(Math.abs(moved))} ${moved > 0 ? "more" : "less"}, at`
          } £${money(after)}.`
    );
    if (s && s.shop) await setShopping({ startedAt: now(), trolley: [] });
  },

  openScan: () =>
    openCamera("Scan an item", (code) => {
      const found = findByBarcode(state.db.ingredients, code);
      setSheet(scanState(code, found && found.ing));
    }),

  setScanCode: (el) => {
    const code = el.value.trim();
    const found = findByBarcode(state.db.ingredients, code);
    if (found && found.ing.id !== state.sheet.targetId) {
      setSheet({ ...scanState(code, found.ing), bought: state.sheet.bought });
      return;
    }
    setSheet({ ...state.sheet, code });
  },
  pickScanMatch: (el) => {
    const hit = ingredient(el.dataset.id);
    if (!hit) return;
    setSheet({
      ...scanState(state.sheet.code, hit, { chose: true, productId: el.dataset.product }),
      bought: state.sheet.bought,
    });
  },

  pickScanTarget: async () => {
    const id = await pickItem({
      title: "What kind of thing is it?",
      current: state.sheet.targetId || "",
      lead: [{ id: "", name: "A new item", detail: "Not one you keep yet" }],
    });
    if (id === null) return;
    const hit = id ? ingredient(id) : null;
    // pull that shop's price and offer in, so you edit what it really has
    setSheet({
      ...scanState(state.sheet.code, hit, { chose: true, store: state.sheet.store }),
      bought: state.sheet.bought,
    });
  },
  pickScanProduct: async () => {
    const hit = state.sheet.targetId ? ingredient(state.sheet.targetId) : null;
    if (!hit) return;
    const value = await pickOne({
      title: `Which ${hit.name}?`,
      current: state.sheet.productId,
      options: [{ id: "__new__", name: "Something new", detail: "Another kind, bought as its own product" }].concat(
        productsOf(hit).map((p) => ({
          id: p.id,
          name: p.name || "Unnamed",
          detail: `${p.store ? `at ${p.store} · ` : ""}£${money(p.pricePerPack)} a pack`,
        }))
      ),
    });
    if (value === null) return;
    if (value === "__new__") {
      /* Another kind of the same thing. Keep what has been typed and drop the
         price, since the price on screen belongs to a different product. */
      setSheet({ ...state.sheet, productId: "__new__", price: "", offer: null });
      return;
    }
    // an existing one: load its shop, price and pack size, so you edit what it has
    setSheet({
      ...scanState(state.sheet.code, hit, { productId: value }),
      name: state.sheet.name,
      bought: state.sheet.bought,
    });
  },
  setScanProductName: (el) => setSheet({ ...state.sheet, productName: el.value }),
  setScanName: (el) => setSheet({ ...state.sheet, name: el.value }),
  setScanPortions: (el) => setSheet({ ...state.sheet, portions: Math.max(0.5, Number(el.value) || 1) }),
  setScanStore: (el) => {
    /* Just the shop for the thing being edited. It must not reload from
       anywhere, or the existing product is pulled back in and overwritten
       instead of a new one being added beside it. */
    setSheet({
      ...state.sheet,
      store: canonicalStore(el.value, storeNames(state.db.ingredients)),
    });
  },
  setScanPrice: (el) => setSheet({ ...state.sheet, price: el.value }),

  setScanOfferKind: (el) => {
    const kind = el.value;
    if (!kind) {
      setSheet({ ...state.sheet, offer: null });
      return;
    }
    const prev = state.sheet.offer || {};
    const next = { kind, ends: prev.ends || "" };
    if (kind === "loyalty") next.price = prev.price || 0;
    if (kind === "multibuy") { next.qty = prev.qty || 2; next.price = prev.price || 0; }
    if (kind === "xfory") { next.qty = prev.qty || 3; next.pay = prev.pay || 2; }
    setSheet({ ...state.sheet, offer: next });
  },
  setScanOfferField: (el) => {
    if (!state.sheet.offer) return;
    const field = el.dataset.field;
    const value = field === "ends" ? el.value : Number(el.value) || 0;
    setSheet({ ...state.sheet, offer: { ...state.sheet.offer, [field]: value } });
  },
  moreScanBought: () => setSheet({ ...state.sheet, bought: (Number(state.sheet.bought) || 0) + 1 }),
  lessScanBought: () =>
    setSheet({ ...state.sheet, bought: Math.max(0, (Number(state.sheet.bought) || 0) - 1) }),

  saveScan: () => {
    const s = state.sheet;
    /* The price is optional. Prices are not usually typed in the shop: the
       receipt brings them when you get home and finds this product by its
       barcode. An item saved without one is marked never priced, which is true,
       and what the receipt then fills in. */
    const typed = Number(s.price);
    const priced = Number.isFinite(typed) && typed > 0;
    const price = priced ? typed : 0;
    const bought = Math.max(0, Number(s.bought) || 0);
    const offer = cleanOffer(s.offer);
    const portions = Math.max(0.5, Number(s.portions) || 1);

    /* An existing kind of thing: this either updates one of its products or
       adds another one alongside, and either way the rest are left alone. */
    if (s.targetId) {
      const ing = ingredient(s.targetId);
      if (!ing) return;
      const wantNew = s.productId === "__new__";
      const existing = wantNew ? null : productById(ing, s.productId);
      const name = (s.productName || "").trim() || (existing && existing.name) || ing.name;

      // the id is built from the name and shop, so it moves when either does
      const nextId = productKey(name, s.store);
      const product = {
        ...(existing || newProduct(name, s.store)),
        id: nextId,
        name,
        store: s.store,
        // with no price typed, what is already recorded stands
        pricePerPack: priced ? price : existing ? existing.pricePerPack : 0,
        priceUpdated: priced ? now() : existing ? existing.priceUpdated : "",
        offer,
        portionsPerPack: portions,
        barcodes: [...new Set([...((existing && existing.barcodes) || []), s.code].filter(Boolean))],
      };
      const added = bought * packPortions(product);
      product.stockPortions = (Number(product.stockPortions) || 0) + added;
      // buying it settles this product's own hand-added packs too
      if (bought > 0) product.extraPacks = 0;

      const before = existing ? Number(existing.pricePerPack) || 0 : 0;
      commit((db) => {
        const i = db.ingredients.findIndex((x) => x.id === ing.id);
        if (i < 0) return;
        const was = db.ingredients[i];
        db.ingredients[i] = {
          ...was,
          updatedAt: now(),
          products: [
            ...(was.products || []).filter(
              (x) => x.id !== product.id && x.id !== (existing && existing.id)
            ),
            product,
          ],
          preferredProductId:
            existing && was.preferredProductId === existing.id
              ? product.id
              : was.preferredProductId,
          // buying it settles whatever was on the list by hand
          extraPacks: bought > 0 ? 0 : was.extraPacks,
        };
      });
      state.sheet = null;

      const delta = price - before;
      const moved =
        priced && existing && before > 0 && Math.abs(delta) > 0.004
          ? `, ${delta > 0 ? "up" : "down"} £${money(Math.abs(delta))}`
          : existing
          ? ""
          : `, a new kind of ${ing.name}`;
      const said = priced ? `${product.name} now £${money(price)}${moved}` : `${product.name} saved, with its price to come from the receipt`;
      flash(
        "ok",
        bought > 0
          ? `${said}. ${bought} pack${bought === 1 ? "" : "s"}, ${trim2(added)} portions, added to stock.`
          : `${said}.`
      );
      askForLabel(ing.id, product.id);
      return;
    }

    const name = (s.name || "").trim();
    if (!name) {
      setSheet({ ...s, err: "Say what kind of thing this is." });
      return;
    }
    const made = newIngredient(s.store, name);
    made.updatedAt = now();
    made.products = [
      newProduct((s.productName || "").trim() || name, s.store, {
        pricePerPack: price,
        portionsPerPack: portions,
        priceUpdated: priced ? now() : "",
        offer,
        barcodes: s.code ? [s.code] : [],
        stockPortions: bought * portions,
      }),
    ];
    made.id = uniqueId(name, state.db.ingredients.map((i) => i.id));
    commit((db) => db.ingredients.push(made));
    state.sheet = null;
    const at = priced ? ` at £${money(price)}` : ", with its price to come from the receipt";
    flash(
      "ok",
      bought > 0
        ? `${made.name} added${at}, ${trim2(made.products[0].stockPortions)} portions in stock.`
        : `${made.name} added${at}.`
    );
    askForLabel(made.id, made.products[0].id);
  },

  bought: async (el) => {
    const ing = ingredient(el.dataset.id);
    if (!ing) return;
    // packs off a particular shelf, portions onto that particular thing
    const packs = Number(el.dataset.packs) || 0;
    const product = productOf(ing.id, el.dataset.product) || chooseProduct(ing);
    if (!product) return;
    // the loose "any of it" packs ride on the cheapest shelf, so buying that one settles them
    const rides = product.id === (chooseProduct(ing) || {}).id;
    const was = { stock: product.stockPortions, own: product.extraPacks, loose: ing.extraPacks };
    const entry = { id: uid(), cost: Number(el.dataset.cost) || 0 };

    const set = (stock, own, loose) =>
      commit((db) => {
        const i = db.ingredients.findIndex((x) => x.id === ing.id);
        if (i < 0) return;
        const cur = db.ingredients[i];
        db.ingredients[i] = {
          ...cur,
          updatedAt: now(),
          ...(rides ? { extraPacks: loose } : {}),
          products: (cur.products || []).map((p) =>
            p.id === product.id ? { ...p, stockPortions: stock, extraPacks: own } : p
          ),
        };
      });

    // buying also settles this product's own hand-added packs
    set(productStock(product) + packs * packPortions(product), 0, 0);
    // in a shop, what it cost goes in the trolley, which is what the bar shows
    if (shopping()) await setShopping({ ...shopping(), trolley: [...shopping().trolley, entry] });
    toast(`${ing.name} bought`, () => {
      set(was.stock, was.own, was.loose);
      if (shopping()) setShopping({ ...shopping(), trolley: shopping().trolley.filter((t) => t.id !== entry.id) });
    });
  },

  moreStockPack: (el) => {
    const ing = ingredient(el.dataset.id);
    const product = ing && (productOf(ing.id, el.dataset.product) || chooseProduct(ing));
    if (!product) return;
    patchProduct(ing.id, product.id, {
      stockPortions: productStock(product) + packPortions(product),
    });
  },
  lessStockPack: (el) => {
    const ing = ingredient(el.dataset.id);
    const product = ing && (productOf(ing.id, el.dataset.product) || chooseProduct(ing));
    if (!product) return;
    patchProduct(ing.id, product.id, {
      stockPortions: Math.max(0, productStock(product) - packPortions(product)),
    });
  },

  toggleStore: (el) => toggleShut(el.dataset.which, el.dataset.store),
  setQuery: (el) => {
    state.query = el.value;
    draw();
  },
  clearQuery: () => {
    state.query = "";
    draw();
  },
  mergeIncoming: () => acceptIncoming(),
  setTheme: async (el) => {
    state.settings = { ...state.settings, theme: el.dataset.theme };
    await saveSettings(state.settings);
    applyTheme(state.settings.theme);
    draw();
  },
  setAccent: async (el) => {
    const hex = el.dataset.accent || el.value || "";
    state.settings = { ...state.settings, accent: HEX.test(hex) ? hex.toUpperCase() : "" };
    await saveSettings(state.settings);
    applyAccent(state.settings.accent);
    draw();
  },
  toggleFlag: async (el) => {
    const key = el.dataset.key;
    state.settings = { ...state.settings, [key]: !state.settings[key] };
    await saveSettings(state.settings);
    draw();
  },
  toggleSection: async (el) => {
    const kind = el.dataset.kind;
    const open = state.settings.openSections || [];
    state.settings = {
      ...state.settings,
      openSections: open.includes(kind) ? open.filter((k) => k !== kind) : [...open, kind],
    };
    await saveSettings(state.settings);
    draw();
  },
  setMealFilter: async (el) => {
    state.settings = { ...state.settings, mealFilter: el.dataset.filter };
    await saveSettings(state.settings);
    draw();
  },
  setListSort: async (el) => {
    state.settings = { ...state.settings, listSort: el.dataset.sort };
    await saveSettings(state.settings);
    draw();
  },
  openListItem: (el) => setSheet({ kind: "listItem", id: el.dataset.id, productId: el.dataset.product || "" }),
  setProductAisle: (el) =>
    patchProduct(el.dataset.id, el.dataset.product, { aisle: el.value.trim() }),
  setItemSort: async (el) => {
    state.settings = { ...state.settings, itemSort: el.dataset.sort };
    await saveSettings(state.settings);
    draw();
  },

  openHelp: () => setSheet({ kind: "help" }),

  openInvite: () => setSheet({ kind: "invite", msg: "" }),
  openCodes: () => setSheet({ kind: "codes" }),
  openJoin: () => setSheet({ kind: "join", code: "", err: "", msg: "" }),
  selectInvite: () => {},
  copyInvite: async () => {
    try {
      await navigator.clipboard.writeText(makeInvite(state.settings));
      setSheet({ ...state.sheet, msg: "Copied. Paste it straight into a message to them." });
    } catch (err) {
      setSheet({ ...state.sheet, msg: "Copy blocked. Press and hold the code above to select it." });
    }
  },
  setJoinCode: (el) => {
    state.sheet = { ...state.sheet, code: el.value };
  },
  scanInvite: () =>
    openCamera(
      "Scan an invite",
      (code) => setSheet({ kind: "join", code, err: "", msg: "" }),
      { formats: QR_FORMATS }
    ),
  applyJoin: () => joinList(state.sheet.code),
  lessExtra: (el) => {
    const ing = ingredient(el.dataset.id);
    if (!ing) return;
    const product = el.dataset.product ? productOf(ing.id, el.dataset.product) : null;
    if (product) {
      patchProduct(ing.id, product.id, { extraPacks: Math.max(0, (Number(product.extraPacks) || 0) - 1) });
      return;
    }
    patchIngredient(ing.id, { extraPacks: Math.max(0, (Number(ing.extraPacks) || 0) - 1) });
  },
  /* ---- hand-written lines ---- */

  openAdd: () => {
    state.reveal = "add-search";
    setSheet({ kind: "add", query: "", shop: "", newShop: false, msg: "", err: "" });
  },

  // one more pack of something you keep, riding on whichever shop is cheapest
  addFromSheet: async (el) => {
    const ing = ingredient(el.dataset.id);
    if (!ing) return;
    // a product named on the row is pinned to that exact thing
    const product = el.dataset.product ? productOf(ing.id, el.dataset.product) : null;
    const chosen = product || chooseProduct(ing);
    const packs = (Number(product ? product.extraPacks : ing.extraPacks) || 0) + 1;
    await openListShop((chosen && chosen.store) || "Unassigned");
    state.sheet = {
      ...state.sheet,
      msg: `${product ? `${ing.name} \u2013 ${product.name || "Unnamed"}` : ing.name} is on the list${packs > 1 ? `, ${packs} packs` : ""}.`,
      err: "",
    };
    if (product) patchProduct(ing.id, product.id, { extraPacks: packs });
    else patchIngredient(ing.id, { extraPacks: packs });
  },

  // a top-up that never went on the list: a pack straight into stock
  boughtFromSheet: (el) => {
    const ing = ingredient(el.dataset.id);
    const product = ing && (el.dataset.product ? productOf(ing.id, el.dataset.product) : chooseProduct(ing));
    if (!product) return;
    const was = product.stockPortions;
    const set = (stock) => patchProduct(ing.id, product.id, { stockPortions: stock });
    state.sheet = { ...state.sheet, msg: `${ing.name}: a pack is in stock.`, err: "" };
    set(productStock(product) + packPortions(product));
    toast(`${ing.name}: a pack into stock`, () => set(was));
  },

  pickAddShop: (el) =>
    setSheet({ ...state.sheet, shop: el.dataset.store || "", newShop: false, err: "" }),
  addShopNew: () => {
    state.reveal = "add-shop";
    setSheet({ ...state.sheet, shop: "", newShop: true, err: "" });
  },

  // something that is not one of your items, written straight onto a shop
  addWritten: async () => {
    const s = state.sheet;
    const text = writtenText(s).trim();
    if (!text) {
      setSheet({ ...s, msg: "", err: "Write what you want to add first." });
      return;
    }
    const store = s.shop ? canonicalStore(s.shop, listShops()) : "";
    await openListShop(store);
    state.sheet = {
      ...s,
      query: "",
      text: "",
      shop: store,
      newShop: false,
      msg: `\u201c${text}\u201d is on the list${store ? ` under ${store}` : ""}.`,
      err: "",
    };
    commit((db) => {
      db.jottings = [...(db.jottings || []), { id: uid(), store, text, at: now() }];
    });
  },

  /* Filing a written line against a shop. It keeps its text and its place in
     the order; only where you will pick it up changes. */
  fileJotting: (el) => {
    const id = el.dataset.id;
    const store = el.dataset.store || "";
    commit((db) => {
      const j = (db.jottings || []).find((x) => x.id === id);
      if (!j) return;
      j.store = store;
      j.at = now();
    });
  },

  fileJottingNew: async (el) => {
    const id = el.dataset.id;
    const named = await askDialog({ title: "Which shop?", label: "Shop", placeholder: "Boots", ok: "File it" });
    const store = canonicalStore((named || "").trim(), listShops());
    if (!store) return;
    commit((db) => {
      const j = (db.jottings || []).find((x) => x.id === id);
      if (!j) return;
      j.store = store;
      j.at = now();
    });
  },

  setJotting: (el) => {
    const id = el.dataset.id;
    const text = el.value.trim();
    commit((db) => {
      const j = (db.jottings || []).find((x) => x.id === id);
      if (!j) return;
      j.text = text;
      j.at = now();
    });
  },

  /* Striking one off removes it and nothing else. There is no pack behind it
     and no stock to credit, so the headstone is the whole job: without it the
     other phone writes it back on the next merge. */
  gotJotting: (el) => {
    const id = el.dataset.id;
    const line = (state.db.jottings || []).find((j) => j.id === id);
    if (!line) return;
    commit((db) => {
      db.jottings = (db.jottings || []).filter((j) => j.id !== id);
      markDeleted(db, "jot", id);
    });
    // put back with a newer stamp, which is what lets it outlive its own headstone
    toast(`${line.text || "That line"} struck off`, () =>
      commit((db) => {
        db.jottings = [...(db.jottings || []), { ...line, at: now() }];
      })
    );
  },

  clearExtra: (el) => {
    const ing = ingredient(el.dataset.id);
    if (!ing) return;
    const product = el.dataset.product ? productOf(ing.id, el.dataset.product) : null;
    // this exact product's own hand-added packs, and the loose "any of it" ones
    // only from the shelf they rode to, so one specific line does not wipe the
    // cheapest's hand-add too
    const ownWas = product ? product.extraPacks : undefined;
    const looseWas = ing.extraPacks;
    const clearOwn = !!(product && Number(product.extraPacks));
    const clearLoose = (!product || product.id === (chooseProduct(ing) || {}).id) && !!Number(ing.extraPacks);
    if (!clearOwn && !clearLoose) return;

    const set = (own, loose) =>
      commit((db) => {
        const i = db.ingredients.findIndex((x) => x.id === ing.id);
        if (i < 0) return;
        const cur = db.ingredients[i];
        db.ingredients[i] = {
          ...cur,
          updatedAt: now(),
          ...(clearLoose ? { extraPacks: loose } : {}),
          products: (cur.products || []).map((p) =>
            clearOwn && p.id === product.id ? { ...p, extraPacks: own } : p
          ),
        };
      });
    set(0, 0);
    toast(`${ing.name} taken off the list`, () => set(ownWas, looseWas));
  },

  /* ---- one product of an ingredient ---- */

  setProductName: (el) => {
    const ing = ingredient(el.dataset.id);
    const product = productOf(el.dataset.id, el.dataset.product);
    if (!ing || !product) return;
    renameProduct(ing, product, { name: el.value.trim() });
  },
  setProductStore: (el) => {
    const ing = ingredient(el.dataset.id);
    const product = productOf(el.dataset.id, el.dataset.product);
    if (!ing || !product) return;
    const store = canonicalStore(
      el.value,
      storeNames(state.db.ingredients).filter((n) => n !== product.store)
    );
    renameProduct(ing, product, { store });
  },
  setProductPrice: (el) =>
    patchProduct(el.dataset.id, el.dataset.product, {
      pricePerPack: Math.max(0, Number(el.value) || 0),
      priceUpdated: now(),
    }),
  setProductNumber: (el) => {
    const field = el.dataset.field;
    patchProduct(el.dataset.id, el.dataset.product, {
      [field]: Math.max(0, Number(el.value) || 0),
      // a hand-typed macro is a reading in its own right, and has to be
      // stamped or the other phone's older label would win the merge
      ...(PER100.includes(field) ? { nutritionUpdated: now() } : {}),
    });
  },
  shootLabel: (el) => shootLabel(el.dataset.id, el.dataset.product),
  lookupLabel: (el) => lookupLabel(el.dataset.id, el.dataset.product),

  toggleLabelSize: (el) => setSheet({ ...state.sheet, useSize: el.checked }),

  /* Correcting what the photograph read, before any of it is saved. The
     redraw is the point: the portion figure underneath is worked out from
     these, so a corrected calorie count moves it immediately and a wrong one
     is obvious here rather than on the Food tab a week later. */
  setLabelValue: (el) => {
    const s = state.sheet;
    if (!s || !s.values) return;
    setSheet({
      ...s,
      values: { ...s.values, [el.dataset.field]: Math.max(0, Number(el.value) || 0) },
      edited: true,
    });
  },

  applyLabel: () => {
    const s = state.sheet;
    if (!s || !s.values) return;
    const product = productOf(s.id, s.productId);
    // the four figures land under their per-100 names, never per portion
    const per100 = Object.fromEntries(NUTRIENTS.map((k) => [`${k}100`, s.values[k] || 0]));
    const size = s.sizing && s.useSize !== false ? sizingChanges(s.sizing) : {};
    patchProduct(s.id, s.productId, { ...per100, ...size, nutritionUpdated: now() });
    setSheet(null);
    flash(
      "ok",
      `Nutrition saved to ${(product && product.name) || "the product"}${
        s.edited ? ", with your corrections" : ""
      }.`
    );
  },

  setPackUnit: (el) =>
    patchProduct(el.dataset.id, el.dataset.product, { packUnit: el.value === "ml" ? "ml" : el.value === "g" ? "g" : "" }),

  /* Switching how a portion is defined seeds the other side from what is
     already known, so the figures do not lurch when you flip the toggle. */
  setPortionBy: (el) => {
    const product = productOf(el.dataset.id, el.dataset.product);
    if (!product) return;
    const to = el.dataset.by === "weight" ? "weight" : "count";
    const changes = { portionBy: to };
    if (to === "weight" && !(Number(product.portionGrams) > 0)) {
      const grams = gramsPerPortion(product);
      if (grams > 0) changes.portionGrams = Math.round(grams * 100) / 100;
    }
    if (to === "count" && !(Number(product.portionsPerPack) > 0)) {
      const count = portionsPer(product);
      if (count > 0) changes.portionsPerPack = Math.round(count * 100) / 100;
    }
    patchProduct(el.dataset.id, el.dataset.product, changes);
  },

  setMealBy: (el) => patchMealItem(el.dataset.id, Number(el.dataset.i), (it, ing) => switchBy(it, ing, el.dataset.by)),

  setMealGrams: (el) =>
    patchMealItem(el.dataset.id, Number(el.dataset.i), () => ({
      grams: Math.max(0, Number(el.value) || 0),
    })),

  /* The same product at another shop. Everything carries over except where
     you buy it and what it costs, because that is the only thing that
     actually differs, and retyping a label and a pack size is the tedious
     part. The barcode comes too: it is the same tin. */
  copyProduct: (el) => {
    const ing = ingredient(el.dataset.id);
    const from = productOf(el.dataset.id, el.dataset.product);
    if (!ing || !from) return;
    const made = copyToShop(from, productsOf(ing).map((p) => p.id));
    showProduct(made.id);
    commit((db) => {
      const i = db.ingredients.findIndex((x) => x.id === ing.id);
      if (i < 0) return;
      db.ingredients[i] = {
        ...db.ingredients[i],
        updatedAt: now(),
        products: [...(db.ingredients[i].products || []), made],
      };
    });
    flash("ok", "Copied. Set the shop and its price on the new one.");
  },

  pickMove: async (el) => {
    const toId = await pickItem({ title: "File it under", exclude: el.dataset.id });
    if (!toId) return;
    let done = null;
    forgetOpenProduct();
    commit((db) => {
      done = moveProduct(db, el.dataset.id, el.dataset.product, toId);
    });
    if (!done) return;
    /* Say what happened, because emptying the old ingredient removes it from
       the list entirely and that would otherwise look like a deletion. */
    flash(
      "ok",
      done.removedSource
        ? `Now filed under ${done.to}. ${done.from} had nothing else to buy, so that entry has gone.`
        : `${done.product.name || "It"} moved from ${done.from} to ${done.to}.`
    );
  },

  addProduct: (el) => {
    const ing = ingredient(el.dataset.id);
    if (!ing) return;
    // pack size copied from what it is bought as now, since the same thing in
    // two guises is usually a similar pack. Editable either way.
    const from = chooseProduct(ing);
    const made = newProduct("", "", { portionsPerPack: from ? from.portionsPerPack : 1 });
    made.id = uniqueId(made.id, productsOf(ing).map((p) => p.id));
    showProduct(made.id);
    commit((db) => {
      const i = db.ingredients.findIndex((x) => x.id === ing.id);
      if (i < 0) return;
      db.ingredients[i] = {
        ...db.ingredients[i],
        updatedAt: now(),
        products: [...(db.ingredients[i].products || []), made],
      };
    });
  },
  delProduct: async (el) => {
    const ing = ingredient(el.dataset.id);
    if (!ing || productsOf(ing).length < 2) return;
    const product = productOf(ing.id, el.dataset.product);
    const gone = (product && product.name) || "this one";
    const yes = await confirmDialog({
      title: `Stop buying ${ing.name} as ${gone}?`,
      text: `Meals that asked for ${gone} by name will take any ${ing.name} instead.`,
      ok: "Remove",
    });
    if (!yes) return;
    forgetOpenProduct();
    commit((db) => {
      markDeleted(db, "prod", ing.id, el.dataset.product);
      const i = db.ingredients.findIndex((x) => x.id === ing.id);
      if (i < 0) return;
      const was = db.ingredients[i];
      db.ingredients[i] = {
        ...was,
        updatedAt: now(),
        preferredProductId:
          was.preferredProductId === el.dataset.product ? "" : was.preferredProductId,
        products: (was.products || []).filter((p) => p.id !== el.dataset.product),
      };
      // a meal naming this one now means "any", which is better than nothing
      const names = (m) =>
        m.items.some((it) => it.ingredientId === ing.id && it.productId === el.dataset.product);
      db.meals = db.meals.map((m) =>
        names(m)
          ? {
              ...m,
              updatedAt: now(),
              items: m.items.map((it) =>
                it.ingredientId === ing.id && it.productId === el.dataset.product
                  ? { ...it, productId: "" }
                  : it
              ),
            }
          : m
      );
    });
  },
  pinProduct: (el) => {
    const ing = ingredient(el.dataset.id);
    if (!ing) return;
    const already = ing.preferredProductId === el.dataset.product;
    patchIngredient(ing.id, { preferredProductId: already ? "" : el.dataset.product });
  },

  setProductOfferKind: (el) => {
    const kind = el.value;
    if (!kind) {
      patchProduct(el.dataset.id, el.dataset.product, { offer: null });
      return;
    }
    const product = productOf(el.dataset.id, el.dataset.product);
    const prev = (product && product.offer) || {};
    const seed = { kind, ends: prev.ends || "" };
    if (kind === "loyalty") seed.price = prev.price || 0;
    if (kind === "multibuy") { seed.qty = prev.qty || 2; seed.price = prev.price || 0; }
    if (kind === "xfory") { seed.qty = prev.qty || 3; seed.pay = prev.pay || 2; }
    patchProduct(el.dataset.id, el.dataset.product, { offer: seed });
  },
  setProductOfferField: (el) => {
    const product = productOf(el.dataset.id, el.dataset.product);
    if (!product || !product.offer) return;
    const field = el.dataset.field;
    const value = field === "ends" ? el.value : Number(el.value) || 0;
    patchProduct(el.dataset.id, el.dataset.product, { offer: { ...product.offer, [field]: value } });
  },

  /* ---- the plan ---- */

  setPerson: async (el) => {
    const which = Number(el.dataset.person) || 0;
    commit((db) => {
      const people = [...(db.people || ["Person 1", "Person 2"])];
      people[which] = el.value.trim() || `Person ${which + 1}`;
      db.people = people;
      touchPlan(db);
    });
  },
  /* Moving the start of the week moves what date every day of it falls
     on, so the plan slides the other way to keep each meal on the day it was
     chosen for. Without this, nudging the start by one day served Wednesday's
     dinner on Thursday and nobody was told. */
  setPlanStart: (el) => {
    const was = state.db.planStart || "";
    const now = el.value || "";
    const moved = was && now ? daysBetween(was, now) : 0;
    let lost = 0;
    commit((db) => {
      if (moved) {
        const shifted = shiftPlan(db.plan, moved);
        db.plan = shifted.plan;
        lost = shifted.lost;
      }
      db.planStart = now;
      touchPlan(db);
    });
    if (!moved) return;
    const by = `${Math.abs(moved)} day${Math.abs(moved) === 1 ? "" : "s"} ${
      moved > 0 ? "later" : "earlier"
    }`;
    flash(
      lost ? "err" : "ok",
      lost
        ? `Started ${by}. Meals kept their dates, so ${lost} planned meal${
            lost === 1 ? " that now falls" : "s that now fall"
          } outside the plan ${lost === 1 ? "has" : "have"} gone.`
        : `Started ${by}. Every meal kept the date you planned it for.`
    );
  },
  setBudget: (el) => commit((db) => { db.budget = Number(el.value) || 0; }),
  fillSlot: (el) => {
    const slot = el.dataset.slot;
    // this week, from today: the days that have gone are not touched
    const from = Math.min(state.calc.firstDay, WEEK);
    const days = Array.from({ length: WEEK - from }, (_, k) => from + k);
    const source = days.find((i) => slotPair(state.db.plan[i], slot).some(Boolean));
    if (source === undefined) {
      flash("err", `Set a ${slot} first, then this copies it across the rest of the week.`);
      return;
    }
    const first = slotPair(state.db.plan[source], slot);
    commit((db) => {
      for (const i of days) {
        const day = db.plan[i];
        if (!day) continue;
        const pair = slotPair(day, slot);
        // only the empty places, so a day you have already decided is safe
        day[slot] = [pair[0] || first[0], pair[1] || first[1]];
      }
      touchPlan(db);
    });
  },

  /* ---- one day, edited on the fly ---- */

  openDay: (el) => setSheet({ kind: "day", idx: Number(el.dataset.idx), open: {}, split: {} }),
  toggleDayFold: (el) => {
    const open = state.sheet.open || {};
    setSheet({ ...state.sheet, open: { ...open, [el.dataset.key]: !open[el.dataset.key] } });
  },
  splitSlot: (el) =>
    setSheet({ ...state.sheet, split: { ...(state.sheet.split || {}), [el.dataset.key]: true } }),
  // give the second person the first one's choice, loose edit and all, and show it once again
  joinSlot: (el) => {
    state.sheet = { ...state.sheet, split: { ...(state.sheet.split || {}), [el.dataset.key]: false } };
    actions.copyDayCell({ dataset: { id: el.dataset.id, key: el.dataset.key, which: "0" } });
  },

  // one choice for both of you, which replaces any loose edit standing in for it
  pickDaySlotBoth: async (el) => {
    const day = state.db.plan[Number(el.dataset.id)];
    const id = await pickMeal({ current: day ? slotPair(day, el.dataset.key)[0] || "" : "", title: slotTitle(el) });
    if (id === null) return;
    commit((db) => {
      const d = db.plan[Number(el.dataset.id)];
      if (!d) return;
      const slot = el.dataset.key;
      d[slot] = [id || null, id || null];
      clearOverride(d, slot, 0);
      clearOverride(d, slot, 1);
      touchPlan(db);
    });
  },

  // one person's meal, when the two of you differ
  pickDaySlot: async (el) => {
    const who = Number(el.dataset.which) || 0;
    const day = state.db.plan[Number(el.dataset.id)];
    const id = await pickMeal({ current: day ? slotPair(day, el.dataset.key)[who] || "" : "", title: slotTitle(el) });
    if (id === null) return;
    commit((db) => {
      const d = db.plan[Number(el.dataset.id)];
      if (!d) return;
      const slot = el.dataset.key;
      const forSlot = Array.isArray(d[slot]) ? [...d[slot]] : [null, null];
      forSlot[who] = id || null;
      d[slot] = forSlot;
      clearOverride(d, slot, who);
      touchPlan(db);
    });
  },

  // give the other person the same slot, loose edit and all
  copyDayCell: (el) =>
    commit((db) => {
      const idx = Number(el.dataset.id);
      const day = db.plan[idx];
      if (!day) return;
      const slot = el.dataset.key;
      const from = Number(el.dataset.which) || 0;
      const to = 1 - from;
      const forSlot = Array.isArray(day[slot]) ? [...day[slot]] : [null, null];
      forSlot[to] = forSlot[from];
      day[slot] = forSlot;
      const src = dayOverride(day, slot, from);
      if (src) {
        if (!day.edits) day.edits = {};
        if (!Array.isArray(day.edits[slot])) day.edits[slot] = [null, null];
        day.edits[slot][to] = { name: src.name, items: src.items.map(cloneItem) };
      } else {
        clearOverride(day, slot, to);
      }
      touchPlan(db);
    }),

  addDayIng: async (el) => {
    const id = await pickItem({ title: "Add an item" });
    if (!id) return;
    commit((db) => {
      for (const who of bothOf(el)) {
        const items = dayItemsMutable(db, Number(el.dataset.id), el.dataset.key, who);
        if (items) items.push({ ingredientId: id, productId: "", portions: 1, by: "portions", grams: 0 });
      }
      touchPlan(db);
    });
  },
  /* ---- writing a meal in, swapping two days ---- */

  /* A meal that was never set up. It goes on the day as plain words: it costs
     nothing and asks for nothing, which is exactly right for a takeaway, a
     dinner out, or something you will work out on the night. */
  writeDay: async (el) => {
    const idx = Number(el.dataset.idx);
    const said = await askDialog({
      title: "What are you eating?",
      label: "Written in as it is, with nothing to buy",
      placeholder: "Chinese takeaway",
      ok: "Write it in",
    });
    const text = (said || "").trim();
    if (!text) return;
    commit((db) => {
      const day = db.plan[idx];
      if (!day) return;
      day.written = [...(day.written || []), text];
      touchPlan(db);
    });
  },

  unwriteDay: (el) => {
    const idx = Number(el.dataset.idx);
    const n = Number(el.dataset.n);
    const text = ((state.db.plan[idx] || {}).written || [])[n];
    if (text === undefined) return;
    commit((db) => {
      const day = db.plan[idx];
      if (!day || !Array.isArray(day.written)) return;
      day.written.splice(n, 1);
      if (!day.written.length) delete day.written;
      touchPlan(db);
    });
    toast(`${text} taken off`, () =>
      commit((db) => {
        const day = db.plan[idx];
        if (!day) return;
        const list = [...(day.written || [])];
        list.splice(n, 0, text);
        day.written = list;
        touchPlan(db);
      })
    );
  },

  /* Swapping moves everything on the day — both people's slots, their edits,
     extras and anything written in — because a day you are moving is a day,
     not a list of parts. Tap once to pick it up, once more to put it down. */
  swapDay: (el) => {
    const idx = Number(el.dataset.idx);
    const from = state.swapFrom;
    if (from === null || from === undefined) {
      state.swapFrom = idx;
      return draw();
    }
    if (from === idx) {
      state.swapFrom = null;
      return draw();
    }
    state.swapFrom = null;
    commit((db) => {
      const a = db.plan[from];
      const b = db.plan[idx];
      if (!a || !b) return;
      db.plan[from] = b;
      db.plan[idx] = a;
      touchPlan(db);
    });
  },

  // from inside a day: close it, then a tap on another day swaps the two
  startSwap: (el) => {
    state.swapFrom = Number(el.dataset.idx);
    setSheet(null);
  },

  cancelSwap: () => {
    state.swapFrom = null;
    draw();
  },

  addExtra: async (el) => {
    const id = await pickItem({ title: "Add an extra" });
    if (!id) return;
    commit((db) => {
      const items = dayItemsMutable(db, Number(el.dataset.id), "extra", Number(el.dataset.which) || 0);
      if (!items) return;
      items.push({ ingredientId: id, productId: "", portions: 1, by: "portions", grams: 0 });
      touchPlan(db);
    });
  },
  delDayIng: (el) =>
    commit((db) => {
      const idx = Number(el.dataset.id);
      const slot = el.dataset.key;
      for (const who of bothOf(el)) {
        const items = dayItemsMutable(db, idx, slot, who);
        if (items) items.splice(Number(el.dataset.i), 1);
      }
      if (slot === "extra") tidyExtras(db.plan[idx]);
      touchPlan(db);
    }),
  pickDayIng: async (el) => {
    const it = dayItemAt(el);
    const id = await pickItem({ current: it ? it.ingredientId : "" });
    // a product of the old item means nothing under the new one
    if (id) editDayItem(el, () => ({ ingredientId: id, productId: "" }));
  },
  pickDayProduct: async (el) => {
    const it = dayItemAt(el);
    const ing = it ? ingredient(it.ingredientId) : null;
    if (!ing) return;
    const id = await pickOne({ title: `Which ${ing.name}?`, options: productChoices(ing), current: it.productId || "" });
    if (id !== null) editDayItem(el, () => ({ productId: id }));
  },
  setDayPortions: (el) => editDayItem(el, () => ({ portions: Number(el.value) || 0 })),
  setDayGrams: (el) => editDayItem(el, () => ({ grams: Math.max(0, Number(el.value) || 0) })),
  setDayBy: (el) => editDayItem(el, (it, ing) => switchBy(it, ing, el.dataset.by)),

  // drop the loose edit: back to the base meal, or empty if it never had one
  revertCell: (el) =>
    commit((db) => {
      const day = db.plan[Number(el.dataset.id)];
      if (!day) return;
      for (const who of bothOf(el)) clearOverride(day, el.dataset.key, who);
      touchPlan(db);
    }),

  // write the loose edit back into the shared meal, changing it everywhere
  overwriteMeal: async (el) => {
    const idx = Number(el.dataset.id);
    const slot = el.dataset.key;
    const who = Number(el.dataset.which) || 0;
    const day = state.db.plan[idx];
    if (!day) return;
    const ov = dayOverride(day, slot, who);
    const forSlot = Array.isArray(day[slot]) ? day[slot] : [null, null];
    const base = forSlot[who] ? state.db.meals.find((m) => m.id === forSlot[who]) : null;
    if (!ov || !base) return;
    const yes = await confirmDialog({
      title: `Save these items into ${base.name}?`,
      text: `Every day that uses ${base.name} changes to match.`,
      ok: "Save into it",
      danger: false,
    });
    if (!yes) return;
    commit((db) => {
      editMeal(db, base.id, (m) => {
        m.items = ov.items.map(cloneItem);
      });
      for (const w of bothOf(el)) clearOverride(db.plan[idx], slot, w);
      touchPlan(db);
    });
    flash("ok", `${base.name} updated everywhere it is used.`);
  },

  // keep the loose edit as its own meal, and point this day at it
  saveDayMeal: async (el) => {
    const idx = Number(el.dataset.id);
    const slot = el.dataset.key;
    const who = Number(el.dataset.which) || 0;
    const day = state.db.plan[idx];
    if (!day) return;
    const ov = dayOverride(day, slot, who);
    if (!ov) return;
    const forSlot = Array.isArray(day[slot]) ? day[slot] : [null, null];
    const base = forSlot[who] ? state.db.meals.find((m) => m.id === forSlot[who]) : null;
    const suggested = ov.name || (base ? `${base.name} (new)` : "New meal");
    const asked = await askDialog({
      title: "Name for the new meal",
      label: "Meal name",
      value: suggested,
      ok: "Save meal",
    });
    const name = (asked || "").trim();
    if (!name) return;
    const id = uid();
    commit((db) => {
      db.meals.push({ id, name, items: ov.items.map(cloneItem), updatedAt: new Date().toISOString() });
      const d = db.plan[idx];
      const fs = Array.isArray(d[slot]) ? [...d[slot]] : [null, null];
      for (const w of bothOf(el)) {
        fs[w] = id;
        clearOverride(d, slot, w);
      }
      d[slot] = fs;
      touchPlan(db);
    });
    flash("ok", `Saved "${name}" as a meal and put it on this day.`);
  },

  clearPlan: async () => {
    const yes = await confirmDialog({
      title: "Clear the plan?",
      text: "Every planned meal, edit and extra goes. The meals themselves are kept.",
      ok: "Clear the plan",
    });
    if (!yes) return;
    setSheet(null);
    commit((db) => {
      db.plan = Array.from({ length: PLAN_DAYS }, () => ({
        breakfast: [null, null], lunch: [null, null], dinner: [null, null],
      }));
      touchPlan(db);
    });
  },

  openItem: (el) => {
    const id = el.dataset.id;
    const open = state.sheet && state.sheet.kind === "item" && state.sheet.id === id;
    setSheet(open ? null : { kind: "item", id });
  },
  /* One product open at a time. Opening a second one closing the first is the
     point rather than a limitation: with five kinds of yoghurt under one
     ingredient, five open editors is the thing that made them hard to get at. */
  openProduct: (el) => {
    if (!state.sheet || state.sheet.kind !== "item") return;
    setSheet({
      ...state.sheet,
      openProduct: el.dataset.open === "1" ? null : el.dataset.product,
    });
  },
  addItem: async () => {
    const made = newIngredient();
    made.id = uniqueId(made.name, state.db.ingredients.map((i) => i.id));
    commit((db) => db.ingredients.push(made));
    await revealItem(made.id);
  },
  delItem: async (el) => {
    const id = el.dataset.id;
    const ing = ingredient(id);
    const yes = await confirmDialog({
      title: `Delete ${ing ? ing.name : "this item"}?`,
      text: "It is taken out of every meal that uses it, and its prices and stock go with it.",
    });
    if (!yes) return;
    commit((db) => {
      markDeleted(db, "ing", id);
      db.ingredients = db.ingredients.filter((i) => i.id !== id);
      // the meals that used it changed, so they are edits like any other
      db.meals = db.meals.map((m) =>
        m.items.some((it) => it.ingredientId === id)
          ? {
              ...m,
              items: m.items.filter((it) => it.ingredientId !== id),
              updatedAt: new Date().toISOString(),
            }
          : m
      );
    });
    setSheet(null);
  },
  setField: (el) => {
    const field = el.dataset.field;
    const value =
      field === "store"
        ? canonicalStore(el.value, storeNames(state.db.ingredients.filter((i) => i.id !== el.dataset.id)))
        : el.value;
    patchIngredient(el.dataset.id, { [field]: value });
  },
  // portions and stock are both counts of things, so never below zero
  addBarcode: (el) => {
    const id = el.dataset.id;
    const productId = el.dataset.product;
    openCamera("Scan a barcode", (code) => {
      const product = productOf(id, productId);
      const ing = ingredient(id);
      if (!ing || !product) return;
      patchProduct(id, productId, { barcodes: [...new Set([...(product.barcodes || []), code])] });
      // a barcode names one exact thing, so say which one it landed on
      flash("ok", `Barcode ${code} bound to ${product.name || ing.name}.`);
    });
  },
  delBarcode: (el) => {
    const product = productOf(el.dataset.id, el.dataset.product);
    if (!product) return;
    patchProduct(el.dataset.id, el.dataset.product, {
      barcodes: (product.barcodes || []).filter((b) => b !== el.dataset.code),
    });
  },

  openMeal: (el) => {
    const id = el.dataset.id;
    const open = state.sheet && state.sheet.kind === "meal" && state.sheet.id === id;
    setSheet(open ? null : { kind: "meal", id });
  },
  addMeal: () => {
    /* No ingredients: it costs nothing and asks for nothing until you fill
       it in, which is the point of writing one in by hand. */
    const meal = { id: uid(), name: "New meal", items: [], updatedAt: new Date().toISOString() };
    commit((db) => db.meals.push(meal));
    // jump to it: the list is in name order, so a new meal lands wherever "New"
    // falls and would otherwise need hunting for
    state.reveal = meal.id;
    setSheet({ kind: "meal", id: meal.id });
  },
  delMeal: async (el) => {
    const id = el.dataset.id;
    const meal = state.db.meals.find((m) => m.id === id);
    const yes = await confirmDialog({
      title: `Delete ${meal ? meal.name : "this meal"}?`,
      text: "Every day on the plan that uses it empties.",
    });
    if (!yes) return;
    commit((db) => {
      markDeleted(db, "meal", id);
      db.meals = db.meals.filter((m) => m.id !== id);
      touchPlan(db);
      db.plan = db.plan.map((day) => {
        const next = { ...day };
        SLOTS.forEach((slot) => {
          next[slot.key] = (day[slot.key] || []).map((m) => (m === id ? null : m));
        });
        return next;
      });
    });
    setSheet(null);
  },
  setMealName: (el) =>
    commit((db) => editMeal(db, el.dataset.id, (m) => { m.name = el.value; })),
  addMealIng: async (el) => {
    const id = await pickItem({ title: "Add an item" });
    // blank product: any of that item will do, which is the usual case
    if (id) commit((db) => editMeal(db, el.dataset.id, (m) => m.items.push({ ingredientId: id, productId: "", portions: 1 })));
  },
  delMealIng: (el) =>
    commit((db) => editMeal(db, el.dataset.id, (m) => m.items.splice(Number(el.dataset.i), 1))),
  pickMealIng: async (el) => {
    const it = mealItemAt(el);
    const id = await pickItem({ current: it ? it.ingredientId : "" });
    // a product of the old item means nothing under the new one
    if (id) patchMealItem(el.dataset.id, Number(el.dataset.i), () => ({ ingredientId: id, productId: "" }));
  },
  pickMealProduct: async (el) => {
    const it = mealItemAt(el);
    const ing = it ? ingredient(it.ingredientId) : null;
    if (!ing) return;
    const id = await pickOne({ title: `Which ${ing.name}?`, options: productChoices(ing), current: it.productId || "" });
    if (id !== null) patchMealItem(el.dataset.id, Number(el.dataset.i), () => ({ productId: id }));
  },
  setMealPortions: (el) =>
    commit((db) =>
      editMeal(db, el.dataset.id, (m) => {
        m.items[Number(el.dataset.i)].portions = Number(el.value) || 0;
      })
    ),

  shootReceipt: () => shootReceipt(),
  setReceiptStore: (el) => {
    const store = canonicalStore(el.value, storeNames(state.db.ingredients));
    // which shop it was decides which price the lines are compared against
    setSheet({ ...state.sheet, store, rows: refreshRows(state.sheet.rows, state.sheet.date) });
  },
  setReceiptDate: (el) => {
    const date = el.value || today();
    setSheet({
      ...state.sheet,
      date,
      dateRead: true,
      rows: refreshRows(state.sheet.rows, date),
    });
  },
  toggleRow: (el) => {
    const rows = state.sheet.rows.slice();
    rows[Number(el.dataset.i)] = { ...rows[Number(el.dataset.i)], use: el.checked };
    setSheet({ ...state.sheet, rows });
  },
  setRowPrice: (el) => {
    const rows = state.sheet.rows.slice();
    rows[Number(el.dataset.i)] = { ...rows[Number(el.dataset.i)], price: Number(el.value) || 0 };
    setSheet({ ...state.sheet, rows });
  },
  pickRowTarget: async (el) => {
    const i = Number(el.dataset.i);
    const value = await pickItem({
      title: "What is this line?",
      current: state.sheet.rows[i].targetId,
      lead: [
        { id: "", name: "Ignore this line", detail: "Not something to track" },
        { id: "__new__", name: "Add as a new item", detail: "A kind of thing you do not keep yet" },
      ],
    });
    if (value === null) return;
    const rows = state.sheet.rows.slice();
    // Portions are a different size on a different item, so a figure typed
    // against the old target must not carry over to the new one.
    const ing = value && value !== "__new__" ? ingredient(value) : null;
    rows[i] = {
      ...rows[i],
      targetId: value,
      // pick the likeliest one of that kind at this shop, or something new
      productId: ing
        ? (resolveProduct(ing, state.sheet.store, rows[i].raw) || {}).id || "__new__"
        : "",
      use: !!value,
      why: value ? "you chose it" : "ignored",
      stockAdd: 0,
      stockTouched: false,
    };
    // the item they just chose may itself be newer than this receipt
    setSheet({ ...state.sheet, rows: refreshRows(rows, state.sheet.date) });
  },
  scanRow: (el) => {
    const i = Number(el.dataset.i);
    openCamera("Bind a barcode", (code) => {
      const rows = state.sheet.rows.slice();
      const known = state.db.ingredients.find((x) => (x.barcodes || []).includes(code));
      rows[i] = {
        ...rows[i],
        barcode: code,
        targetId: rows[i].targetId || (known ? known.id : ""),
        use: !!(rows[i].targetId || known),
        why: known ? `barcode already on ${known.name}` : "barcode captured",
      };
      setSheet({ ...state.sheet, rows });
    });
  },
  setRowName: (el) => {
    const rows = state.sheet.rows.slice();
    rows[Number(el.dataset.i)] = { ...rows[Number(el.dataset.i)], newName: el.value };
    // a redraw, because the name now decides something visible: whether this
    // joins an item you already keep, and what its stock will read
    setSheet({ ...state.sheet, rows });
  },
  setRowPortions: (el) => {
    const rows = state.sheet.rows.slice();
    const i = Number(el.dataset.i);
    rows[i] = { ...rows[i], newPortions: Math.max(0.5, Number(el.value) || 1) };
    // a redraw here, unlike the name field, because the pack size decides how
    // many portions the line puts into stock
    setSheet({ ...state.sheet, rows });
  },
  pickRowProduct: async (el) => {
    const i = Number(el.dataset.i);
    const ing = ingredient(state.sheet.rows[i].targetId);
    if (!ing) return;
    const value = await pickOne({
      title: `Which ${ing.name}?`,
      current: state.sheet.rows[i].productId,
      options: [{ id: "__new__", name: "Something new", detail: "Another kind, bought as its own product" }].concat(
        productsOf(ing).map((p) => ({
          id: p.id,
          name: p.name || "Unnamed",
          detail: `${p.store ? `at ${p.store} · ` : ""}£${money(p.pricePerPack)} a pack`,
        }))
      ),
    });
    if (value === null) return;
    const rows = state.sheet.rows.slice();
    rows[i] = { ...rows[i], productId: value, stockAdd: 0, stockTouched: false };
    // a different one may have been priced since this receipt was printed
    setSheet({ ...state.sheet, rows: refreshRows(rows, state.sheet.date) });
  },
  setRowProductName: (el) => {
    const rows = state.sheet.rows.slice();
    const i = Number(el.dataset.i);
    rows[i] = { ...rows[i], newProductName: el.value };
    setSheet({ ...state.sheet, rows });
  },
  setRowStock: (el) => {
    const rows = state.sheet.rows.slice();
    const i = Number(el.dataset.i);
    rows[i] = { ...rows[i], stockAdd: Math.max(0, Number(el.value) || 0), stockTouched: true };
    setSheet({ ...state.sheet, rows });
  },
  moreRowStock: (el) => bumpRowStock(Number(el.dataset.i), 1),
  lessRowStock: (el) => bumpRowStock(Number(el.dataset.i), -1),

  setRowOfferKind: (el) => {
    const rows = state.sheet.rows.slice();
    const i = Number(el.dataset.i);
    rows[i] = { ...rows[i], offerKind: el.value };
    setSheet({ ...state.sheet, rows });
  },
  setRowOfferQty: (el) => {
    const rows = state.sheet.rows.slice();
    const i = Number(el.dataset.i);
    rows[i] = { ...rows[i], offerQty: Math.max(2, Number(el.value) || 2) };
    setSheet({ ...state.sheet, rows });
  },
  setRowOfferTotal: (el) => {
    const rows = state.sheet.rows.slice();
    const i = Number(el.dataset.i);
    rows[i] = { ...rows[i], offerTotal: Number(el.value) || 0 };
    setSheet({ ...state.sheet, rows });
  },
  applyReceipt: () => applyReceipt(),

  setSetting: async (el) => {
    state.settings = { ...state.settings, [el.dataset.key]: el.value.trim() };
    await saveSettings(state.settings);
    draw();
  },
  setProvider: async (el) => {
    state.settings = { ...state.settings, provider: el.value };
    await saveSettings(state.settings);
    draw();
  },
  toggleRepoBox: async () => {
    state.settings = { ...state.settings, showRepo: !state.settings.showRepo };
    await saveSettings(state.settings);
    draw();
  },
  pullNow: () => pullNow(),
  pushNow: () => pushNow(),
  setBackup: (el) => { state.sheet = { ...state.sheet, backup: el.value }; },
  copyBackup: async () => {
    // the same ordering that is on screen, so copy and read agree
    const text = backupJson(state.db);
    try {
      await navigator.clipboard.writeText(text);
      setSheet({ ...state.sheet, msg: "Copied.", err: false });
    } catch (err) {
      setSheet({ ...state.sheet, msg: "Copy blocked. Select the text and copy by hand.", err: true });
    }
  },
  restoreBackup: async () => {
    const text = state.sheet.backup;
    if (!text) {
      setSheet({ ...state.sheet, msg: "Paste a backup into the box first.", err: true });
      return;
    }
    try {
      state.db = migrate(JSON.parse(text));
      // forced: restoring is exactly what you do when the read failed
      await saveDb(state.db, true);
      setSheet({ ...state.sheet, msg: "Restored.", err: false });
    } catch (err) {
      setSheet({ ...state.sheet, msg: "That is not valid JSON.", err: true });
    }
  },
  checkUpdate: async () => {
    setSheet({ ...state.sheet, checking: true });
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) throw new Error("No offline copy is installed yet.");
      await reg.update();
      /* update() fetches the worker but the page keeps running the old files
         until it is reloaded, so do that rather than claiming to be done. */
      location.reload();
    } catch (err) {
      setSheet({ ...state.sheet, checking: false, msg: err.message, err: true });
    }
  },

  installApp: async () => {
    const e = install.prompt;
    if (!e) {
      setSheet({ ...state.sheet, msg: "The browser is not offering to install just now. Use its menu instead.", err: true });
      return;
    }
    /* The prompt can only be used once, so let go of it whatever the answer.
       If the user declines, the browser may offer it again later and fire a
       fresh beforeinstallprompt, which the listener above will pick up. */
    install.prompt = null;
    try {
      e.prompt();
      await e.userChoice;
    } catch (err) {
      /* Some browsers throw if it is called twice or too late; the button just
         goes away, which is the honest outcome. */
    }
    if (state.sheet && state.sheet.kind === "settings") draw();
  },

  resetAll: async () => {
    const yes = await confirmDialog({
      title: "Reset to the starting items and meals?",
      text: "Everything on this phone is replaced by the starting list. Take a backup first if you want one.",
      ok: "Reset",
    });
    if (!yes) return;
    state.db = seed();
    await saveDb(state.db, true);
    setSheet(null);
    flash("ok", "Reset to the starting data.");
  },
};

/* ------------------------------- back button ---------------------------- */

/* The app is one document with nothing behind it, so in the installed app a
   back gesture has nowhere to go: it leaves, or lands on a dead page that has
   to be closed and reopened. A browser gives no way to switch the button off,
   only to keep an entry in front of the one it would fall to and answer when
   that is popped. So back closes whatever is on top, then returns to the List,
   and past that is simply absorbed.

   Only done in the installed app. In a browser tab back is how you leave, and
   taking it away would trap you on the page. */

// sheets opened from Settings go back to Settings rather than all the way out
const FROM_SETTINGS = ["invite", "join", "help", "codes"];

function goBack() {
  if (state.dialog) { dialogNo(); return "dialog"; }
  if (state.picker) { closePicker(null); return "picker"; }
  if (state.showCode) { actions.closeCode(); return "barcode"; }
  if (cam) { closeCamera(); return "camera"; }
  const s = state.sheet;
  if (s) {
    if (s.kind && FROM_SETTINGS.includes(s.kind)) actions.openSettings();
    else setSheet(null);
    return "sheet";
  }
  if (state.tab !== "list") { goToTab("list", -1); return "tab"; }
  return "nothing";
}

/* What the page can see of its own history, kept as a short trail in
   localStorage so that a blank page after Back can be read off afterwards, once
   the app has been opened again. Best effort, like the problem log. */
const NAV_KEY = "fs-nav-log";
const navEntries = () => {
  try {
    const all = JSON.parse(localStorage.getItem(NAV_KEY) || "[]");
    return Array.isArray(all) ? all : [];
  } catch (err) {
    return [];
  }
};
function navNote(what, extra = {}) {
  try {
    const entry = { at: new Date().toISOString(), what, entries: history.length, entry: (history.state && history.state.fs) || "-", ...extra };
    localStorage.setItem(NAV_KEY, JSON.stringify([...navEntries(), entry].slice(-40)));
  } catch (err) {
    /* nothing useful to do about a storage that will not remember */
  }
}

// everything on a trail entry but its time and name, as one line
const navDetail = (e) =>
  Object.entries(e)
    .filter(([k]) => k !== "at" && k !== "what")
    .map(([k, v]) => `${k} ${v === "" ? "-" : v}`)
    .join(" \u00b7 ");

const navText = () =>
  [
    "Weekly Shop back-button trail",
    build.version ? `app ${build.version}` : "",
    `taken ${new Date().toISOString()}`,
    navigator.userAgent,
    `display mode ${displayMode()}, ${history.length} history entries`,
    "",
    ...navEntries().reverse().map((e) => `${e.at}  ${e.what}  ${navDetail(e)}`),
  ]
    .filter((l, i) => i !== 1 || l)
    .join("\n");

const displayMode = () => {
  if (!window.matchMedia) return "unknown";
  const modes = ["standalone", "fullscreen", "minimal-ui", "window-controls-overlay", "browser"];
  return modes.find((m) => window.matchMedia(`(display-mode: ${m})`).matches) || "unknown";
};

/* Running as an app rather than in a tab. Chrome says "standalone" for an
   install, but another display mode, or a launch from the Android app shell
   (which shows as the referrer), is the same app under a different word. */
const inApp = () => {
  const mode = displayMode();
  return (
    (mode !== "browser" && mode !== "unknown") ||
    window.navigator.standalone === true ||
    (document.referrer || "").startsWith("android-app://")
  );
};

/* Back is only guarded once the page has been tapped. Firefox (and Chrome in
   part) will not go back to a history entry the user never interacted with:
   going back from a page needs an earlier entry that was touched, and skips the
   ones that were not. An entry laid down at load, before any tap, is skipped,
   and so is the entry it was laid behind, so Back fell straight through to the
   blank page the app was launched from. So the entry waits for the first real
   tap on the page, which marks the page's own entry as touched, and is then put
   in front of it. Before that first tap the browser's own back applies.

   The entry is put back whenever it is missing, because every Back that lands
   on the original entry has to find a new one in front of it. */
function installBackGuard() {
  const guarded = inApp() && !!history.pushState;
  const nav = performance.getEntriesByType ? performance.getEntriesByType("navigation")[0] : null;
  const laid = () => !!history.state && history.state.fs === "app";
  const touched = !!(navigator.userActivation && navigator.userActivation.hasBeenActive);
  navNote("opened", {
    mode: displayMode(),
    guard: !guarded ? "off" : laid() ? "on" : "waiting for a tap",
    loaded: nav ? nav.type : "?",
    from: (document.referrer || "").slice(0, 40),
  });
  window.addEventListener("pageshow", (e) => navNote("shown", { restored: e.persisted }));
  window.addEventListener("pagehide", (e) => navNote("hidden", { kept: e.persisted }));
  if (!guarded) return;

  let armed = laid();
  const keep = () => {
    if (armed && !laid()) history.pushState({ fs: "app" }, "");
  };
  const arm = (why) => {
    if (armed && laid()) return;
    armed = true;
    // a beat, so the tap is on record against the entry it happened on before this one is made
    setTimeout(() => {
      keep();
      navNote("guarded", { after: why });
    }, 60);
  };

  if (!armed) {
    const TAPS = ["pointerup", "touchend", "mouseup", "click", "keydown"];
    const onTap = (e) => {
      for (const t of TAPS) window.removeEventListener(t, onTap, true);
      arm(e.type);
    };
    for (const t of TAPS) window.addEventListener(t, onTap, true);
    if (touched) arm("an earlier tap");
  }

  window.addEventListener("popstate", () => {
    const landed = history.state && history.state.fs ? history.state.fs : "original";
    const did = goBack();
    keep();
    navNote("back", { landed, did });
  });
  window.addEventListener("pageshow", keep);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") keep();
  });
}

/* --------------------------- leaving the page --------------------------- */

/* Desktop browsers show their own generic "leave site?" dialog; the wording
   cannot be customised. Mobile browsers mostly ignore it, which is why the
   visibility handler below matters more in practice. */
window.addEventListener("beforeunload", (e) => {
  if (!state.settings || !state.settings.warnOnLeave) return;
  if (!isDirty()) return;
  e.preventDefault();
  e.returnValue = "";
});

/* On a phone the tab is rarely "closed", it is backgrounded. This is the only
   reliable moment to save, so push quietly then rather than nagging.

   Coming back is the other half, and it was missing. A phone that keeps the
   app in the background never reloads, so the check on opening never ran
   again and the other person's changes sat in the file unseen for days. */
let leaving = false;
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible") {
    // the list is for today onward, so a phone left open overnight must redraw
    if (state.db && state.drawnDay !== today()) draw();
    if (!leaving) checkForChanges();
    return;
  }
  if (document.visibilityState !== "hidden") return;
  if (!state.settings || !state.settings.warnOnLeave) return;
  if (!isDirty() || leaving) return;
  leaving = true;
  try {
    state.db.lastPushedBy = (state.settings.person || "").trim();
    const { sha } = await push(state.settings, state.db);
    state.settings = {
      ...state.settings,
      lastPush: new Date().toISOString(),
      lastPull: new Date().toISOString(),
      lastSha: sha || "",
    };
    await saveSettings(state.settings);
  } catch (err) {
    // no signal in the aisle is normal; the next manual save will catch up
    note("Could not update the shared list on leaving", err);
  } finally {
    leaving = false;
  }
});

/* ------------------------------ delegation ----------------------------- */

function dispatch(e) {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const act = actions[el.dataset.act];
  if (!act) return;

  const tag = el.tagName;
  const isInput = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
  // inputs act on change, buttons act on click
  if (e.type === "click" && isInput) return;
  if (e.type === "change" && !isInput) return;
  if (e.type === "click") e.preventDefault();

  act(el);
}

root.addEventListener("click", (e) => {
  // a tap beside a sheet closes it only where the sheet says it may (see shell)
  if (e.target.classList && e.target.classList.contains("scrim")) {
    if (e.target.dataset.pickdismiss === "1") closePicker(null);
    else if (e.target.dataset.codedismiss === "1") actions.closeCode();
    else if (e.target.dataset.dismiss === "1") setSheet(null);
    return;
  }
  if (e.target.closest("[data-stop]") && e.target.closest(".scrim") && !e.target.closest("[data-act]")) return;
  dispatch(e);
});
root.addEventListener("change", dispatch);

// a barcode on screen is sized in whole screen pixels, so it is redrawn when the screen turns
window.addEventListener("resize", () => {
  if (state.showCode || (state.sheet && state.sheet.kind === "codes")) draw();
});

/* Typing does not redraw — the app commits on blur — so the box has to keep
   up with the keyboard on its own. */
root.addEventListener("input", (e) => {
  const t = e.target;
  if (t.classList && t.classList.contains("jot")) fitJot(t);

  /* The add sheet keeps what is typed in its own state as it goes, and only
     redraws the results, so tapping a button straight after typing is never
     met by a page that has been rebuilt underneath the finger. */
  if (t.dataset && t.dataset.act === "setDialogValue") return actions.setDialogValue(t);
  if (t.dataset && t.dataset.act === "setPickerQuery") {
    actions.setPickerQuery(t);
    const live = root.querySelector("#picker-live");
    if (live) live.innerHTML = pickerLive(state.picker);
    return;
  }
  const s = state.sheet;
  if (!s || s.kind !== "add") return;
  const act = t.dataset && t.dataset.act;
  if (act === "setAddText") s.text = t.value;
  else if (act === "setAddShop") s.shop = t.value;
  else if (act === "setAddQuery") {
    s.query = t.value;
    s.msg = "";
    s.err = "";
    const live = root.querySelector("#add-live");
    if (live) live.innerHTML = addLive(s);
  }
});

// Enter in a question's box answers it
root.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches && e.target.matches(".dialog input")) {
    e.preventDefault();
    dialogYes();
  }
});

/* --------------------------------- boot -------------------------------- */

(async function boot() {
  installSwipe();
  installBackGuard();
  try {
    state.db = await loadDb();
    state.settings = await loadSettings();
    applyTheme(state.settings.theme);
    applyAccent(state.settings.accent);
    // a shop left open from another day is over, whatever it was
    const sh = state.settings.shopping;
    if (sh && dayOf(sh.startedAt) !== today()) {
      state.settings = { ...state.settings, shopping: null };
      saveSettings(state.settings);
    }
    draw();
    checkForChanges();
  } catch (err) {
    // Storage can fail outright in private windows with strict settings.
    // Say so plainly rather than leaving the page on "Loading."
    note("Could not open local storage", err);
    root.dataset.booted = "1";
    root.innerHTML =
      `<div class="wrap"><div class="err"><strong>Could not open local storage.</strong><br>` +
      `${esc(err && err.message ? err.message : String(err))}</div>` +
      `<p class="muted">This usually means the browser is blocking site data. ` +
      `Private windows and strict cookie settings both do it.</p></div>`;
  }
})();
