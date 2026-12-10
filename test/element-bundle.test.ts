/**
 * The element's bundle keeps what only some pages use out of what a page loads at once: the mapping
 * inference, every view but the waterfall, the filter bar and the insights panel are files of their own that the element imports on
 * demand, so pages that use none of `auto-mapping`, the other views, filters and `insights` do not download them. The element stays
 * one file: it imports nothing else statically.
 *
 * A chunk does not carry the modules it shares with the element (the scheduler, the DOM helpers, the
 * transform, ...): the element puts them in a registry when it is evaluated and the chunk reads them from
 * there (`build/shared-api.js`), so the page holds one copy.
 *
 * The CSS of a lazy view, of the filter bar and of the insights panel is in its file too: the element's stylesheet holds what is
 * shared, and each chunk holds its own, which it adopts when the view mounts or the bar or panel is created.
 *
 * Builds the element and the chunks the way `esbuild.config.js` does (the plugins and the chunk table come
 * from `build/chunks.js`, which both use) and reads the metafiles and the CSS.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { CARRIED_FOR_CHUNKS, CHUNKS, chunkBuilds, chunkFile, chunkImports, chunkStylePlugins, mainStyleOptions, styleOptionsFor } from '../build/chunks.js';
import { computeSharedApi, exposeSharedApi, useSharedApi } from '../build/shared-api.js';
import { makeVanillaExtractPlugins, ownedStyleFiles } from '../build/vanilla-extract.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** The mapping modules small enough to be in the element itself: the roles. */
const ALLOWED_IN_ELEMENT = ['core/mapping/types.ts'];

const common = { absWorkingDir: ROOT, bundle: true, format: 'esm', write: false, metafile: true, logLevel: 'silent' } as const;
// the code the chunks share with the element: what the element exposes and the chunks read (`build/shared-api.js`)
const api = await computeSharedApi({ root: ROOT });
const shared = { api };
const element = await esbuild.build({
  ...common,
  entryPoints: ['src/log2trace.ts'],
  outfile: 'out/log2trace.js',
  plugins: [chunkImports(false), exposeSharedApi(shared), ...makeVanillaExtractPlugins(mainStyleOptions())],
});
type TableChunk = (typeof CHUNKS)[number];
/** The chunk of the table that `esbuild.config.js` builds under this name. */
const chunkNamed = (name: string): TableChunk => {
  const found = CHUNKS.find((candidate) => candidate.name === name);
  assert.ok(found !== undefined, `the chunk table has ${name}`);
  return found;
};
// the chunk as `esbuild.config.js` builds it: with the shared code taken from the element, and, for a view, the plugins of its style manifest (it imports its `*.css.ts` files for their class names and its own CSS)
const chunkBuild = (entry: TableChunk, minify = false) => {
  const options = chunkBuilds(minify, CHUNKS, (chunk) => useSharedApi(shared, chunk))[CHUNKS.indexOf(entry)];
  return esbuild.build({ ...common, minify, entryPoints: options.entryPoints, outfile: `out/${chunkFile(entry, minify)}`, plugins: options.plugins });
};
const buildChunk = (entry: TableChunk) => chunkBuild(entry);
const chunk = await buildChunk(chunkNamed('mapping'));
const VIEWS = ['lanes', 'flame', 'service', 'sequence', 'stats'] as const;
const viewChunks = Object.fromEntries(await Promise.all(VIEWS.map(async (id) => [id, await buildChunk(chunkNamed(`view-${id}`))] as const)));
const filtersChunk = await buildChunk(chunkNamed('filters'));
const insightsChunk = await buildChunk(chunkNamed('insights'));

const jsOutput = (result: esbuild.Metafile): esbuild.Metafile['outputs'][string] => {
  const found = Object.entries(result.outputs).find(([file]) => file.endsWith('.js'));
  assert.ok(found !== undefined, 'a JavaScript output');
  return found[1];
};
const sources = (output: esbuild.Metafile['outputs'][string]): string[] => Object.keys(output.inputs).map((file) => file.replaceAll('\\', '/'));

test('the element is one file that imports only the chunk files, and only on demand', () => {
  const output = jsOutput(element.metafile);
  const expected = ['./log2trace-mapping.js', './log2trace-filters.js', './log2trace-insights.js', ...VIEWS.map((id) => `./log2trace-view-${id}.js`)].sort();
  assert.deepEqual(output.imports.map((edge) => [edge.path, edge.kind, edge.external]).sort(), expected.map((path) => [path, 'dynamic-import', true]));
});

test('the element holds the waterfall and only the meta of the other views', () => {
  const inElement = sources(jsOutput(element.metafile));
  assert.ok(inElement.some((file) => file.endsWith('views/waterfall/view.ts')), 'the waterfall is in the element');
  for (const id of VIEWS) {
    const own = inElement.filter((file) => file.includes(`views/${id}/`));
    assert.deepEqual(own.map((file) => file.slice(file.lastIndexOf('/') + 1)), ['meta.ts'], `only the ${id} view's meta.ts is in the element`);
  }
});

test('each view chunk holds its own view and no other view', () => {
  for (const id of VIEWS) {
    const inChunk = sources(jsOutput(viewChunks[id].metafile));
    for (const file of ['chunk.ts', 'view.ts']) assert.ok(inChunk.some((source) => source.endsWith(`views/${id}/${file}`)), `${id}/${file} is in its chunk`);
    assert.deepEqual(inChunk.filter((source) => VIEWS.some((other) => other !== id && source.includes(`views/${other}/`))), [], `no other lazy view is in the ${id} chunk`);
    assert.deepEqual(inChunk.filter((source) => source.includes('/element/')), [], `the ${id} chunk does not import from the element`);
    assert.deepEqual(jsOutput(viewChunks[id].metafile).imports, [], `the ${id} chunk is one file`);
  }
});

test('the inference is in the mapping file only; the element holds just the small mapping modules', () => {
  const inElement = sources(jsOutput(element.metafile)).filter((file) => file.includes('core/mapping/'));
  assert.deepEqual(inElement.filter((file) => !ALLOWED_IN_ELEMENT.some((allowed) => file.endsWith(allowed))), [], 'only the allowed mapping modules are in the element');
  const inChunk = sources(jsOutput(chunk.metafile));
  for (const file of ['core/mapping/infer.ts', 'core/mapping/advice.ts', 'core/mapping/advisors.ts', 'core/mapping/profile.ts', 'core/mapping/describe.ts']) {
    assert.ok(inChunk.some((source) => source.endsWith(file)), `${file} is in the mapping file`);
  }
});

test('the insight detectors and the model analysis are in the insights file only, not in the element or any other file', () => {
  for (const result of [element, chunk, filtersChunk, ...Object.values(viewChunks)]) {
    assert.deepEqual(sources(jsOutput(result.metafile)).filter((file) => file.includes('core/insights/')), []);
  }
  const inChunk = sources(jsOutput(insightsChunk.metafile));
  for (const file of ['core/insights/detect.ts', 'core/insights/ai/analyze.ts']) assert.ok(inChunk.some((source) => source.endsWith(file)), `${file} is in the insights file`);
});

test('the insights panel is in the insights file only; the element keeps the button and the controller', () => {
  const inElement = sources(jsOutput(element.metafile));
  assert.deepEqual(inElement.filter((file) => file.includes('shell/insights/')), [], 'no source of the panel is in the element');
  for (const file of ['shell/insights-button.ts', 'element/insights-controller.ts', 'element/insights-loader.ts']) assert.ok(inElement.some((source) => source.endsWith(file)), `${file} is in the element`);

  const output = jsOutput(insightsChunk.metafile);
  const inChunk = sources(output);
  for (const file of ['shell/insights/chunk.ts', 'shell/insights/panel.ts', 'shell/insights/cards.ts', 'shell/insights/model.ts']) assert.ok(inChunk.some((source) => source.endsWith(file)), `${file} is in the insights file`);
  assert.deepEqual(inChunk.filter((source) => source.includes('/element/')), [], 'the insights file does not import from the element');
  assert.deepEqual(output.imports, [], 'the insights file is one file');
});

test('the filter bar is in the filters file only; the element keeps the filter model and the rules', () => {
  const inElement = sources(jsOutput(element.metafile));
  assert.deepEqual(inElement.filter((file) => file.includes('shell/filter/')), [], 'no source of the bar is in the element');
  for (const file of ['core/filter-model.ts', 'core/filter.ts', 'element/filter-controller.ts']) assert.ok(inElement.some((source) => source.endsWith(file)), `${file} is in the element`);

  const output = jsOutput(filtersChunk.metafile);
  const inChunk = sources(output);
  for (const file of ['shell/filter/chunk.ts', 'shell/filter/filter-bar.ts']) assert.ok(inChunk.some((source) => source.endsWith(file)), `${file} is in the filters file`);
  assert.deepEqual(inChunk.filter((source) => source.includes('/element/')), [], 'the filters file does not import from the element');
  assert.deepEqual(output.imports, [], 'the filters file is one file');
});

test('the chunk table names the mapping file as it was named before it was a table, and one file per lazy view', () => {
  assert.deepEqual(CHUNKS.map((c) => [c.name, chunkFile(c, false), chunkFile(c, true)]), [
    ['mapping', 'log2trace-mapping.js', 'log2trace-mapping.min.js'],
    ...VIEWS.map((id) => [`view-${id}`, `log2trace-view-${id}.js`, `log2trace-view-${id}.min.js`]),
    ['filters', 'log2trace-filters.js', 'log2trace-filters.min.js'],
    ['insights', 'log2trace-insights.js', 'log2trace-insights.min.js'],
  ]);
  assert.deepEqual(chunkBuilds(true)[0], { entryPoints: ['src/element/mapping-chunk.ts'], minify: true, outfile: 'dist/log2trace-mapping.min.js', plugins: [] });
  assert.deepEqual(chunkBuilds(false).slice(1, -2).map((c) => c.entryPoints), VIEWS.map((id) => [`src/views/${id}/chunk.ts`]));
  assert.deepEqual(chunkBuilds(false).at(-2)?.entryPoints, ['src/shell/filter/chunk.ts']);
  assert.deepEqual(chunkBuilds(false).at(-1)?.entryPoints, ['src/shell/insights/chunk.ts']);
});

// The CSS of the lazy views

/** The text of the JS file of a build. */
const jsText = (result: { outputFiles?: esbuild.OutputFile[] }): string => {
  const file = result.outputFiles?.find((output) => output.path.endsWith('.js'));
  assert.ok(file !== undefined, 'a JavaScript output');
  return file.text;
};
const elementJs = jsText(element);

/** Runs a bundle that only exports data (no DOM). Every run evaluates the text again: the loader keeps a module by its URL, a failed one too. */
let runs = 0;
const load = (result: { outputFiles?: esbuild.OutputFile[] }): Promise<Record<string, unknown>> =>
  import(`data:text/javascript;base64,${Buffer.from(`${jsText(result)}
//# run ${runs++}`).toString('base64')}`) as Promise<Record<string, unknown>>;

/** The class names and `var(--name)` references that stylesheet modules export, under the names the (dev) bundles give them. */
async function classNamesOf(files: readonly string[]): Promise<string[]> {
  const exports = files.map((file, index) => `export * as m${index} from ${JSON.stringify(file.replaceAll('\\', '/'))};`);
  const result = await esbuild.build({
    ...common,
    stdin: { contents: exports.join('\n'), resolveDir: ROOT, loader: 'ts' },
    outfile: 'out/class-names.js',
    plugins: makeVanillaExtractPlugins(mainStyleOptions()),
  });
  const found = (value: unknown): string[] => {
    if (typeof value === 'string') return value.split(/\s+/);
    return typeof value === 'object' && value !== null ? Object.values(value).flatMap(found) : [];
  };
  return [...new Set(found(await load(result)).filter((name) => name !== ''))];
}

/** The `*.css.ts` files the manifest of a chunk owns, absolute. */
const stylesOf = (name: string): string[] => {
  const options = styleOptionsFor(chunkNamed(name));
  assert.ok(options !== undefined, `${name} has a style manifest`);
  return ownedStyleFiles({ ...options, absWorkingDir: ROOT });
};

/** `virtual:component-css` as the build of a chunk produces it: what its bundle embeds. */
async function chunkCss(name: string): Promise<string> {
  const result = await esbuild.build({
    ...common,
    stdin: { contents: "export { default } from 'virtual:component-css';", resolveDir: ROOT, loader: 'ts' },
    outfile: 'out/css.js',
    plugins: chunkStylePlugins(chunkNamed(name)),
  });
  const css = (await load(result)).default;
  assert.equal(typeof css, 'string');
  return css as string;
}

/** The element's own `virtual:component-css`. */
async function loadMainCss(): Promise<string> {
  const result = await esbuild.build({
    ...common,
    stdin: { contents: "export { default } from 'virtual:component-css';", resolveDir: ROOT, loader: 'ts' },
    outfile: 'out/main-css.js',
    plugins: makeVanillaExtractPlugins(mainStyleOptions()),
  });
  return (await load(result)).default as string;
}

/** How the build embeds a CSS text in a JS template literal (`build/vanilla-extract.js`). */
const embedded = (css: string): string => css.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
const classSelectors = (css: string): Set<string> => new Set(Array.from(css.matchAll(/\.([A-Za-z_][\w-]*)/g), (match) => match[1]));

test("the element's file holds no class of a lazy view's stylesheets", async () => {
  for (const id of VIEWS) {
    const names = await classNamesOf(stylesOf(`view-${id}`));
    assert.ok(names.length > 0, `the ${id} view has classes`);
    assert.deepEqual(names.filter((name) => elementJs.includes(name)), [], `no class of the ${id} view is in the element's file, CSS included`);
  }
  assert.ok(elementJs.includes('prefers-color-scheme'), 'what the views share, the tokens, is in the element');
});

test("each view's chunk embeds its own CSS, which styles every class its code uses from its own stylesheets", async () => {
  for (const id of VIEWS) {
    const css = await chunkCss(`view-${id}`);
    const js = jsText(viewChunks[id]);
    assert.ok(js.includes(embedded(css)), `the ${id} chunk embeds its CSS`);
    assert.doesNotMatch(css, /prefers-color-scheme/, 'the shared tokens stay in the element');
    const own = await classNamesOf(stylesOf(`view-${id}`));
    const classes = classSelectors(css);
    // a class has a rule; a variable (`var(--name)`) is declared or read by one
    const styled = (name: string): boolean => (name.startsWith('var(') ? css.includes(name.slice(4, -1)) : classes.has(name));
    // the CSS is cut out of the chunk's text first: what is left is the code that names the classes
    const used = own.filter((name) => js.replace(embedded(css), '').includes(name));
    assert.ok(used.length > 0, `the ${id} chunk uses classes of its own stylesheets`);
    assert.deepEqual(used.filter((name) => !styled(name)), [], `the ${id} CSS styles every class its code uses`);
  }
});

test("the element's file holds no class of the filter bar's stylesheet, and the filters file has its own CSS", async () => {
  const names = await classNamesOf(stylesOf('filters'));
  assert.ok(names.length > 0, 'the filter bar has classes');
  assert.deepEqual(names.filter((name) => elementJs.includes(name)), [], "no class of the filter bar is in the element's file, CSS included");

  const css = await chunkCss('filters');
  const js = jsText(filtersChunk);
  assert.ok(js.includes(embedded(css)), 'the filters file embeds its CSS');
  assert.doesNotMatch(css, /prefers-color-scheme/, 'the shared tokens stay in the element');
  const classes = classSelectors(css);
  const styled = (name: string): boolean => (name.startsWith('var(') ? css.includes(name.slice(4, -1)) : classes.has(name));
  const used = names.filter((name) => js.replace(embedded(css), '').includes(name));
  assert.ok(used.length > 0, 'the filters file uses classes of its stylesheet');
  assert.deepEqual(used.filter((name) => !styled(name)), [], 'the CSS styles every class the bar uses');
  // nothing the element's sheet has is repeated in the filters file
  const mainClasses = classSelectors((await loadMainCss()));
  assert.deepEqual([...classes].filter((name) => mainClasses.has(name)), [], "the filters CSS repeats no class of the element's sheet");
});

test("the element's file holds no class of the insights panel's stylesheet, and the insights file has its own CSS", async () => {
  const names = await classNamesOf(stylesOf('insights'));
  assert.ok(names.length > 0, 'the panel has classes');
  assert.deepEqual(names.filter((name) => elementJs.includes(name)), [], "no class of the panel is in the element's file, CSS included");

  const css = await chunkCss('insights');
  const js = jsText(insightsChunk);
  assert.ok(js.includes(embedded(css)), 'the insights file embeds its CSS');
  assert.doesNotMatch(css, /prefers-color-scheme/, 'the shared tokens stay in the element');
  const classes = classSelectors(css);
  const styled = (name: string): boolean => (name.startsWith('var(') ? css.includes(name.slice(4, -1)) : classes.has(name));
  const used = names.filter((name) => js.replace(embedded(css), '').includes(name));
  assert.ok(used.length > 0, 'the insights file uses classes of its stylesheet');
  assert.deepEqual(used.filter((name) => !styled(name)), [], 'the CSS styles every class the panel uses');
  // the button's own sheet is the element's: nothing of it is repeated in the insights file
  const mainClasses = classSelectors((await loadMainCss()));
  assert.deepEqual([...classes].filter((name) => mainClasses.has(name)), [], "the insights CSS repeats no class of the element's sheet");
});

/** The class names and variables the given stylesheet modules export when a bundle with these plugins compiles them (minified builds give short names). */
async function namesWith(files: readonly string[], plugins: esbuild.Plugin[], minify: boolean): Promise<Record<string, string>> {
  const exports = files.map((file, index) => `export * as m${index} from ${JSON.stringify(file.replaceAll('\\', '/'))};`);
  const result = await esbuild.build({ ...common, minify, stdin: { contents: exports.join('\n'), resolveDir: ROOT, loader: 'ts' }, outfile: 'out/names.js', plugins });
  const flat: Record<string, string> = {};
  const walk = (prefix: string, value: unknown): void => {
    if (typeof value === 'string') flat[prefix] = value;
    else if (typeof value === 'object' && value !== null) for (const [key, inner] of Object.entries(value)) walk(`${prefix}.${key}`, inner);
  };
  walk('', await load(result));
  return flat;
}

test('minified builds name a stylesheet the same in the element and in every chunk that imports it', async () => {
  const shared = [resolve(ROOT, 'src/kit/a11y.css.ts'), resolve(ROOT, 'src/kit/theme/tokens.css.ts')];
  for (const minify of [false, true]) {
    const inElement = await namesWith(shared, makeVanillaExtractPlugins(mainStyleOptions()), minify);
    assert.ok(Object.keys(inElement).length > 0, 'the shared sheets export names');
    for (const entry of CHUNKS.filter((chunk) => chunk.styles !== undefined)) {
      assert.deepEqual(await namesWith(shared, chunkStylePlugins(entry), minify), inElement, `${entry.name}: shared names equal the element's (minify: ${minify})`);
      // a chunk's own sheets get the same names whichever bundle compiles them: the CSS it embeds is the CSS its code names
      const own = ownedStyleFiles({ ...(styleOptionsFor(entry) as NonNullable<ReturnType<typeof styleOptionsFor>>), absWorkingDir: ROOT });
      const named = await namesWith(own, chunkStylePlugins(entry), minify);
      const css = await chunkCssWith(entry.name, minify);
      const classes = classSelectors(css);
      const classNames = Object.values(named).filter((value) => !value.startsWith('var('));
      assert.ok(classNames.length > 0, `${entry.name} exports class names`);
      // the CSS the chunk embeds (built by the nested build) selects only classes under the names the chunk's own build gives its code
      const exported = new Set(classNames.flatMap((value) => value.split(/\s+/)).filter((name) => name !== ''));
      const foreign = [...classes].filter((name) => !exported.has(name));
      assert.deepEqual(foreign, [], `${entry.name}: every class the CSS selects is a name the code gets (minify: ${minify})`);
      assert.ok(classes.size > 0 && [...classes].every((name) => exported.has(name)), `${entry.name}: the CSS has rules (minify: ${minify})`);
    }
  }
});

/** `virtual:component-css` of a chunk, built with or without minification. */
async function chunkCssWith(name: string, minify: boolean): Promise<string> {
  const result = await esbuild.build({
    ...common,
    minify,
    stdin: { contents: "export { default } from 'virtual:component-css';", resolveDir: ROOT, loader: 'ts' },
    outfile: 'out/css-min.js',
    plugins: chunkStylePlugins(chunkNamed(name)),
  });
  return (await load(result)).default as string;
}

test('the manifests of the element and of the chunks own every stylesheet under src/, each once', () => {
  const all = readdirSync(resolve(ROOT, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.css.ts'))
    .map((entry) => resolve(entry.parentPath, entry.name));
  const options = [mainStyleOptions(), ...CHUNKS.map((entry) => styleOptionsFor(entry)).filter((entry) => entry !== undefined)];
  const owned = options.flatMap((entry) => ownedStyleFiles({ ...entry, absWorkingDir: ROOT }));
  assert.deepEqual(owned.filter((file, index) => owned.indexOf(file) !== index), [], 'no stylesheet is in two manifests');
  assert.deepEqual(all.sort(), owned.sort(), 'every stylesheet is in a manifest');
  for (const id of VIEWS) assert.ok(stylesOf(`view-${id}`).length > 0, `the ${id} view owns stylesheets`);
  assert.ok(stylesOf('filters').length > 0, 'the filter bar owns stylesheets');
  assert.ok(stylesOf('insights').length > 0, 'the insights panel owns stylesheets');
  assert.equal(chunkNamed('mapping').styles, undefined, 'the mapping chunk has no CSS');
});

// The code the chunks share with the element

const allChunks = await Promise.all(CHUNKS.map(async (entry) => [entry, await chunkBuild(entry)] as const));

/** Runs the registry module of the element: the shared modules and the line that publishes them, nothing else of the element. */
async function evaluateRegistry(): Promise<unknown[]> {
  const result = await esbuild.build({
    ...common,
    stdin: { contents: "import 'virtual:shared-api';", resolveDir: ROOT, loader: 'ts' },
    outfile: 'out/registry.js',
    plugins: [exposeSharedApi(shared)],
  });
  await load(result);
  const registry: unknown = Reflect.get(globalThis, Symbol.for(api.key));
  assert.ok(Array.isArray(registry), 'the registry is a list');
  return registry as unknown[];
}

/** The modules of `src/` (not stylesheets) that a bundle's output really contains code of. */
const codeModules = (output: esbuild.Metafile['outputs'][string]): string[] =>
  Object.entries(output.inputs)
    .filter(([file, input]) => input.bytesInOutput > 0 && !file.includes(':') && file.endsWith('.ts') && !file.endsWith('.css.ts'))
    .map(([file]) => file.replaceAll('\\', '/'))
    .sort();

test('no code is both in the element and in a chunk, and every chunk is still one file', () => {
  assert.ok(api.shared.length > 0, 'there are shared modules');
  const inElement = new Set(codeModules(jsOutput(element.metafile)));
  for (const [entry, result] of allChunks) {
    const output = jsOutput(result.metafile);
    assert.deepEqual(codeModules(output).filter((file) => inElement.has(file)), [], `the ${entry.name} chunk holds no code the element has`);
    assert.deepEqual(output.imports, [], `the ${entry.name} chunk is one file`);
  }
});

test('exposing the shared code brings into the element only the modules it carries for the chunks', async () => {
  // what a chunk takes from the element must already be there, or be listed on purpose: sharing must not move a chunk's code into every page by accident
  const alone = await esbuild.build({
    ...common,
    entryPoints: ['src/log2trace.ts'],
    outfile: 'out/log2trace.js',
    plugins: [chunkImports(false), exposeSharedApi({ api: undefined }), ...makeVanillaExtractPlugins(mainStyleOptions())],
  });
  const before = codeModules(jsOutput(alone.metafile));
  assert.deepEqual(CARRIED_FOR_CHUNKS.filter((module) => before.includes(module)), [], 'a carried module is one the element does not use itself');
  assert.deepEqual(codeModules(jsOutput(element.metafile)), [...before, ...CARRIED_FOR_CHUNKS].sort());
});

test('no code is in more than one chunk: a module several chunks need is carried by the element', () => {
  const owners = new Map<string, string[]>();
  for (const [entry, result] of allChunks) {
    for (const file of codeModules(jsOutput(result.metafile))) owners.set(file, [...(owners.get(file) ?? []), entry.name]);
  }
  const repeated = [...owners].filter(([, names]) => names.length > 1).map(([file, names]) => `${file} (${names.join(', ')})`);
  assert.deepEqual(repeated, [], 'add each to CARRIED_FOR_CHUNKS in build/chunks.js, or keep it in one chunk');
});

test('the element holds the modules the chunks share, the frame scheduler among them', () => {
  // the element holds each of them, which is what makes sharing possible
  const inElement = sources(jsOutput(element.metafile));
  for (const file of ['src/kit/scheduler.ts', 'src/kit/dom.ts', 'src/core/transform.ts']) {
    assert.ok(api.shared.includes(file) && inElement.includes(file), `${file} is shared and in the element`);
  }
  assert.ok(allChunks.every(([, result]) => !sources(jsOutput(result.metafile)).includes('src/kit/scheduler.ts')), 'the frame scheduler is in no chunk: one frame loop for the page');
});

test('a chunk evaluated without the registry of its build says that the element has to load it', async () => {
  const mapping = allChunks.find(([entry]) => entry.name === 'mapping');
  assert.ok(mapping !== undefined);
  const message = /log2trace-mapping\.js must be loaded by the log2trace\.js of the same build/;
  await assert.rejects(load(mapping[1]), message);
  // the registry of another build has another name, and does not do
  const other = Symbol.for('log2trace-ui/shared@00000000');
  Reflect.set(globalThis, other, []);
  try {
    await assert.rejects(load(mapping[1]), message);
  } finally {
    Reflect.deleteProperty(globalThis, other);
  }
  const minified = await chunkBuild(chunkNamed('mapping'), true);
  await assert.rejects(load(minified), /log2trace-mapping\.min\.js must be loaded by the log2trace\.min\.js of the same build/);
});

test('the element exposes exactly the computed API, and a chunk that finds it runs', async () => {
  assert.match(api.key, /^log2trace-ui\/shared@[0-9a-f]{8}$/);
  assert.ok(elementJs.includes(`Symbol.for("${api.key}")`), 'the element publishes the registry under the key of the API');
  assert.ok(api.modules.length > 0 && api.modules.every(({ names }) => names.length > 0), 'every module in the API has names');
  const registry = await evaluateRegistry();
  try {
    assert.deepEqual(registry.map((entry) => Object.keys(entry as object)), api.modules.map(({ names }) => names), 'one entry per module, with exactly its names');
    for (const [entry] of allChunks) {
      for (const [module, names] of Object.entries(api.used[entry.name])) {
        const index = api.modules.findIndex((candidate) => candidate.module === module);
        assert.ok(index >= 0 && names.every((name) => api.modules[index].names.includes(name)), `${entry.name}: ${module} is in the API with the names the chunk takes`);
      }
    }
    const mapping = allChunks.find(([entry]) => entry.name === 'mapping');
    assert.ok(mapping !== undefined);
    assert.equal(typeof (await load(mapping[1])).inferTransformConfig, 'function', 'the mapping chunk runs on the shared modules');
  } finally {
    Reflect.deleteProperty(globalThis, Symbol.for(api.key));
  }
});
