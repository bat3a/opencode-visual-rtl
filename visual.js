/**
 * Cell-level visual reordering.
 *
 * The shaper emits one cell per logical glyph (ligatures merged). Levels come
 * from bidi-js computed over a "shadow" string with exactly one BMP character
 * per cell: Arabic-script cells are shadowed by a real Arabic letter (bidi-js
 * has no reliable data for presentation forms), everything else shadows to a
 * character of the same direction class. The classic reverse-runs algorithm
 * then yields visual order for LTR-only renderers, and cells sitting at odd
 * levels get their UAX#9 mirrored glyph (bidi displays flip brackets; the
 * python reference pipeline omits this step, we do not).
 *
 * bidi-js is vendored (vendor/bidi.mjs, MIT, license alongside) so both the
 * server and the TUI plugin runtimes resolve it from this directory — no
 * bare specifiers anywhere in the plugin graph.
 */
import BidiJS from "./vendor/bidi.mjs";
import { MIRROR } from "./tables.js";

const bidi = new BidiJS();

const ARABIC_SCRIPT = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const DIGITS = /^[0-9٠-٩۰-۹]+$/;
const AN_DIGITS = /^[٠-٩۰-۹]+$/; // Arabic-Indic digits are class AN, not R

/**
 * @param {Array<{glyph: string}>} cells logical-order cells
 * @param {"rtl"|"ltr"} paragraphDirection
 * @returns {string} visual-order string
 */
export function reorderCells(cells, paragraphDirection) {
  if (!cells.length) return "";

  const shadow = cells
    .map((c) => {
      const g = c.glyph;
      if (AN_DIGITS.test(g)) return g[0]; // keep the AN direction class
      if (ARABIC_SCRIPT.test(g[0])) return "\u0628"; // beh: strong R
      if (g.length === 1) return g; // latin/digit/punct/space keep their class
      if (DIGITS.test(g)) return "1";
      return "\uE000"; // private use: strong L, opaque
    })
    .join("");

  const { levels } = bidi.getEmbeddingLevels(shadow, paragraphDirection);
  const lv = cells.map((_c, i) => levels[i] ?? 0);

  const maxLevel = lv.reduce((m, l) => (l > m ? l : m), 0);
  if (maxLevel < 1) return cells.map((c) => c.glyph).join("");

  // Visual order (reverse algorithm): for every level from the highest down
  // to 1, reverse each contiguous run whose level is at least that level.
  const out = cells.slice();
  const outLv = lv.slice();
  for (let level = maxLevel; level >= 1; level--) {
    let p = 0;
    while (p < out.length) {
      if (outLv[p] >= level) {
        let q = p;
        while (q < out.length && outLv[q] >= level) q++;
        const run = out.slice(p, q).reverse();
        const runLv = outLv.slice(p, q).reverse();
        for (let k = 0; k < run.length; k++) {
          out[p + k] = run[k];
          outLv[p + k] = runLv[k];
        }
        p = q;
      } else p++;
    }
  }

  // Rule L4: characters on odd (right-to-left) levels render mirrored. Done
  // after reordering, so a bracket keeps the mirror of the run it lands in.
  return out
    .map((c, i) => (outLv[i] & 1 ? MIRROR[c.glyph] ?? c.glyph : c.glyph))
    .join("");
}
