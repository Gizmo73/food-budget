/* A stored barcode drawn back as bars, so a till or a scan-as-you-shop handset
   can read it off the screen.

   Only the digits are stored, not the kind of barcode they were scanned from,
   so the kind is worked out from them. A code whose check digit adds up is
   drawn as the retail barcode it almost certainly was (EAN-13, EAN-8, UPC-A or
   UPC-E), because that is what a till looks a product up by. Anything else, a
   code that does not check out or one with letters in it, is drawn as Code 128,
   which carries plain text exactly as it is.

   Written out rather than vendored, like qr.js: it is a few tables that never
   change, and drawing a code must work with no signal. */

/* ------------------------------ EAN and UPC ------------------------------ */

// one digit is seven modules, "1" a bar and "0" a space
const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const R = L.map((s) => s.replace(/./g, (c) => (c === "0" ? "1" : "0")));
const G = R.map((s) => [...s].reverse().join(""));

// EAN-13 carries its first digit in which of the next six use G rather than L
const EAN13_PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

// UPC-E carries its check digit the same way; number system 1 is the reverse
const UPCE_PARITY = ["GGGLLL", "GGLGLL", "GGLLGL", "GGLLLG", "GLGGLL", "GLLGGL", "GLLLGG", "GLGLGL", "GLGLLG", "GLLGLG"];

// the GS1 check digit: weights of 3 and 1 alternating, from the right
function gtinCheck(body) {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    const d = Number(body[body.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}
const gtinValid = (code) => gtinCheck(code.slice(0, -1)) === Number(code.slice(-1));

/* UPC-E is a UPC-A with its zeros squeezed out, and its check digit is the
   UPC-A's, so it is checked by putting them back. */
function upceToUpca(code) {
  const d = code.slice(1, 7);
  const last = d[5];
  let body;
  if ("012".includes(last)) body = d.slice(0, 2) + last + "0000" + d.slice(2, 5);
  else if (last === "3") body = d.slice(0, 3) + "00000" + d.slice(3, 5);
  else if (last === "4") body = d.slice(0, 4) + "00000" + d[4];
  else body = d.slice(0, 5) + "0000" + last;
  return code[0] + body + code[7];
}
const upceValid = (code) => (code[0] === "0" || code[0] === "1") && gtinValid(upceToUpca(code));

const digits = (code, from, to, table) => {
  let out = "";
  for (let i = from; i < to; i += 1) out += table(i)[Number(code[i])];
  return out;
};

/* Each returns the modules and the stretches whose bars run longer, which is
   the guard bars and, on UPC-A, the first and last digit. */
function ean13(code) {
  const parity = EAN13_PARITY[Number(code[0])];
  const modules =
    "101" + digits(code, 1, 7, (i) => (parity[i - 1] === "L" ? L : G)) + "01010" + digits(code, 7, 13, () => R) + "101";
  return { modules, long: [[0, 3], [45, 50], [92, 95]] };
}

function ean8(code) {
  const modules = "101" + digits(code, 0, 4, () => L) + "01010" + digits(code, 4, 8, () => R) + "101";
  return { modules, long: [[0, 3], [31, 36], [64, 67]] };
}

// a UPC-A is an EAN-13 whose first digit is 0, so the bars are the same
const upca = (code) => ({ modules: ean13("0" + code).modules, long: [[0, 10], [45, 50], [85, 95]] });

function upce(code) {
  let parity = UPCE_PARITY[Number(code[7])];
  if (code[0] === "1") parity = parity.replace(/./g, (c) => (c === "G" ? "L" : "G"));
  const modules = "101" + digits(code, 1, 7, (i) => (parity[i - 1] === "L" ? L : G)) + "010101";
  return { modules, long: [[0, 3], [45, 51]] };
}

/* ------------------------------- Code 128 -------------------------------- */

/* Bar and space widths for each value, starting with a bar. Every pattern is
   eleven modules; the stop is thirteen. */
const C128 = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232",
];
const C128_STOP = "2331112";
const START_B = 104;
const START_C = 105;
const TO_C = 99;

const pairs = (s) => s.match(/../g).map(Number);

/* Digits go two to a symbol (set C), which keeps a long number short enough
   to scan; an odd one out goes first in set B. Anything else is all set B. */
function code128(text) {
  let values;
  if (/^\d{2,}$/.test(text)) {
    values = text.length % 2 === 0
      ? [START_C, ...pairs(text)]
      : [START_B, text.charCodeAt(0) - 32, TO_C, ...pairs(text.slice(1))];
  } else {
    values = [START_B, ...[...text].map((c) => c.charCodeAt(0) - 32)];
  }
  let sum = values[0];
  for (let i = 1; i < values.length; i += 1) sum += values[i] * i;
  values.push(sum % 103);

  let modules = "";
  for (const widths of [...values.map((v) => C128[v]), C128_STOP]) {
    [...widths].forEach((w, i) => {
      modules += (i % 2 === 0 ? "1" : "0").repeat(Number(w));
    });
  }
  return { modules, long: [] };
}

/* -------------------------------- public --------------------------------- */

/* What a stored code will be drawn as: its kind, a label for that kind, the
   digits grouped the way they are printed under the bars (which is how a
   cashier types one in when the scan fails), and the bars themselves. Null for
   a code no barcode can carry. */
export function barcodeFor(raw) {
  const code = String(raw == null ? "" : raw).trim();
  if (!code) return null;

  if (/^\d{13}$/.test(code) && gtinValid(code))
    return { kind: "ean_13", label: "EAN-13", code, text: `${code[0]} ${code.slice(1, 7)} ${code.slice(7)}`, ...ean13(code) };
  if (/^\d{12}$/.test(code) && gtinValid(code))
    return { kind: "upc_a", label: "UPC-A", code, text: `${code[0]} ${code.slice(1, 6)} ${code.slice(6, 11)} ${code[11]}`, ...upca(code) };
  /* Eight digits can be either. An EAN-8 starting 0 or 1 is a shop's own
     internal code, never on a product, so there it is the UPC-E. */
  if (/^\d{8}$/.test(code) && upceValid(code))
    return { kind: "upc_e", label: "UPC-E", code, text: `${code[0]} ${code.slice(1, 7)} ${code[7]}`, ...upce(code) };
  if (/^\d{8}$/.test(code) && gtinValid(code))
    return { kind: "ean_8", label: "EAN-8", code, text: `${code.slice(0, 4)} ${code.slice(4)}`, ...ean8(code) };

  if (/^[\x20-\x7e]+$/.test(code)) return { kind: "code_128", label: "Code 128", code, text: code, ...code128(code) };
  return null;
}

/* An SVG string, ready to drop into innerHTML, or "" for a code that cannot be
   drawn.

   Always black on white with a wide margin, never themed: a scanner reads dark
   bars on a light ground and nothing else, and it needs the clear space either
   side to find where the code begins. Given the room on offer in CSS pixels
   and the screen's pixel ratio, each module is made a whole number of screen
   pixels, so every bar of the same width comes out the same width. */
export function barcodeSvg(raw, { width = 300, height = Infinity, dpr = 1, label = "" } = {}) {
  const bc = typeof raw === "object" && raw ? raw : barcodeFor(raw);
  if (!bc) return "";

  const quiet = 12;
  const n = bc.modules.length;
  const w = n + quiet * 2;
  const bars = Math.max(50, Math.min(70, Math.round(n * 0.72)));
  const h = bars + 6 + quiet / 2;

  const longAt = (i) => bc.long.some(([a, b]) => i >= a && i < b);
  let path = "";
  for (let i = 0; i < n; ) {
    if (bc.modules[i] !== "1") {
      i += 1;
      continue;
    }
    let j = i;
    while (bc.modules[j] === "1") j += 1;
    path += `M${i + quiet} ${quiet / 2}h${j - i}v${bars + (longAt(i) ? 6 : 0)}h-${j - i}z`;
    i = j;
  }

  const ratio = dpr > 0 ? dpr : 1;
  const module = Math.max(1, Math.floor(Math.min((width * ratio) / w, (height * ratio) / h))) / ratio;
  const name = label || `Barcode ${bc.code}`;
  return `<svg class="barsvg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"
    width="${+(module * w).toFixed(3)}" height="${+(module * h).toFixed(3)}" data-modules="${w}"
    shape-rendering="crispEdges" role="img" aria-label="${name.replace(/[&<>"]/g, "")}">
    <rect width="${w}" height="${h}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
