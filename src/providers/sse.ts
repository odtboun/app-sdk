/**
 * SSE parsing from raw bytes.
 *
 * The trap this avoids: reading the stream with a line iterator loses the blank
 * line that terminates a frame, and every event then disappears while the
 * request "succeeds". Frames are split on the byte sequence, never on a line
 * boundary alone, and a frame with no data is not an event.
 */

export interface SseFrame {
  event: string | null;
  data: string;
}

export async function* readSse(response: Response, signal: AbortSignal): AsyncGenerator<SseFrame> {
  if (response.body === null) return;
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = response.body.getReader();

  try {
    for (;;) {
      if (signal.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (match === null) break;
        const raw = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const frame = parseFrame(raw);
        if (frame !== null) yield frame;
      }
    }
    buffer += decoder.decode();
    const tail = parseFrame(buffer);
    if (tail !== null) yield tail;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream is already gone; nothing to release.
    }
  }
}

function parseFrame(raw: string): SseFrame | null {
  if (raw.trim() === "") return null;
  let event: string | null = null;
  const data: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith(":")) continue; // comment / keepalive
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
      continue;
    }
  }
  if (data.length === 0) return null;
  return { event, data: data.join("\n") };
}
