/** One server-sent event. */
export interface ServerEvent {
  event?: string;
  data: string;
}

/**
 * Read a byte stream as server-sent events. An event may arrive split across
 * chunks, or several in one; either way each comes out whole.
 */
export async function* events(body: AsyncIterable<Uint8Array>): AsyncGenerator<ServerEvent> {
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = (block: string): ServerEvent | null => {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    return data.length ? { event, data: data.join('\n') } : null;
  };
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const end = /\r?\n\r?\n/.exec(buffer);
      if (!end) break;
      const parsed = parse(buffer.slice(0, end.index));
      buffer = buffer.slice(end.index + end[0].length);
      if (parsed) yield parsed;
    }
  }
  const last = parse(buffer + decoder.decode());
  if (last) yield last;
}

/** One event in the form the Anthropic Messages API streams it. */
export const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
