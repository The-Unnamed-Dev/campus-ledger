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
