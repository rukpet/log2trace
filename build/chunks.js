import { dirname, resolve } from 'node:path';
import { makeVanillaExtractPlugins } from './vanilla-extract.js';

/**
 * The chunks of the element: code that a page loads from a file of its own, only when it needs it.
 *
 * The element (`dist/log2trace.js`, `.min.js`) is one file that works alone. A chunk is a second
 * bundle, `dist/log2trace-<name>.js` and `.min.js`, that the element imports on demand by a relative
 * path (`src/element/chunk-loader.ts` loads it, and does not remember a failure). The chunk does not
 * bundle the modules it shares with the element: it reads them at run time from a registry the element
 * fills when it is evaluated (`build/shared-api.js`), so the element stays one file that works alone and
 * the code is on the page once. A chunk therefore only runs when the element of the same build loaded it.
 *
 * Adding a chunk is one line in {@link CHUNKS}: `esbuild.config.js` builds it and rewrites the dynamic
 * import of its entry in the element, and `test/element-bundle.test.ts` builds it the same way.
 *
 * A chunk with its own CSS has a style manifest (see `build/vanilla-extract.js`) in its own directory:
 * the chunk's `virtual:component-css` is that CSS only, and the element's is everything else. The
 * options for each bundle come from {@link mainStyleOptions} and {@link styleOptionsFor}, so that the
 * build and the tests that mirror it cannot disagree about which manifest owns which stylesheet.
 *
 * @typedef {object} Chunk
 * @property {string} name - Names the file: `log2trace-<name>.js`.
 * @property {string} entry - The chunk's entry point, relative to the repository root. The element imports it dynamically.
 * @property {string} [styles] - The chunk's style manifest, relative to the repository root, if it has CSS of its own. Every `*.css.ts` file below its directory belongs to the chunk, and the chunk imports `virtual:component-css`.
 */

/** @type {readonly Chunk[]} */
export const CHUNKS = [
  // The mapping inference for `auto-mapping` (`src/element/mapping-loader.ts`).
  { name: 'mapping', entry: 'src/element/mapping-chunk.ts' },
  // The views other than the waterfall (`src/element/lazy-views.ts`): each is loaded when its tab is declared (when the browser is idle) or opened, and brings its CSS.
  { name: 'view-lanes', entry: 'src/views/lanes/chunk.ts', styles: 'src/views/lanes/styles.ts' },
  { name: 'view-flame', entry: 'src/views/flame/chunk.ts', styles: 'src/views/flame/styles.ts' },
  { name: 'view-service', entry: 'src/views/service/chunk.ts', styles: 'src/views/service/styles.ts' },
  { name: 'view-sequence', entry: 'src/views/sequence/chunk.ts', styles: 'src/views/sequence/styles.ts' },
  { name: 'view-stats', entry: 'src/views/stats/chunk.ts', styles: 'src/views/stats/styles.ts' },
  // The filter bar (`src/element/trace-visualizer.ts`): loaded at once when the page has filters (`<trace-filter>`, `filterConfigs`), with its CSS. The filter model and the rules stay in the element.
  { name: 'filters', entry: 'src/shell/filter/chunk.ts', styles: 'src/shell/filter/styles.ts' },
  // The insights panel (`src/element/insights-loader.ts`): loaded at once when the page sets `insights`, with its CSS, the detectors that find the findings and the code that asks a model. The button and the controller stay in the element.
  { name: 'insights', entry: 'src/shell/insights/chunk.ts', styles: 'src/shell/insights/styles.ts' },
];

/**
 * Modules the element carries although it does not use them itself, because several chunks do: the
 * chunks take them from the element (`build/shared-api.js`) instead of each bundling a copy. Each costs
 * a page that uses no chunk a little, so a module belongs here only when more than one chunk needs it;
 * `test/element-bundle.test.ts` fails when a module is in two chunks and not listed.
 */
export const CARRIED_FOR_CHUNKS = [
  // adds a chunk's CSS to the element's shadow root: every view chunk and the filter bar
  'src/kit/styles.ts',
  // the peers of a span (lanes, service, sequence)
  'src/core/peers.ts',
  // self time of spans (lanes, service, stats)
  'src/core/self-time.ts',
  // asking a language model, and masking what is sent to one: used by the mapping and insights chunks
  'src/core/model/advisors.ts',
  'src/core/model/json-text.ts',
  'src/core/privacy.ts',
];

/** The style manifest of the element itself. */
export const MAIN_STYLES = 'src/styles.ts';

/**
 * The style options of the element's bundle: the main manifest, which owns every stylesheet that is not
 * in the directory of a chunk's manifest.
 *
 * @param {readonly Chunk[]} [chunks]
 * @returns {{ manifest: string, exclude: string[] }}
 */
export function mainStyleOptions(chunks = CHUNKS) {
  return { manifest: MAIN_STYLES, exclude: chunks.flatMap((chunk) => (chunk.styles === undefined ? [] : [dirname(chunk.styles)])) };
}

/**
 * The style options of a chunk's bundle, or `undefined` for a chunk that has no CSS.
 *
 * @param {Chunk} chunk
 * @param {readonly Chunk[]} [chunks] - All the chunks: the directory of another manifest below this one's belongs to that one.
 * @returns {{ manifest: string, exclude: string[] } | undefined}
 */
export function styleOptionsFor(chunk, chunks = CHUNKS) {
  const { styles } = chunk;
  if (styles === undefined) return undefined;
  return { manifest: styles, exclude: chunks.flatMap((other) => (other === chunk || other.styles === undefined ? [] : [dirname(other.styles)])) };
}

/**
 * The vanilla-extract plugins of a chunk's bundle. A chunk without CSS of its own needs none; one with
 * a manifest imports its `*.css.ts` files for their class names and its `virtual:component-css`.
 *
 * @param {Chunk} chunk
 * @param {readonly Chunk[]} [chunks]
 * @returns {import('esbuild').Plugin[]}
 */
export function chunkStylePlugins(chunk, chunks = CHUNKS) {
  const options = styleOptionsFor(chunk, chunks);
  return options === undefined ? [] : makeVanillaExtractPlugins(options);
}

/**
 * The file name of a chunk.
 *
 * @param {Chunk} chunk
 * @param {boolean} minify
 */
export const chunkFile = (chunk, minify) => `log2trace-${chunk.name}${minify ? '.min' : ''}.js`;

/**
 * An esbuild plugin for the element's bundle: a dynamic import of a chunk's entry becomes an import of
 * the chunk's file by a relative path, so the element stays one file and loading it from a CDN as a
 * module works too. Any other import of the entry (a static one, or the chunk's own entry point) is left
 * alone.
 *
 * @param {boolean} minify - Which flavour of the chunk files to point at.
 * @param {readonly Chunk[]} [chunks]
 * @returns {import('esbuild').Plugin}
 */
export function chunkImports(minify, chunks = CHUNKS) {
  return {
    name: 'chunk-imports',
    setup(build) {
      const root = build.initialOptions.absWorkingDir ?? process.cwd();
      const entries = chunks.map((chunk) => ({ chunk, path: resolve(root, chunk.entry) }));
      build.onResolve({ filter: /\.ts$/ }, (args) => {
        if (args.kind !== 'dynamic-import') return undefined;
        const path = resolve(args.resolveDir, args.path);
        const found = entries.find((entry) => entry.path === path);
        return found === undefined ? undefined : { path: `./${chunkFile(found.chunk, minify)}`, external: true };
      });
    },
  };
}

/**
 * Build options for the chunks' own bundles, one per chunk (with the plugins its styles need); the caller
 * adds the options it shares with every bundle, and any plugins of its own after these.
 *
 * @param {boolean} minify
 * @param {readonly Chunk[]} [chunks]
 * @param {(chunk: Chunk) => import('esbuild').Plugin} [sharedCode] - A plugin per chunk that takes the code shared with the element from the element (`useSharedApi` in `build/shared-api.js`); it goes first, so it sees the imports before anything else. Without it a chunk bundles its own copies.
 * @returns {Array<{ entryPoints: string[]; minify: boolean; outfile: string; plugins: import('esbuild').Plugin[] }>}
 */
export function chunkBuilds(minify, chunks = CHUNKS, sharedCode = undefined) {
  return chunks.map((chunk) => ({
    entryPoints: [chunk.entry],
    minify,
    outfile: `dist/${chunkFile(chunk, minify)}`,
    plugins: [...(sharedCode === undefined ? [] : [sharedCode(chunk)]), ...chunkStylePlugins(chunk, chunks)],
  }));
}
