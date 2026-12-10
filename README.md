# opencode-visual-rtl

Read Arabic in [OpenCode](https://opencode.ai) from terminals that do not
implement bidirectional text, most notably the **VS Code integrated terminal**
(xterm.js), **Alacritty**, **kitty**, and plain **xterm**.

These terminals paint every cell left-to-right and have no bidi reordering
(xterm.js's RTL support has been an open issue since 2017), so assistant
messages in Arabic, Persian, or Urdu render scrambled.

The plugin is two parts. The server part marks assistant prose that contains
Arabic with ` ```rtl ` fences while leaving the bytes **exactly as the model
wrote them**. The TUI part registers an `rtl` renderer that shapes, reorders,
wraps and right-aligns those blocks **at display time, at the width the text
actually has**. Resize the pane and everything — including older messages —
re-lays itself out for the new width.

Requires a recent OpenCode (the TUI's custom code-block renderer API landed
in the 2.5 line). On older builds, or where the TUI part cannot load, set
`"mode": "legacy"` for the display-independent byte-level behavior.

## Install

```jsonc
// opencode.json (global or project)
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-visual-rtl"]
}
```

(Or, to run unreleased code straight from a clone, a local path:
`"plugins": ["/path/to/opencode-visual-rtl"]`.)

Options:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-visual-rtl",
      "options": { "mode": "fence", "margin": 12, "align": true }
    }
  ]
}
```

- `mode`: `fence` (default) as described above, or `legacy` to bake
  presentation forms and visual order into the stored bytes instead — the
  display-independent fallback for setups that do not load the TUI part.
- `margin`: assumed gap between the terminal edge and the code paint area
  (3-32 columns) until the renderer's first measurement learns the real one.
  Lower it only if Arabic floats too far inside the edge; raise it only if a
  line tail ever wraps to the left margin.
- `align`: right-align right-to-left lines (default true). Latin-led lines
  always stay left-aligned; a paragraph that starts in Arabic is fenced and
  rendered as Arabic regardless of embedded English.
- `wrap` (legacy mode only): columns the byte pipeline pre-wraps to
  (default 80; `false` disables). The fence-mode renderer ignores it — it
  wraps to the real paint width.
- `debug` (TUI option): trace every layout decision — measured box, terminal
  width, learned margin — into `opencode-visual-rtl-tui.log` in the system
  temp folder. Load, setup, and error lines are always recorded there.

Option changes reload live. Code changes apply when the package `version`
bumps — the plugin loader caches each part by version, so bump it after
editing the plugin in place. If you add the TUI part to a plugin the running
service already knew, one `opencode service restart` is required: the service
caches each plugin's list of parts.

## What is transformed, what is not

| Content | Behavior |
| --- | --- |
| Arabic / Persian / Urdu lines | fenced, then rendered: joining, bracket mirroring, wrapping, right alignment |
| Latin words inside Arabic lines | stay LTR, correct position, correct alignment |
| Fenced code blocks | byte-identical |
| Inline `code` | byte-identical |
| URLs and Markdown link constructs | byte-identical |
| Stored assistant text | logical order, byte-for-byte what the model wrote |
| Model context | fences stripped by an outbound hook; the model sees its own clean text |
| User messages, tool output, file contents | untouched |

## How it works

OpenCode 2 gives plugins no post-generation text hook; the only place
assistant prose can be seen before it is stored and rendered is the
provider's HTTP response stream (`session.hook("http.response")`).

1. **Mark** — the stream rewriter releases whole Markdown paragraphs and
   wraps runs of Arabic-containing lines in ` ```rtl ` fences. Bytes inside
   are untouched. A `context` hook strips the fences again on outbound
   requests, so provider history stays clean.
2. **Render** — the TUI part registers a Markdown code-block renderer for
   `rtl`. For every block: inline code, links and URLs are tokenized; Arabic
   letters become presentation forms (port of `arabic-reshaper`, including
   lam-alif and word ligatures); Unicode bidi levels (`bidi-js`) are reduced
   to a visual string with UAX#9 rule L4 bracket mirroring; lines are
   word-wrapped and right-aligned to the renderable's real width.
3. **Resize** — renderer resize events re-layout every visible block, so
   width is never baked into storage. This also fixes historical messages
   after a resize, which no byte-level approach can do.

A paragraph is released only once it fully arrives (a line must finish before
it can be reordered), so text appears paragraph by paragraph in every mode;
the bytes of Latin-only text are never changed.

## Known trade-offs

- **Copy from the screen** captures the painted cells, which are shaped and
  reordered; copy paths that read stored text (exports, raw views, web or
  desktop UI) get real logical Arabic.
- **Diacritics** (harakat) are dropped when painting: combining marks do not
  survive visual reordering. The stored bytes keep them.
- **Web/desktop clients without this TUI** show fenced Arabic as code blocks:
  readable and correctly ordered, but code-styled.
- Messages generated **before installing** render as they were stored.
- Providers whose route uses a **WebSocket** connection (some OpenAI
  configurations) bypass HTTP response hooks entirely; there the plugin is
  inert and text renders scrambled, as without it.
- If your terminal **does** implement bidi natively, remove the plugin.

## Development

```bash
npm test
```

No `npm install` needed — the package has zero dependencies (bidi-js ships
vendored in `vendor/`).

`test/goldens.json` pins the shaping/reordering core against the reference
implementation (python `arabic-reshaper` + `python-bidi`). Bracket mirroring
and display layout are deliberate extensions beyond that reference and are
covered by their own tests.

## License

MIT — includes code adapted from [opencode-rtl](https://github.com/razavioo/opencode-rtl)
and [arabic-reshaper](https://github.com/mpcabd/python-arabic-reshaper), both MIT.
