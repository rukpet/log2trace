/**
 * The element's bundle keeps the mapping inference out of what a page loads at once: it is a file of
 * its own that the element imports on demand, so pages that never use `auto-mapping` do not download
 * it. The element stays one file: it imports nothing else statically.
 *
 * Builds the element and the mapping file the way `esbuild.config.js` does and reads the metafiles.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { makeVanillaExtractPlugins } from '../build/vanilla-extract.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** The mapping modules small enough to be in the element itself: the roles, and the description of a mapping. */
const ALLOWED_IN_ELEMENT = ['core/mapping/types.ts', 'core/mapping/describe.ts'];

/** The same rewrite as `esbuild.config.js`: the dynamic import of the chunk entry becomes the mapping file. */
const mappingImport: esbuild.Plugin = {
  name: 'mapping-chunk-import',
  setup(build) {
    build.onResolve({ filter: /mapping-chunk\.ts$/ }, (args) => (args.kind === 'dynamic-import' ? { path: './log2trace-mapping.js', external: true } : undefined));
  },
};

const common = { absWorkingDir: ROOT, bundle: true, format: 'esm', write: false, metafile: true, logLevel: 'silent' } as const;
const element = await esbuild.build({
  ...common,
  entryPoints: ['src/log2trace.ts'],
  outfile: 'out/log2trace.js',
  plugins: [mappingImport, ...makeVanillaExtractPlugins({ manifest: 'src/styles.ts' })],
});
const chunk = await esbuild.build({ ...common, entryPoints: ['src/element/mapping-chunk.ts'], outfile: 'out/log2trace-mapping.js' });

const jsOutput = (result: esbuild.Metafile): esbuild.Metafile['outputs'][string] => {
  const found = Object.entries(result.outputs).find(([file]) => file.endsWith('.js'));
  assert.ok(found !== undefined, 'a JavaScript output');
  return found[1];
};
const sources = (output: esbuild.Metafile['outputs'][string]): string[] => Object.keys(output.inputs).map((file) => file.replaceAll('\\', '/'));

test('the element is one file that imports only the mapping file, and only on demand', () => {
  const output = jsOutput(element.metafile);
  assert.deepEqual(output.imports.map((edge) => [edge.path, edge.kind, edge.external]), [['./log2trace-mapping.js', 'dynamic-import', true]]);
});

test('the inference is in the mapping file only; the element holds just the small mapping modules', () => {
  const inElement = sources(jsOutput(element.metafile)).filter((file) => file.includes('core/mapping/'));
  assert.deepEqual(inElement.filter((file) => !ALLOWED_IN_ELEMENT.some((allowed) => file.endsWith(allowed))), [], 'only the allowed mapping modules are in the element');
  const inChunk = sources(jsOutput(chunk.metafile));
  for (const file of ['core/mapping/infer.ts', 'core/mapping/advice.ts', 'core/mapping/advisors.ts', 'core/mapping/profile.ts']) {
    assert.ok(inChunk.some((source) => source.endsWith(file)), `${file} is in the mapping file`);
  }
});
