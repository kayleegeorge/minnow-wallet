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

  const handleLine = (rawLine: string): SSEEvent | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return flushEvent();
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const payload = line.slice(5);
      dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
    }
    // Anything else, including ":" comments (heartbeats), is ignored.
    return null;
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
        const evt = handleLine(buffer.slice(0, newlineIdx));
        buffer = buffer.slice(newlineIdx + 1);
        if (evt) yield evt;
        newlineIdx = buffer.indexOf('\n');
      }
    }

    // The stream may end without a trailing blank line.
    buffer += decoder.decode();
    for (const line of buffer.split('\n')) {
      const evt = handleLine(line);
      if (evt) yield evt;
    }
    const finalEvt = flushEvent();
    if (finalEvt) yield finalEvt;
  } finally {
    reader.releaseLock();
  }
}
