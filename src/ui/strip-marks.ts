// A folded list shows each item as a few letters from its name. Two items whose names start the same
// way (orchard-site and orchard-api) must not look the same, so the letters are picked for the whole list.

/** Short words that say nothing about which item it is. */
const FILLER = new Set(["a", "an", "the", "of", "for", "to", "in", "on", "and", "with", "my", "is"]);

/** The words of a name: split on spaces, dashes, dots and underscores, and where camelCase turns. */
function wordsOf(name: string): string[] {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const telling = words.filter((word) => !FILLER.has(word.toLowerCase()));
  return telling.length ? telling : words;
}

/** The marks a name could have, the best first. */
function candidates(name: string): string[] {
  const words = wordsOf(name);
  if (!words.length) return ["·"];
  const chars = (word: string) => [...word];
  const first = chars(words[0]);
  const found: string[] = [];
  if (words.length > 1) {
    found.push(first[0] + chars(words[1])[0]);
    found.push(first[0] + chars(words[words.length - 1])[0]);
    for (const word of words.slice(1)) for (const char of chars(word).slice(1)) found.push(first[0] + char);
  }
  for (const char of first.slice(1)) found.push(first[0] + char);
  for (const word of words.slice(1)) for (const char of chars(word)) found.push(first[0] + char);
  if (!found.length) found.push(first[0]);
  return [...new Set(found.map((mark) => mark.toUpperCase()))];
}

/**
 * One mark of up to two letters for each name, in the same order. Names with a mark of their own
 * keep their first choice; the others take the next one nobody has, and a number when none is left.
 */
export function stripMarks(names: readonly string[]): string[] {
  const options = names.map(candidates);
  const wanted = new Map<string, number>();
  for (const list of options) wanted.set(list[0], (wanted.get(list[0]) ?? 0) + 1);
  const taken = new Set(options.filter((list) => wanted.get(list[0]) === 1).map((list) => list[0]));
  return options.map((list, index) => {
    if (wanted.get(list[0]) === 1) return list[0];
    const free = list.find((mark) => !taken.has(mark));
    const mark = free ?? `${list[0][0]}${index + 1}`;
    taken.add(mark);
    return mark;
  });
}
