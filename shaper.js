/**
 * Arabic presentation-form shaping.
 * Faithful JavaScript port of `arabic-reshaper` 3.1.0 (MIT,
 * https://github.com/mpcabd/python-arabic-reshaper) with its default
 * configuration plus delete_harakat=True:
 *   - harakat are dropped (they do not survive visual reordering),
 *   - tatweel is kept, ZWJ supported, all ligature classes enabled.
 * Tables in tables.js are machine-generated from the same library.
 */
import { LETTERS, LIGATURES } from "./tables.js";

const ISOLATED = 0;
const INITIAL = 1;
const MEDIAL = 2;
const FINAL = 3;
const NOT_SUPPORTED = -1;

const ZWJ = "\u200D";
const HARAKAT =
  /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED\u08D4-\u08FF]/;

const connectsBefore = (ch) => {
  const forms = LETTERS[ch];
  return Boolean(forms && (forms[FINAL] || forms[MEDIAL]));
};
const connectsAfter = (ch) => {
  const forms = LETTERS[ch];
  return Boolean(forms && (forms[INITIAL] || forms[MEDIAL]));
};
const connectsBoth = (ch) => {
  const forms = LETTERS[ch];
  return Boolean(forms && forms[MEDIAL]);
};

/** Shape text into logical-order cells: one per visible glyph. Ligatures
 *  merge into a single cell; harakat are dropped; non-Arabic passes through. */
export function shapeCells(text) {
  const [output] = shapePass(text);
  const cells = [];
  for (const o of output) {
    if (!o.ch) continue;
    cells.push({ glyph: o.form === NOT_SUPPORTED ? o.ch : LETTERS[o.ch][o.form] });
  }
  return cells;
}

/** Reshape Arabic letters into presentation forms (still in logical order). */
export function reshape(text) {
  return shapeCells(text).map((c) => c.glyph).join("");
}

function shapePass(text) {
  if (!text) return [[]];

  const output = [];
  for (const letter of text) {
    if (HARAKAT.test(letter)) continue; // delete_harakat

    if (!(letter in LETTERS)) output.push({ ch: letter, form: NOT_SUPPORTED });
    else if (output.length === 0) output.push({ ch: letter, form: ISOLATED });
    else {
      const prev = output[output.length - 1];
      let form;
      if (prev.form === NOT_SUPPORTED) form = ISOLATED;
      else if (!connectsBefore(letter)) form = ISOLATED;
      else if (!connectsAfter(prev.ch)) form = ISOLATED;
      else if (prev.form === FINAL && !connectsBoth(prev.ch)) form = ISOLATED;
      else if (prev.form === ISOLATED) {
        prev.form = INITIAL;
        form = FINAL;
      } else {
        prev.form = MEDIAL;
        form = FINAL;
      }
      output.push({ ch: letter, form });
    }

    // A ZWJ followed by a shaped letter is redundant.
    if (output.length > 1 && output[output.length - 2].ch === ZWJ)
      output.splice(output.length - 2, 1);
  }
  if (output.length > 0 && output[output.length - 1].ch === ZWJ) output.pop();

  // Ligature pass, over text cleaned from harakat (delete_tatweel=False, so
  // tatweel stays; indices align with `output` like the original library).
  const cleaned = [...text].filter((c) => !HARAKAT.test(c)).join("");
  const cleanedUnits = [...cleaned];
  for (let i = 0; i < cleanedUnits.length; ) {
    let matched = null;
    for (const [seq, forms] of LIGATURES) {
      if (cleaned.startsWith(seq, i)) {
        matched = { seq, forms };
        break; // LIGATURES is sorted longest-first
      }
    }
    if (!matched) {
      i += 1;
      continue;
    }
    const { seq, forms } = matched;
    const a = i;
    const b = i + [...seq].length;
    if (b > output.length) break;
    const aForm = output[a].form;
    const bForm = output[b - 1].form;

    // Context matrix from arabic-reshaper: the forms of the first and last
    // replaced letters pick the ligature form.
    let ligatureForm;
    if (aForm === ISOLATED || aForm === INITIAL)
      ligatureForm = bForm === ISOLATED || bForm === FINAL ? ISOLATED : INITIAL;
    else ligatureForm = bForm === ISOLATED || bForm === FINAL ? FINAL : MEDIAL;

    if (forms[ligatureForm]) {
      output[a] = { ch: forms[ligatureForm], form: NOT_SUPPORTED };
      for (let k = a + 1; k < b; k++) output[k] = { ch: "", form: NOT_SUPPORTED };
    }
    i = b; // finditer consumes the span even when the form is unavailable
  }

  return [output];
}
