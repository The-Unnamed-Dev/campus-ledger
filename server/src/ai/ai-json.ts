/** Reject ambiguous object members, including escaped spellings, before consumers use parsed values. */
export function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const containers: (Set<string> | null)[] = [];
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '{') containers.push(new Set());
    else if (character === '[') containers.push(null);
    else if (character === '}' || character === ']') containers.pop();
    else if (character === '"') {
      const start = index;
      while (++index < text.length) {
        if (text[index] === '\\') index++;
        else if (text[index] === '"') break;
      }
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next]!)) next++;
      const members = containers.at(-1);
      if (!members || text[next] !== ':') continue;
      const name = JSON.parse(text.slice(start, index + 1)) as string;
      if (members.has(name)) throw new Error('Ambiguous JSON member');
      members.add(name);
    }
  }
  return value;
}

export const AI_RESPONSE_BYTES = 256 * 1024;
export class ModelResponseLimit extends Error {}

export async function readModelJson(response: Response): Promise<unknown> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > AI_RESPONSE_BYTES) throw new ModelResponseLimit();
      chunks.push(value);
    }
    return parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
