/**
 * Per-segment Markdown-aware visual-RTL transform.
 *
 * For each line: fenced code passes through untouched; inline `code`, image
 * and link constructs, and URLs are swapped for opaque tokens; the rest is
 * reshaped into presentation forms and reordered with the Unicode bidi
 * algorithm under an explicit base direction (first strong character, like a
 * browser). Tokens are restored afterwards, so technical text never flips.
 *
 * Lines over `wrapColumns` are hard-wrapped in logical order and each chunk
 * is reordered on its own: a bidi-blind terminal soft-wraps an over-long
 * visual-order line with LTR semantics, which stacks the halves of an Arabic
 * line in the wrong reading order. The plugin `wrap` option sets the column
 * budget (a number, or false to disable).
 */
import { shapeCells } from "./shaper.js";
import { reorderCells } from "./visual.js";

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const CODE = /(`+)(?:.+?)\1/s;
const IMAGE = /!\[[^\]]*\]\([^)]*\)/;
const LINK = /\[[^\]]*\]\([^)]*\)/;
const URL = /(?:https?:\/\/|www\.)\S+/;
const TOKEN = /\uE000(\d+)\uE001/g;
const TOKEN_AT = /^\uE000(\d+)\uE001/;

/** True when the text contains RTL-script characters worth transforming. */
export const hasArabic = (text) => text ? ARABIC.test(text) : false;

let wrapColumns = 80;
let alignRight = true;

/** false/0 disables pre-wrapping; integers >= 24 set the column budget. */
export function setWrapColumns(value) {
  if (value === false || value === 0 || value === "false") wrapColumns = 0;
  else if (Number.isInteger(value) && value >= 24) wrapColumns = value;
}

/** Pad right-to-left lines to the wrap width (needs a wrap width to target). */
export function setAlign(value) {
  alignRight = value !== false && value !== "false";
}

/** Paragraph direction by first strong character. */
export function firstStrongDirection(line) {
  for (const ch of line) {
    if (ARABIC.test(ch)) return "rtl";
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) return "ltr";
  }
  return "ltr";
}

function protect(line) {
  const spans = [];
  const stash = (pattern) => (all) => {
    spans.push(all);
    return `\uE000${spans.length - 1}\uE001`;
  };
  // Drop any private-use sentinels the model's own text carries (copy/paste of
  // flipped terminal output can contain them): only our tokens may survive.
  let out = line.replace(/[\uE000\uE001]/g, "");
  for (const pattern of [CODE, IMAGE, LINK, URL])
    out = out.replace(new RegExp(pattern.source, pattern.flags.includes("s") ? "gs" : "g"), stash(pattern));
  return [out, spans];
}

const unprotect = (line, spans) =>
  line.replace(TOKEN, (token, i) => (Number(i) < spans.length ? spans[Number(i)] : token));

/** Terminal columns of a protected string; a token costs its span's length. */
function widthOf(protectedLine, spans) {
  let width = 0;
  const rest = [...protectedLine];
  for (let i = 0; i < rest.length; ) {
    const token = TOKEN_AT.exec(rest.slice(i).join(""));
    if (token) {
      const span = spans[Number(token[1])];
      width += span ? [...span].length : token[0].length;
      i += [...token[0]].length;
    } else {
      width += 1;
      i += 1;
    }
  }
  return width;
}

/** Split a protected string into word-bounded chunks within `columns`. */
function chunkProtected(protectedLine, spans, columns) {
  const chunks = [];
  let current = "";
  for (const piece of protectedLine.split(/(?<= )/)) {
    const pieceWidth = widthOf(piece, spans);
    if (current && widthOf(current, spans) + pieceWidth > columns) {
      chunks.push(current.trimEnd());
      current = piece;
    } else current += piece;
  }
  if (current.trim()) chunks.push(current.trimEnd());
  return chunks;
}

/**
 * Transform one Markdown line. `direction` overrides the line's own
 * first-strong detection; pre-wrapped chunks inherit the parent direction.
 */
export function transformLine(line, direction = firstStrongDirection(line)) {
  if (!hasArabic(line)) return line;
  const [protectedLine, spans] = protect(line);
  const shapeReorder = (text) => unprotect(reorderCells(shapeCells(text), direction), spans);
  // A bidi display anchors RTL lines to the right margin; the terminal always
  // draws from column 0, so push the visual string right with no-break spaces
  // up to the wrap width. Plain spaces would die in Markdown (collapse, or
  // four+ indentation becomes a code block); \u00A0 is literal text that
  // renders as one cell.
  // Two columns of every budget go to the hard-break spaces of wrapped
  // chunks, so ALL RTL lines share one visible right edge.
  const pad = (visual) => {
    if (!alignRight || direction !== "rtl") return visual;
    const target = wrapColumns - 2;
    const len = [...visual].length;
    return len < target ? "\u00A0".repeat(target - len) + visual : visual;
  };
  if (wrapColumns && widthOf(protectedLine, spans) > wrapColumns) {
    // two-space + newline: the CommonMark hard break, invisible if a renderer
    // collapses it, so chunks stay separate physical lines after Markdown
    const chunks = chunkProtected(protectedLine, spans, wrapColumns - 2);
    return chunks.map((chunk) => pad(shapeReorder(chunk))).join("  \n");
  }
  return pad(shapeReorder(protectedLine));
}

/** Transform a Markdown segment (multi-line, fence-aware). */
export function transformText(text) {
  if (!hasArabic(text)) return text;
  const out = [];
  let fence = "";
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    const marker = trimmed.startsWith("```") ? "```" : trimmed.startsWith("~~~") ? "~~~" : "";
    if (fence) {
      out.push(line);
      if (marker === fence) fence = "";
    } else if (marker) {
      fence = marker;
      out.push(line);
    } else {
      out.push(transformLine(line));
    }
  }
  return out.join("\n");
}

/**
 * Fence mode (the default): the stored text stays logical and byte-identical;
 * lines containing Arabic are wrapped in ```rtl blocks that the TUI part of
 * this plugin renders at display time. No shaping, no padding, no width baked
 * in — the renderer owns all of that.
 */
export const RTL_FENCE = "```rtl";

export function fenceRtlProse(text) {
  if (text.includes(RTL_FENCE)) return text; // already fenced (or the model's own): hands off
  const out = [];
  let fence = "";
  let run = [];
  let blanks = 0;
  const flushRun = () => {
    if (!run.length) return;
    out.push(RTL_FENCE, run.join("\n"), "```");
    run = [];
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    const marker = trimmed.startsWith("```") ? "```" : trimmed.startsWith("~~~") ? "~~~" : "";
    if (fence) {
      out.push(line);
      if (marker === fence) fence = "";
      continue;
    }
    if (!line.trim()) {
      // hold blanks: they join the open run, or close the paragraph outside
      if (run.length) blanks++;
      else out.push(line);
      continue;
    }
    if (marker || !hasArabic(line)) {
      flushRun();
      out.push(...Array(blanks).fill(""));
      blanks = 0;
      if (marker) fence = marker;
      out.push(line);
      continue;
    }
    run.push(...Array(blanks).fill(""), line);
    blanks = 0;
  }
  flushRun();
  out.push(...Array(blanks).fill(""));
  return out.join("\n");
}

/** Restore text fenced by `fenceRtlProse`, for what the model gets back. */
export function unfenceRtl(text) {
  return text
    .replace(/^```rtl[^\S\n]*\n([\s\S]*?)^```[^\S\n]*\n?/gm, "$1")
    .replace(/\n$/, ""); // a trailing fence would otherwise leave one newline too many
}

/**
 * Render-time layout for the TUI: logical fenced text in, painted block out.
 * Each line: protect → logical-order wrap at `width` → shape → reorder.
 * Right-to-left lines are padded right with plain spaces (no Markdown runs
 * inside a code block, so plain spaces are exact); Latin-led lines align left.
 */
export function layoutRtl(text, width, rtlPad = true) {
  const columns = Math.max(20, width);
  return text
    .split("\n")
    .map((line) => layoutRtlLine(line, columns, rtlPad))
    .join("\n");
}

function layoutRtlLine(line, columns, rtlPad) {
  if (!hasArabic(line)) return line;
  const direction = firstStrongDirection(line);
  const [protectedLine, spans] = protect(line);
  const shapeReorder = (chunk) => unprotect(reorderCells(shapeCells(chunk), direction), spans);
  const visual = widthOf(protectedLine, spans) > columns
    ? chunkProtected(protectedLine, spans, columns).map(shapeReorder).join("\n")
    : shapeReorder(protectedLine);
  if (direction !== "rtl" || !rtlPad) return visual;
  return visual
    .split("\n")
    .map((row) => " ".repeat(Math.max(0, columns - [...row].length)) + row)
    .join("\n");
}
