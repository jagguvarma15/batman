/** A secret found in a change. It names the place and the kind, never the value. */
export interface Leak {
  file: string;
  line: number;
  what: string;
}

/** Shapes that are a credential wherever they appear. */
const SHAPES: Array<[RegExp, string]> = [
  [/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/, 'a private key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'a GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{50,}\b/, 'a GitHub token'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'an Anthropic key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}/, 'an API key'],
  [/\bsk_live_[0-9A-Za-z]{24,}\b/, 'a Stripe live key'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key'],
];

/**
 * Look for secrets in the lines a change adds. `diff` is a unified diff;
 * `known` holds the values of stoXastic's own keys, which must never appear in a
 * change whatever they look like.
 */
export function scan(diff: string, known: string[] = []): Leak[] {
  const values = known.filter((value) => value.length >= 8);
  const leaks: Leak[] = [];
  let file = '';
  let line = 0;
  for (const text of diff.split('\n')) {
    if (text.startsWith('+++ ')) {
      // git ends a name that holds a space with a tab.
      file = text.slice(4).replace(/^b\//, '').replace(/\t$/, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (text.startsWith('+')) {
      const added = text.slice(1);
      const what = values.some((value) => added.includes(value)) ? "one of stoXastic's own keys" : SHAPES.find(([shape]) => shape.test(added))?.[1];
      if (what) leaks.push({ file, line, what });
      line++;
    } else if (!text.startsWith('-') && !text.startsWith('\\')) {
      line++;
    }
  }
  return leaks;
}
