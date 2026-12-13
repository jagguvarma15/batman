#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

/** Run the tool with these arguments and return what it prints. */
export function main(args) {
  if (args.includes('--version')) return version;
  if (args.includes('--help')) return 'usage: tool [--version] [--help]';
  return 'tool: nothing to do';
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(main(process.argv.slice(2)));
