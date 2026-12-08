import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const esbuild = require('../../node_modules/esbuild');

fs.mkdirSync(path.resolve('pipeline/dist'), { recursive: true });
esbuild.buildSync({
  entryPoints: ['pipeline/cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'pipeline/dist/cli.mjs',
  external: ['electron', '../../electron/*'],
  banner: {
    js: 'import { createRequire as __lianhuaCreateRequire } from "node:module"; const require = __lianhuaCreateRequire(import.meta.url);',
  },
});

const stat = fs.statSync('pipeline/dist/cli.mjs');
console.log(`Bundled pipeline/dist/cli.mjs (${(stat.size / 1024).toFixed(1)} KiB)`);
