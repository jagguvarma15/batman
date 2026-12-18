/** One line short enough to head something: all of it, else its first sentence, else as many whole words as fit. */
export function headline(line: string, most: number): string {
  if (line.length <= most) return line;
  const sentence = /^.{20,}?[.!?](?=\s)/.exec(line)?.[0];
  if (sentence && sentence.length <= most) return sentence;
  const cut = line.slice(0, most - 1);
  const words = /\s/.test(line.charAt(most - 1)) ? cut : cut.replace(/\s+\S*$/, '');
  // A word as long as a link would leave next to nothing.
  return `${(words.length < most / 2 ? cut : words).trimEnd()}…`;
}
