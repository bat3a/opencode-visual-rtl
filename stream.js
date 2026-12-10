/**
 * SSE assistant-stream rewriter, vendored and adapted from `opencode-rtl` v1.0.0
 * (MIT) — https://github.com/razavioo/opencode-rtl — with one change: the text
 * formatter may be async (the transform is injected, not hard-wired).
 *
 * OpenCode 2 has no post-generation text hook, so the provider's HTTP response
 * is the only place a plugin can transform assistant prose before it is stored
 * and rendered. Anything unrecognised is forwarded byte-for-byte, so an
 * unsupported protocol degrades to "no transform" instead of a broken session.
 */

const SSE_MEDIA_TYPE = "text/event-stream";

export function rewriteAssistantStream(response, format) {
  const body = response.body;
  if (!body) return response;
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes(SSE_MEDIA_TYPE))
    return response;

  const rewriter = new SseRewriter(format);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const transform = new TransformStream({
    async transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });

      let boundary = nextFrameBoundary(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.end);
        buffer = buffer.slice(boundary.end);
        controller.enqueue(encoder.encode(await rewriter.frame(frame, boundary.separator)));
        boundary = nextFrameBoundary(buffer);
      }
    },
    async flush(controller) {
      buffer += decoder.decode();
      const tail = buffer ? await rewriter.frame(buffer, "") : "";
      const pending = await rewriter.finish();
      if (tail || pending) controller.enqueue(encoder.encode(tail + pending));
    },
  });

  // Reshaping can change the UTF-8 byte length of the stream, so a copied
  // content-length would lie to the reader; let the body speak for itself.
  const headers = new Headers(response.headers);
  headers.delete("content-length");

  return new Response(body.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Locates the end of the first complete SSE frame, separator included. */
function nextFrameBoundary(buffer) {
  const match = /(?:\r\n|\n|\r)(?:\r\n|\n|\r)/.exec(buffer);
  if (!match) return undefined;
  return { end: match.index + match[0].length, separator: match[0] };
}

/**
 * Accumulates one assistant text stream and releases it in formatted segments.
 * Formatting must see whole Markdown blocks, so segments are cut at blank
 * lines outside fenced code.
 */
class TextStream {
  pending = "";

  constructor(format) {
    this.format = format;
  }

  async push(delta) {
    if (!delta) return "";
    this.pending += delta;
    const cut = lastSafeSplit(this.pending);
    if (cut < 0) return "";
    const segment = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    try {
      return await this.format(segment);
    } catch {
      return segment;
    }
  }

  async flush() {
    if (!this.pending) return "";
    const segment = this.pending;
    this.pending = "";
    try {
      return await this.format(segment);
    } catch {
      return segment;
    }
  }
}

/** Offset just past the last blank line outside a code fence, or -1. */
function lastSafeSplit(text) {
  const parts = text.split(/(\r?\n)/);
  let offset = 0;
  let safe = -1;
  let fence = "";

  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index] ?? "";
    const newline = parts[index + 1] ?? "";
    const trimmed = line.trimStart();
    const marker = trimmed.startsWith("```") ? "```" : trimmed.startsWith("~~~") ? "~~~" : "";

    if (fence) {
      if (marker && trimmed.startsWith(fence)) fence = "";
    } else if (marker) {
      fence = marker;
    }

    offset += line.length + newline.length;
    if (!fence && newline && !line.trim()) safe = offset;
  }

  return safe;
}

/** Rewrites assistant text in the SSE frames of a provider response. */
class SseRewriter {
  streams = new Map();
  geminiParts = new Map();
  separator = "\n\n";
  eol = "\n";
  openaiChunk = undefined;

  constructor(format) {
    this.format = format;
  }

  async frame(frame, separator) {
    if (separator) {
      this.separator = separator;
      this.eol = /\r\n|\n|\r/.exec(separator)?.[0] ?? "\n";
    }
    try {
      return await this.rewrite(frame, separator);
    } catch {
      return frame;
    }
  }

  /** Emits anything still buffered when the stream ends without a terminal event. */
  async finish() {
    const frames = [];
    for (const [key, stream] of this.streams) {
      const rest = await stream.flush();
      if (rest) frames.push(...this.deltaFrames(key, rest));
    }
    this.streams.clear();
    this.geminiParts.clear();
    return frames.join("");
  }

  async rewrite(frame, separator) {
    const parsed = parseFrame(frame, separator, this.eol);
    if (!parsed) return frame;

    const payload = JSON.parse(parsed.data);
    if (!isRecord(payload)) return frame;

    const original = JSON.stringify(payload);
    const extra = await this.apply(payload);
    const rewritten = JSON.stringify(payload);
    return extra.join("") + (rewritten === original ? frame : parsed.render(rewritten));
  }

  /** Mutates a decoded SSE payload in place; returns frames to write before it. */
  async apply(payload) {
    const type = typeof payload.type === "string" ? payload.type : undefined;

    if (type === "error" || isRecord(payload.error)) {
      this.streams.clear();
      this.geminiParts.clear();
      return [];
    }

    // Anthropic Messages.
    if (type === "content_block_delta") {
      const delta = asRecord(payload.delta);
      if (delta && delta.type === "text_delta" && typeof delta.text === "string") {
        delta.text = await this.stream(anthropicKey(payload)).push(delta.text);
      }
      return [];
    }
    if (type === "content_block_stop") return this.close(anthropicKey(payload));
    if (type === "message_stop") {
      const pending = await this.finish();
      return pending ? [pending] : [];
    }

    // OpenAI Responses.
    if (type === "response.output_text.delta" && typeof payload.delta === "string") {
      payload.delta = await this.stream(responsesKey(payload)).push(payload.delta);
      return [];
    }
    if (type === "response.output_text.done") {
      const frames = await this.close(responsesKey(payload));
      if (typeof payload.text === "string") payload.text = await this.format(payload.text);
      return frames;
    }
    if (type === "response.output_item.done" || type === "response.completed") {
      await formatOutputText(payload, this.format);
      return [];
    }

    // OpenAI chat completions.
    if (Array.isArray(payload.choices)) {
      this.openaiChunk = payload;
      for (const entry of payload.choices) {
        const choice = asRecord(entry);
        if (!choice) continue;
        const key = `openai:${String(choice.index ?? 0)}`;
        const delta = asRecord(choice.delta);
        if (delta && typeof delta.content === "string") {
          delta.content = await this.stream(key).push(delta.content);
        }
        if (choice.finish_reason != null && delta) {
          const rest = (await this.streams.get(key)?.flush()) ?? "";
          this.streams.delete(key);
          if (rest) delta.content = typeof delta.content === "string" ? delta.content + rest : rest;
        }
      }
      return [];
    }

    // Gemini.
    if (Array.isArray(payload.candidates)) {
      for (const entry of payload.candidates) {
        const candidate = asRecord(entry);
        if (!candidate) continue;
        const candidateIndex = Number(candidate.index ?? 0);
        const content = asRecord(candidate.content);
        const parts = asArray(content?.parts);
        for (const [partIndex, part] of parts.entries()) {
          const record = asRecord(part);
          if (!record || record.thought === true || typeof record.text !== "string") continue;
          const key = geminiKey(candidateIndex, partIndex);
          this.geminiParts.set(key, { candidateIndex, partIndex, role: content?.role });
          record.text = await this.stream(key).push(record.text);
        }
        if (candidate.finishReason != null) {
          for (const [key, metadata] of this.geminiParts) {
            if (metadata.candidateIndex !== candidateIndex) continue;
            const rest = (await this.streams.get(key)?.flush()) ?? "";
            this.streams.delete(key);
            this.geminiParts.delete(key);
            if (!rest) continue;
            const part = asRecord(parts[metadata.partIndex]);
            if (part && typeof part.text === "string") part.text += rest;
          }
        }
      }
      return [];
    }

    return [];
  }

  stream(key) {
    let stream = this.streams.get(key);
    if (!stream) {
      stream = new TextStream(this.format);
      this.streams.set(key, stream);
    }
    return stream;
  }

  async close(key) {
    const rest = (await this.streams.get(key)?.flush()) ?? "";
    this.streams.delete(key);
    return rest ? this.deltaFrames(key, rest) : [];
  }

  /** Rebuilds a protocol-appropriate delta frame carrying buffered text. */
  deltaFrames(key, text) {
    const [protocol, ...rest] = key.split(":");

    if (protocol === "anthropic") {
      return [
        this.render("content_block_delta", {
          type: "content_block_delta",
          index: Number(rest[0] ?? 0),
          delta: { type: "text_delta", text },
        }),
      ];
    }

    if (protocol === "responses") {
      return [
        this.render("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: rest[0] ?? "",
          output_index: Number(rest[1] ?? 0),
          content_index: Number(rest[2] ?? 0),
          delta: text,
        }),
      ];
    }

    if (protocol === "openai" && this.openaiChunk) {
      const template = this.openaiChunk;
      return [
        this.render(undefined, {
          id: template.id,
          object: template.object,
          created: template.created,
          model: template.model,
          choices: [{ index: Number(rest[0] ?? 0), delta: { content: text }, finish_reason: null }],
        }),
      ];
    }

    if (protocol === "gemini") {
      const metadata = this.geminiParts.get(key);
      if (!metadata) return [];
      const parts = Array.from({ length: metadata.partIndex + 1 }, () => ({}));
      parts[metadata.partIndex] = { text };
      return [
        this.render(undefined, {
          candidates: [
            {
              index: metadata.candidateIndex,
              content: { ...(metadata.role === undefined ? {} : { role: metadata.role }), parts },
            },
          ],
        }),
      ];
    }

    return [];
  }

  render(event, payload) {
    const data = `data: ${JSON.stringify(payload)}`;
    return (event ? `event: ${event}${this.eol}${data}` : data) + this.separator;
  }
}

function parseFrame(frame, separator, eol) {
  const body = separator ? frame.slice(0, frame.length - separator.length) : frame;
  const lines = body.split(/\r\n|\n|\r/);
  const dataLines = [];
  const values = [];

  lines.forEach((line, index) => {
    if (!line.startsWith("data:")) return;
    dataLines.push(index);
    values.push(line.slice(5).replace(/^ /, ""));
  });

  if (!dataLines.length) return undefined;
  const data = values.join("\n");
  if (data === "[DONE]" || !data.trim().startsWith("{")) return undefined;

  return {
    data,
    render: (replacement) => {
      const rebuilt = [...lines];
      rebuilt[dataLines[0]] = `data: ${replacement}`;
      for (const index of dataLines.slice(1)) rebuilt[index] = undefined;
      return rebuilt.filter((line) => line !== undefined).join(eol) + separator;
    },
  };
}

function anthropicKey(payload) {
  return `anthropic:${String(payload.index ?? 0)}`;
}

function responsesKey(payload) {
  return `responses:${String(payload.item_id ?? "")}:${String(payload.output_index ?? 0)}:${String(payload.content_index ?? 0)}`;
}

function geminiKey(candidateIndex, partIndex) {
  return `gemini:${candidateIndex}:${partIndex}`;
}

/** Formats every `output_text` part reachable in a terminal Responses payload. */
async function formatOutputText(value, format) {
  if (Array.isArray(value)) {
    for (const entry of value) await formatOutputText(entry, format);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  if (record.type === "output_text" && typeof record.text === "string") {
    record.text = await format(record.text);
    return;
  }
  for (const entry of Object.values(record)) await formatOutputText(entry, format);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value) {
  return isRecord(value) ? value : undefined;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}
