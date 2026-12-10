import * as esbuild from 'esbuild';
import { watch } from 'node:fs';
import { chunkBuilds, chunkImports, mainStyleOptions } from './build/chunks.js';
import { computeSharedApi, exposeSharedApi, useSharedApi } from './build/shared-api.js';
import { makeVanillaExtractPlugins } from './build/vanilla-extract.js';

const isWatchMode = process.argv.includes('--watch');

const watchPlugin = {
  name: 'watch-plugin',
  setup(build) {
    build.onEnd(result => {
      if (result.errors.length > 0) {
        console.error(`✗ ${build.initialOptions.outfile} failed with errors`);
      } else {
        logBuildResults([result]);
      }
    });
  },
};

const sharedOptions = {
  bundle: true,
  sourcemap: true,
  metafile: true,
  format: 'esm',
};

const watching = isWatchMode ? [watchPlugin] : [];

// Code that only some pages use is a file of its own next to the element (a chunk, see `build/chunks.js`),
// imported on demand, so a page that never needs it does not download it: today the mapping inference for
// `auto-mapping` (`log2trace-mapping.js`, loaded by `src/element/mapping-loader.ts`). The element itself
// stays one file: `log2trace.min.js` copied alone still works, and only the features that use a chunk
// need its file next to it. The plugin turns the element's dynamic import of a chunk's entry into an
// import of that file by a relative path, so loading the element from a CDN as a module works too.
// A chunk does not bundle the modules it shares with the element: it reads them at run time from a
// registry that the element fills when it is evaluated (`build/shared-api.js` works out which names, and
// the element and the chunks are built with that API, `shared.api` below).
const shared = { api: undefined };
const elementOptions = (minify) => ({
  ...sharedOptions,
  entryPoints: ['src/log2trace.ts'],
  minify,
  outfile: minify ? 'dist/log2trace.min.js' : 'dist/log2trace.js',
  plugins: [chunkImports(minify), exposeSharedApi(shared), ...makeVanillaExtractPlugins(mainStyleOptions()), ...watching],
});
// A chunk that holds a view carries the CSS of that view: its plugins (from `build/chunks.js`) build the
// style manifest in the chunk's own directory, and the element's own stylesheet leaves those files out.
const chunkOptions = (minify) => chunkBuilds(minify, undefined, (chunk) => useSharedApi(shared, chunk)).map(({ plugins, ...chunk }) => ({
  ...sharedOptions,
  ...chunk,
  plugins: [...plugins, ...watching],
}));

// The bundles, each in a dev and a minified flavour: the element (`log2trace`, registers
// <trace-visualizer> and brings the styles that every view shares), its chunks (`log2trace-<name>`, from `build/chunks.js`; the
// element loads them on demand), the headless core (`core`, no DOM and no styles, so it gets no
// vanilla-extract plugins and loads in Node), the headless mapping inference (`mapping`) and the
// headless insight detectors (`insights`).
const buildOptions = [
  elementOptions(true),
  elementOptions(false),
  ...chunkOptions(true),
  ...chunkOptions(false),
  {
    ...sharedOptions,
    entryPoints: ['src/core/index.ts'],
    platform: 'neutral',
    minify: true,
    outfile: 'dist/core.min.js',
    plugins: [...watching],
  },
  {
    ...sharedOptions,
    entryPoints: ['src/core/index.ts'],
    platform: 'neutral',
    minify: false,
    outfile: 'dist/core.js',
    plugins: [...watching],
  },
  // The mapping inference: the larger half of the headless code, so its own entry; core does not carry it.
  {
    ...sharedOptions,
    entryPoints: ['src/core/mapping/index.ts'],
    platform: 'neutral',
    minify: true,
    outfile: 'dist/mapping.min.js',
    plugins: [...watching],
  },
  {
    ...sharedOptions,
    entryPoints: ['src/core/mapping/index.ts'],
    platform: 'neutral',
    minify: false,
    outfile: 'dist/mapping.js',
    plugins: [...watching],
  },
  // The insight detectors (errors, critical path, retries, data quality): their own entry; core does not carry them.
  {
    ...sharedOptions,
    entryPoints: ['src/core/insights/index.ts'],
    platform: 'neutral',
    minify: true,
    outfile: 'dist/insights.min.js',
    plugins: [...watching],
  },
  {
    ...sharedOptions,
    entryPoints: ['src/core/insights/index.ts'],
    platform: 'neutral',
    minify: false,
    outfile: 'dist/insights.js',
    plugins: [...watching],
  },
];

function logBuildResults(results) {
  console.log('✓ Build complete');
  for (const result of results) {
    if (!result.metafile) continue;
    Object.entries(result.metafile.outputs)
      .filter(([file]) => !file.endsWith('.css') && !file.endsWith('.css.map'))
      .forEach(([file, info]) => {
        const sizeKB = (info.bytes / 1024).toFixed(1);
        console.log(`  ${file.padEnd(30)} ${sizeKB}kb`);
      });
  }
}

const contexts = await Promise.all(buildOptions.map(options => esbuild.context(options)));
const disposeAll = () => Promise.all(contexts.map(context => context.dispose()));

if (isWatchMode) {
  console.log('👀 Watching for changes...');

  // A change in one file can change the API (a chunk imports one more name of a shared module), and
  // then the element and every chunk must be built again, so esbuild's own watching, which rebuilds only
  // the bundles that contain the changed file, is not enough. Instead one watcher on `src/` runs a round
  // per burst of changes: work out the API again, then rebuild every bundle (esbuild's incremental
  // contexts keep that cheap). A change that arrives during a round starts another one afterwards.
  let running = false;
  let again = false;
  let timer;
  const round = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        try {
          shared.api = await computeSharedApi();
        } catch (error) {
          // the rebuild below reports the source error itself; it runs with the last good API, or, if
          // there has been none yet, with no sharing at all (each chunk bundles its own copies), and
          // the next change tries again
          console.error('✗ Shared API failed:', error.message);
        }
        await Promise.allSettled(contexts.map(context => context.rebuild()));
      } while (again);
    } finally {
      running = false;
    }
  };
  const watcher = watch('src', { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(round, 50);
  });
  await round();

  const shutdown = async () => {
    console.log('\n✓ Stopping watch mode...');
    watcher.close();
    await disposeAll();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  try {
    // the API comes first: the element and the chunks are built with it
    shared.api = await computeSharedApi();
    const results = await Promise.all(contexts.map(context => context.rebuild()));
    logBuildResults(results);
    await disposeAll();
  } catch (error) {
    console.error('✗ Build failed:', error.message);
    await disposeAll();
    process.exit(1);
  }
}
