/**
 * opencode-visual-rtl — TUI part.
 *
 * Registers an "rtl" Markdown code-block renderer: the server part fences
 * right-to-left prose as ```rtl blocks whose bytes stay logical, and here, at
 * display time, each block is shaped, reordered, word-wrapped and
 * right-aligned. Width comes from the laid-out element when available and
 * from the renderer otherwise; resize events and a deferred pass after first
 * layout recompute everything, so nothing depends on a guessed budget.
 *
 * Diagnostics append to `opencode-visual-rtl-tui.log` in the system temp
 * folder so a silent failure
 * stays invisible to the user but not to us.
 */
import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutRtl } from "./transform.js";

const LOG = join(tmpdir(), "opencode-visual-rtl-tui.log");
const DEFAULT_MARGIN = 12; // assumed gap between terminal edge and code paint area
const SAFETY = 3; // slack so a slightly-off margin can never trigger a wrap
const MIN_WIDTH = 20;
const MAX_TRACKED_BLOCKS = 400;

const note = (message) => {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // diagnostics must never break rendering
  }
};

// Quiet by default: only load/setup/errors land in the log. The `debug`
// option (TUI part) turns on the per-render width tracing we used to
// diagnose the paint issues; rotation keeps the file small.
let verbose = false;
const vnote = (message) => {
  if (verbose) note(message);
};

// Rotation: this file is a debug aid, not a journal; keep it small.
try {
  if (statSync(LOG).size > 262144) writeFileSync(LOG, "");
} catch {
  // first run or unreadable: nothing to rotate
}

// Proof of import: if the TUI loads this module at all, this line lands.
note("module evaluated");

/** Find the renderable that actually holds painted code text, if reachable. */
function findCarrier(element) {
  const queue = element ? [element] : [];
  for (let seen = 0; queue.length && seen < 64; seen++) {
    const node = queue.shift();
    if (typeof node?.content === "string") return node;
    for (const child of node?.getChildren?.() ?? []) queue.push(child);
  }
  return undefined;
}

export default {
  id: "opencode-visual-rtl.tui",
  setup(ctx) {
    note(`setup; renderer=${ctx?.renderer ? "ok" : "MISSING"} markdown=${ctx?.markdown ? "ok" : "MISSING"}`);
    const options = ctx?.options ?? {};
    verbose = options.debug === true;
    const rtlPad = options.align !== false;

    // carrier id -> { carrier, source }, so resizes re-layout what is on screen
    const blocks = new Map();
    let relayoutTimer = 0;

    const numeric = (v) => {
      if (typeof v === "number") return v;
      if (typeof v?.value === "number") return v.value; // OpenTUI layout Value { value, unit }
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };

    // A carrier's box goes stale: after a resize the host re-wraps elements
    // without re-laying-out the old renderable, so its getWidth() keeps
    // reporting the pre-resize size and padding to it overflows (the tail bug).
    // Only a fresh render callback sees a trustworthy box; in between, derive
    // from the live terminal width minus the paint margin learned there.
    let margin = Number.isInteger(options.margin) ? Math.min(32, Math.max(SAFETY, options.margin)) : DEFAULT_MARGIN;
    let renderCount = 0;

    const widthFor = (carrier, fresh, tag) => {
      const terminal = numeric(ctx.renderer?.width) || 80;
      const raw = numeric(carrier?.getWidth?.());
      let width;
      if (fresh && raw > MIN_WIDTH && raw <= terminal) {
        width = raw - SAFETY;
        margin = Math.min(32, Math.max(SAFETY, terminal - raw + SAFETY));
      } else {
        width = terminal - margin;
      }
      const safe = Math.max(MIN_WIDTH, width);
      if (tag) note(`${tag}: box=${raw} fresh=${!!fresh} terminal=${terminal} margin=${margin} -> ${safe}`);
      return safe;
    };

    const relayoutAll = (tag) => {
      let first = true;
      for (const block of blocks.values()) {
        try {
          // never trust stored boxes here: resize relayout uses terminal-margin
          const trace = first && verbose ? tag : "";
          block.carrier.content = layoutRtl(block.source, widthFor(null, false, trace), rtlPad);
          first = false;
        } catch (error) {
          note(`relayout failed: ${error?.message ?? error}`);
        }
      }
    };

    const scheduleRelayout = () => {
      if (relayoutTimer) return;
      relayoutTimer = setTimeout(() => {
        relayoutTimer = setTimeout(() => {
          relayoutTimer = 0;
          relayoutAll("deferred");
        }, 400);
        relayoutAll("deferred-first");
      }, 150);
    };

    const onResize = () => relayoutAll("resize");
    ctx.renderer?.on?.("resize", onResize);

    let unregister = () => {};
    try {
      unregister = ctx.markdown.registerCodeBlockRenderer("rtl", (block, context) => {
        const element = context.defaultRender();
        const source = block?.text ?? "";
        try {
          const carrier = findCarrier(element);
          if (!carrier) {
            note(`no text carrier on default renderable (${element?.constructor?.name ?? typeof element})`);
            return element;
          }
          renderCount++;
          const width = widthFor(carrier, true, verbose && renderCount <= 6 ? `render#${renderCount}` : "");
          carrier.content = layoutRtl(source, width, rtlPad);
          if (blocks.size > MAX_TRACKED_BLOCKS) blocks.clear();
          blocks.set(carrier?.id ?? carrier, { carrier, source });
          scheduleRelayout(); // the host may paint before layout settles
        } catch (error) {
          note(`render failed: ${error?.message ?? error}`);
        }
        return element;
      });
      note("registered rtl renderer");
    } catch (error) {
      note(`registerCodeBlockRenderer threw: ${error?.message ?? error}`);
    }

    return () => {
      ctx.renderer?.off?.("resize", onResize);
      if (relayoutTimer) clearTimeout(relayoutTimer);
      unregister?.();
      blocks.clear();
      note("teardown");
    };
  },
};
