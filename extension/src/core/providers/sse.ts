interface SSEEvent {
  event?: string;
  data: string;
}

/**
 * Parses a Server-Sent Events (text/event-stream) ReadableStream incrementally.
 */
export async function* parseSSEStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SSEEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SSEEvent | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return null;
    }
    const evt: SSEEvent = {
      ...(currentEvent ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    };
    currentEvent = undefined;
    dataLines = [];
    return evt;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel();
        return;
      }

      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }

        if (line === '') {
          const evt = flushEvent();
          if (evt) yield evt;
        } else if (line.startsWith(':')) {
          // SSE comment / heartbeat
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const payload = line.slice(5);
          dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
        }

        newlineIdx = buffer.indexOf('\n');
      }
    }

    // Flush remaining buffer if stream ended without trailing newline
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice(6).trim();
        } else if (rawLine.startsWith('data:')) {
          const payload = rawLine.slice(5);
          dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
        }
      }
    }
    const finalEvt = flushEvent();
    if (finalEvt) yield finalEvt;
  } finally {
    reader.releaseLock();
  }
}
