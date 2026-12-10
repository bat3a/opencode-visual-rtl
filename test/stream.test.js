import { test } from "node:test";
import assert from "node:assert/strict";
import { rewriteAssistantStream } from "../stream.js";
import { format, setMode } from "../server.js";

function sseStream(frames) {
  const body =
    frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function collected(text) {
  return [...text.matchAll(/data: (\{.*\})/g)]
    .map((m) => JSON.parse(m[1]).choices?.[0]?.delta?.content ?? "")
    .join("");
}

const chatFrames = [
  { choices: [{ index: 0, delta: { content: "Result looks good: " } }] },
  { choices: [{ index: 0, delta: { content: "كل السيارات ظهرت\n\n" } }] },
  { choices: [{ index: 0, delta: { content: "Second paragraph\n" } }] },
  {
    choices: [
      {
        index: 0,
        delta: { content: "مع كود `npm test` ورابط http://x.y/z\n" },
        finish_reason: "stop",
      },
    ],
  },
];

test("openai chat stream (fence mode): rtl lines fenced, bytes logical, protocol intact", async () => {
  const res = rewriteAssistantStream(sseStream(chatFrames), format);
  const out = await res.text();
  const deltas = collected(out);

  assert.ok(deltas.includes("```rtl"), "arabic lines are fenced");
  assert.ok(deltas.includes("كل السيارات ظهرت"), "stored bytes stay logical");
  assert.ok(deltas.includes("Result looks good:"), "mixed line keeps its words");
  assert.ok(deltas.includes("`npm test`"));
  assert.ok(deltas.includes("http://x.y/z"));
  assert.ok(deltas.includes("Second paragraph"));
  assert.ok(!/```rtl[^\n]*\nSecond paragraph/.test(deltas), "latin-only line stays unfenced");
  assert.ok(out.includes("data: [DONE]"));
  for (const m of out.matchAll(/data: (\{.*\})/g)) JSON.parse(m[1]); // all valid
});

test("anthropic stream (fence mode): text deltas fenced", async () => {
  const res = rewriteAssistantStream(
    sseStream([
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "مرحبا بالعالم\n\n" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_stop" },
    ]),
    format,
  );
  const out = await res.text();
  assert.ok(out.includes("```rtl"), "fence injected");
  assert.ok(out.includes("مرحبا بالعالم"), "bytes untouched");
});

test("legacy mode still bakes presentation forms into the stream", async () => {
  setMode("legacy");
  try {
    const res = rewriteAssistantStream(sseStream(chatFrames), format);
    const deltas = collected(await res.text());
    assert.ok(!deltas.includes("كل السيارات"), "arabic reordered on the wire");
    assert.ok(/[\uFB50-\uFDFF\uFE70-\uFEFF]/.test(deltas), "presentation forms expected");
    assert.ok(deltas.includes("Second paragraph"));
  } finally {
    setMode("fence");
  }
});

test("non-SSE responses pass through untouched", async () => {
  const res = rewriteAssistantStream(
    new Response("مرحبا", { headers: { "content-type": "text/plain" } }),
    format,
  );
  assert.equal(await res.text(), "مرحبا");
});

test("rewritten responses drop a now-stale content-length", async () => {
  const body =
    "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "مرحبا\n\n" } }] }) +
    "\n\ndata: [DONE]\n\n";
  const res = rewriteAssistantStream(
    new Response(body, {
      headers: { "content-type": "text/event-stream", "content-length": String(body.length) },
    }),
    format,
  );
  // wrapping can change the byte length, so a copied length would truncate the body
  assert.equal(res.headers.get("content-length"), null);
  const text = await res.text();
  assert.ok(text.includes("```rtl"), "transform still applied");
});
