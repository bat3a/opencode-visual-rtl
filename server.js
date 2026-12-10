/**
 * opencode-visual-rtl — OpenCode plugin that makes Arabic readable in
 * bidi-blind terminals (VS Code's integrated terminal / xterm.js, Alacritty,
 * kitty, xterm).
 *
 * Fence mode (default): assistant lines containing Arabic are wrapped in
 * ```rtl blocks while their bytes stay logical; the ./tui part of this plugin
 * registers an "rtl" Markdown code-block renderer that shapes, reorders,
 * word-wraps and right-aligns the content at display time, at the renderable's
 * real laid-out width. Resizes re-render every visible block, history
 * included, and stored text stays copy-friendly logical Arabic. An
 * outgoing-request hook strips the fences again so the model never sees them.
 *
 * Legacy mode ("mode": "legacy"): the pre-TUI pipeline — presentation forms,
 * visual order and padding are baked into the bytes on the wire.
 *
 * The SSE stream-rewriting mechanism is vendored from `opencode-rtl` (MIT) —
 * OpenCode 2 exposes assistant prose only on the provider's response stream.
 */
import { rewriteAssistantStream } from "./stream.js";
import {
  transformText,
  fenceRtlProse,
  unfenceRtl,
  hasArabic,
  setWrapColumns,
  setAlign,
} from "./transform.js";

const PRESENTATION = /[\uFB50-\uFDFF\uFE70-\uFEFF]/;

let mode = "fence";

export function setMode(value) {
  mode = value === "legacy" ? "legacy" : "fence";
}

export function format(segment) {
  if (!segment) return segment;
  if (!hasArabic(segment)) return segment; // pure Latin: fast path
  if (PRESENTATION.test(segment)) return segment; // guard: never flip twice
  try {
    return mode === "legacy" ? transformText(segment) : fenceRtlProse(segment);
  } catch {
    return segment; // the reply must survive the renderer's quirks
  }
}

/** Strips this plugin's fences from the outbound model request. */
function unfenceOutbound(event) {
  for (const message of event?.messages ?? []) {
    const parts = Array.isArray(message?.content)
      ? message.content
      : Array.isArray(message?.parts)
        ? message.parts
        : [];
    for (const part of parts) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.includes("```rtl"))
        part.text = unfenceRtl(part.text);
    }
  }
}

export default {
  id: "opencode-visual-rtl",
  async setup(ctx) {
    const options = ctx?.options ?? {};
    if ("mode" in options) setMode(options.mode);
    if ("wrap" in options) setWrapColumns(options.wrap);
    if ("align" in options) setAlign(options.align);
    await ctx.session.hook("http.response", (event) => {
      if (event.kind !== "primary") return;
      if (!event.response?.ok) return;
      event.response = rewriteAssistantStream(event.response, format);
    });
    if (mode === "fence") await ctx.session.hook("context", unfenceOutbound);
  },
};
