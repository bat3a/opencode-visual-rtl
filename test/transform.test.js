import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  transformText,
  transformLine,
  firstStrongDirection,
  setWrapColumns,
  setAlign,
  fenceRtlProse,
  unfenceRtl,
  layoutRtl,
} from "../transform.js";
import { format } from "../server.js";

// Most tests pin the reference shaping/reorder pipeline, which neither wraps
// nor pads; the wrap/align behaviour has its own tests below.
setAlign(false);

const goldens = JSON.parse(readFileSync(new URL("./goldens.json", import.meta.url), "utf8"));

test("matches the python-bidi + arabic-reshaper reference on every golden", () => {
  for (const { input, expected } of goldens) {
    assert.equal(transformText(input), expected, `input: ${JSON.stringify(input)}`);
  }
});

test("direction detection", () => {
  assert.equal(firstStrongDirection("مرحبا"), "rtl");
  assert.equal(firstStrongDirection("hello مرحبا"), "ltr");
  assert.equal(firstStrongDirection("— مرحبا"), "rtl"); // dashes are neutral
  assert.equal(firstStrongDirection(""), "ltr");
});

test("latin-only text passes through byte-identical", () => {
  const s = "npm run build opens http://localhost:3000/ar";
  assert.equal(transformText(s), s);
});

test("fenced code blocks are never transformed", () => {
  const block = "```js\nconst سلام = 1;\n```";
  assert.equal(transformText(block), block);
});

test("inline code, links and URLs survive inside arabic lines", () => {
  const line = "شغّل `npm test` وراجع http://example.com/x";
  const out = transformLine(line);
  assert.ok(out.includes("`npm test`"));
  assert.ok(out.includes("http://example.com/x"));
});

test("format() guards: never flip twice, never crash", () => {
  const once = format("مرحبا بالعالم");
  assert.notEqual(once, "مرحبا بالعالم");
  assert.equal(format(once), once); // fenced output re-entered: hands off
  assert.equal(format(""), "");
  assert.equal(format("plain"), "plain");
  const flipped = transformText("مرحبا بالعالم"); // legacy presentation forms
  assert.equal(format(flipped), flipped); // old messages in history: untouched
});

test("odd-level brackets are mirrored (UAX#9 L4)", () => {
  assert.equal(transformLine("قال (نعم) تماما"), "ﺎﻣﺎﻤﺗ (ﻢﻌﻧ) ﻝﺎﻗ");
});

test("brackets around LTR runs stay unmirrored, pairs intact", () => {
  const out = transformLine("مرحبا (hello) بالعالم");
  assert.ok(out.includes("(hello)"), out);
});

test("tokens in protected spans survive mirroring untouched", () => {
  const out = transformLine("مرحبا [رابط](http://x.y/z) عالم");
  assert.ok(out.includes("[رابط](http://x.y/z)"), out);
});

test("long lines are pre-wrapped so the terminal cannot reorder wrapped halves", () => {
  const long = Array(40).fill("كلمة").join(" ");
  const out = transformLine(long);
  const lines = out.split("\n");
  assert.ok(lines.length > 1, "expected the long line to wrap");
  for (const line of lines) assert.ok([...line.trimEnd()].length <= 80, `over 80 cols: ${line.length}`);
  // the first reordered line must hold the logical sentence's tail (its last
  // visual word is the FIRST logical word), proving chunks kept RTL reading order
  assert.ok(lines[0].includes("ﺔﻤﻠﻛ"), lines[0]);
});

test("wrap option can be widened or disabled", () => {
  const long = Array(40).fill("كلمة").join(" ");
  setWrapColumns(false);
  assert.equal(transformLine(long).split("\n").length, 1);
  setWrapColumns(120);
  assert.ok(transformLine(long).split("\n").length > 1);
  setWrapColumns(80);
});

test("RTL lines are padded to the wrap width, left edge flush right", () => {
  setAlign(true);
  try {
    const out = transformLine("مرحبا بالعالم");
    assert.ok(out.startsWith("\u00A0"), "visual string pushed right");
    assert.equal([...out].length, 78, "padded to the shared right edge (wrap - 2 for the hard break)");
    assert.ok(out.trimEnd().includes("ﺎﺒﺣﺮﻣ"), "shaped text intact");
  } finally {
    setAlign(false);
  }
});

test("alignment follows the line's first strong character", () => {
  setAlign(true);
  try {
    // Arabic first, English mixed in: still a right-aligned line
    const rtl = transformLine("مرحبا hello بالعالم");
    assert.equal([...rtl].length, 78);
    assert.ok(rtl.includes("hello"), "latin word survives inside the padded line");
    // Latin first: left-aligned, untouched
    const ltr = transformLine("hello مرحبا");
    assert.ok(!ltr.startsWith("\u00A0"), "latin-led line is not padded");
    // fenced code and pure latin never padded
    assert.equal(transformText("```js\nمرحبا\n```"), "```js\nمرحبا\n```");
    assert.equal(transformText("plain text"), "plain text");
  } finally {
    setAlign(false);
  }
});

test("long RTL lines pad every wrapped chunk to one shared edge", () => {
  setAlign(true);
  try {
    const out = transformLine(Array(40).fill("كلمة").join(" "));
    const lines = out.split(/\n/);
    assert.ok(lines.length > 1);
    for (const line of lines) {
      assert.equal([...line.trimEnd()].length, 78, "shared right edge");
      assert.ok([...line].length <= 80, "physical line fits the 80-col budget");
    }
  } finally {
    setAlign(false);
  }
});

test("forged sentinel sequences cannot inject spans at paint time", () => {
  // \uE000N\uE001 is the protection token alphabet; the model's own text can
  // only reach the screen verbatim (fence mode), and the renderer must not
  // let it impersonate a token while laying the line out.
  const out = layoutRtl("مرحبا \uE0000\uE001 عالم", 60);
  assert.ok(!out.includes("undefined"), out);
  assert.ok(!/[\uE000\uE001]/.test(out), out);
  const mixed = layoutRtl("مرحبا `code` \uE0000\uE001 عالم", 60);
  assert.ok(mixed.includes("`code`"), mixed);
  assert.ok(!mixed.includes("undefined"), mixed);
});

test("fence mode wraps Arabic lines without touching their bytes", () => {
  assert.equal(fenceRtlProse("مرحبا بالعالم"), "```rtl\nمرحبا بالعالم\n```");
});

test("fence mode groups Arabic runs and keeps Latin outside", () => {
  assert.equal(fenceRtlProse("مرحبا\nlatin line"), "```rtl\nمرحبا\n```\nlatin line");
  assert.equal(fenceRtlProse("مرحبا\n\nكلمة ثانية"), "```rtl\nمرحبا\n\nكلمة ثانية\n```");
  assert.equal(fenceRtlProse("مرحبا\n\nlatin"), "```rtl\nمرحبا\n```\n\nlatin");
});

test("fence mode leaves fenced code untouched", () => {
  const block = "```js\nconst سلام = 1;\n```";
  assert.equal(fenceRtlProse(block), block);
});

test("fencing is idempotent and round-trips for the model", () => {
  const mixed = "مقدمة\n\nEnglish paragraph\n\nخاتمة مع `كود`";
  const fenced = fenceRtlProse(mixed);
  assert.equal(fenceRtlProse(fenced), fenced);
  assert.equal(unfenceRtl(fenced), mixed);
});

test("layoutRtl right-aligns with plain spaces at the requested width", () => {
  const out = layoutRtl("مرحبا بالعالم", 40);
  const lines = out.split("\n");
  assert.equal(lines.length, 1);
  assert.equal([...lines[0]].length, 40);
  assert.ok(lines[0].startsWith(" "), "padded right");
  assert.ok(!out.includes("\u00A0"), "no NBSP needed inside a code block");
  assert.ok(/[\uFB50-\uFEFF]/.test(lines[0]), "shaped for painting");
});

test("layoutRtl wraps long lines at one edge, reading order intact", () => {
  const out = layoutRtl(Array(30).fill("كلمة").join(" "), 40);
  const lines = out.split("\n");
  assert.ok(lines.length > 2, "wrapped");
  for (const line of lines) assert.equal([...line].length, 40, JSON.stringify(line));
  // right edge of the FIRST line = first logical word: reading starts top-right
  assert.ok(lines[0].endsWith("ﺔﻤﻠﻛ"), lines[0]);
});

test("layoutRtl keeps Latin-led lines left-aligned and Latin-only lines verbatim", () => {
  assert.equal(layoutRtl("hello", 30), "hello");
  const mixed = layoutRtl("Result: مرحبا", 30);
  assert.ok(!mixed.startsWith(" "), "latin-led line stays left");
  assert.ok(/[\uFB50-\uFEFF]/.test(mixed), "its Arabic is still shaped");
});

test("layoutRtl protects inline code, links and URLs", () => {
  const out = layoutRtl("شغّل `npm test` وراجع http://example.com/x الآن", 60);
  assert.ok(out.includes("`npm test`"), out);
  assert.ok(out.includes("http://example.com/x"), out);
});
