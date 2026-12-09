/**
 * The shared API of the build (`build/shared-api.js`) on a small project of its own
 * (`test/fixtures/build/shared-api/`): every form of import a chunk can use on a module it shares with
 * the element, what the API lists, that a built chunk runs on the element's registry, and the forms the
 * build refuses. `element-bundle.test.ts` checks the real element and chunks.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { chunkBuilds } from '../build/chunks.js';
import { computeSharedApi, exposeSharedApi, useSharedApi } from '../build/shared-api.js';

const ROOT = fileURLToPath(new URL('./fixtures/build/shared-api/', import.meta.url));

const FORMS = { name: 'forms', entry: 'src/chunk.ts' };
const REEXPORT = { name: 'reexport', entry: 'src/reexport.ts' };
const LAZY = { name: 'lazy', entry: 'src/lazy.ts' };
const COUNTING = { name: 'counting', entry: 'src/counting.ts' };
const STATEFUL = { name: 'stateful', entry: 'src/stateful.ts' };

const common = { absWorkingDir: ROOT, bundle: true, format: 'esm', write: false, logLevel: 'silent' } as const;
let runs = 0;
/** Evaluates the text of a build as a module (once: the text differs each time). */
const run = (result: esbuild.BuildResult): Promise<Record<string, unknown>> =>
  import(`data:text/javascript;base64,${Buffer.from(`${result.outputFiles?.[0].text}\n//# run ${runs++}`).toString('base64')}`) as Promise<Record<string, unknown>>;

test('the API lists the names each chunk takes from the modules of the element, whatever the import form', async () => {
  const api = await computeSharedApi({ root: ROOT, chunks: [FORMS], carried: [] });
  // `chunk-only.ts` is in no bundle of the element, so it is not shared; `effect.ts` is only imported for its effect; `element/` is the element's own
  assert.deepEqual(api.shared, ['src/counter.ts', 'src/effect.ts', 'src/lib.ts', 'src/ns.ts']);
  assert.deepEqual(api.modules, [
    { module: 'src/lib.ts', names: ['alpha', 'beta', 'default'] },
    { module: 'src/ns.ts', names: ['one', 'two'] },
  ]);
  assert.deepEqual(api.used, { forms: { 'src/lib.ts': ['alpha', 'beta', 'default'], 'src/ns.ts': ['one', 'two'] } });
  assert.match(api.key, /^log2trace-ui\/shared@[0-9a-f]{8}$/);
  assert.deepEqual(await computeSharedApi({ root: ROOT, chunks: [FORMS], carried: [] }), api, 'the same sources give the same API and key');
  const none = await computeSharedApi({ root: ROOT, chunks: [], carried: [] });
  assert.notEqual(none.key, api.key, 'the key depends on the API');
});

test('a built chunk runs on the registry of the element and has no copy of the shared modules', async () => {
  const api = await computeSharedApi({ root: ROOT, chunks: [FORMS], carried: [] });
  const holder = { api };
  const [options] = chunkBuilds(false, [FORMS], (chunk) => useSharedApi(holder, chunk));
  const chunk = await esbuild.build({ ...common, metafile: true, entryPoints: options.entryPoints, outfile: 'out/forms.js', plugins: options.plugins });
  const text = chunk.outputFiles[0].text;
  assert.doesNotMatch(text, /return "default"|= "alpha"|= 1;|sharedApiFixtureEffect/, 'no source of a shared module is in the chunk');
  assert.match(text, /own = "own"/, 'a module that is not shared is');

  await assert.rejects(run(chunk), /log2trace-forms\.js must be loaded by the log2trace\.js of the same build/);

  const registry = await esbuild.build({
    ...common,
    stdin: { contents: "import 'virtual:shared-api';", resolveDir: ROOT, loader: 'ts' },
    outfile: 'out/registry.js',
    plugins: [exposeSharedApi(holder)],
  });
  await run(registry);
  try {
    const { forms } = await run(chunk);
    assert.deepEqual(forms, ['default', 'alpha', 'beta', { one: 1, two: 2 }, 'own']);
  } finally {
    Reflect.deleteProperty(globalThis, Symbol.for(api.key));
    Reflect.deleteProperty(globalThis, 'sharedApiFixtureEffect');
  }
});

test('a chunk that re-exports a shared module with export *, or imports one dynamically, fails the build', async () => {
  await assert.rejects(computeSharedApi({ root: ROOT, chunks: [REEXPORT], carried: [] }), /Unhandled re-export of src\/lib\.ts/);
  await assert.rejects(computeSharedApi({ root: ROOT, chunks: [LAZY], carried: [] }), /can only be imported with an import statement/);
});

test("a chunk that takes a variable from the element, or bundles a copy of the element's own module, fails the build", async () => {
  await assert.rejects(computeSharedApi({ root: ROOT, chunks: [COUNTING], carried: [] }), /src\/counter\.ts exports a variable/);
  await assert.rejects(computeSharedApi({ root: ROOT, chunks: [STATEFUL], carried: [] }), /bundles a copy of the element's own src\/element\/state\.ts/);
});

test('a module the element carries for the chunks is shared although the element does not use it', async () => {
  const api = await computeSharedApi({ root: ROOT, chunks: [FORMS], carried: ['src/chunk-only.ts'] });
  assert.ok(api.shared.includes('src/chunk-only.ts'));
  assert.deepEqual(api.used.forms['src/chunk-only.ts'], ['own']);
  const [options] = chunkBuilds(false, [FORMS], (chunk) => useSharedApi({ api }, chunk));
  const chunk = await esbuild.build({ ...common, entryPoints: options.entryPoints, outfile: 'out/forms.js', plugins: options.plugins });
  assert.doesNotMatch(chunk.outputFiles[0].text, /own = "own"/, 'the chunk takes it from the element');
  for (const carried of ['src/element/state.ts', 'src/missing.ts', 'lib/outside.ts']) {
    await assert.rejects(computeSharedApi({ root: ROOT, chunks: [FORMS], carried: [carried] }), /cannot be carried for the chunks/);
  }
});
