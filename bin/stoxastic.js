#!/usr/bin/env node
import { existsSync } from 'node:fs';

// A clone runs its source as it is. An installed package has no source and runs what was
// compiled from it, because Node does not run TypeScript from inside node_modules.
const source = new URL('../src/cli.ts', import.meta.url);
const { main } = await import(existsSync(source) ? source.href : new URL('../dist/cli.js', import.meta.url).href);

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
