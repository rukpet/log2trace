import * as esbuild from 'esbuild';
import { chunkBuilds, chunkImports, mainStyleOptions } from './build/chunks.js';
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
// import of that file by a relative path, so loading the element from a CDN as a module works too. A
// chunk has its own copy of what it shares with the element; that is what keeps the element one file.
const elementOptions = (minify) => ({
  ...sharedOptions,
  entryPoints: ['src/log2trace.ts'],
  minify,
  outfile: minify ? 'dist/log2trace.min.js' : 'dist/log2trace.js',
  plugins: [chunkImports(minify), ...makeVanillaExtractPlugins(mainStyleOptions()), ...watching],
});
// A chunk that holds a view carries the CSS of that view: its plugins (from `build/chunks.js`) build the
// style manifest in the chunk's own directory, and the element's own stylesheet leaves those files out.
const chunkOptions = (minify) => chunkBuilds(minify).map(({ plugins, ...chunk }) => ({
  ...sharedOptions,
  ...chunk,
  plugins: [...plugins, ...watching],
}));

// The bundles, each in a dev and a minified flavour: the element (`log2trace`, registers
// <trace-visualizer> and brings the styles that every view shares), its chunks (`log2trace-<name>`, from `build/chunks.js`; the
// element loads them on demand), the headless core (`core`, no DOM and no styles, so it gets no
// vanilla-extract plugins and loads in Node) and the headless mapping inference (`mapping`).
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

  await Promise.all(contexts.map(context => context.watch()));

  const shutdown = async () => {
    console.log('\n✓ Stopping watch mode...');
    await disposeAll();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  try {
    const results = await Promise.all(contexts.map(context => context.rebuild()));
    logBuildResults(results);
    await disposeAll();
  } catch (error) {
    console.error('✗ Build failed:', error.message);
    await disposeAll();
    process.exit(1);
  }
}
