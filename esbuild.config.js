import * as esbuild from 'esbuild';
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

// Every bundle that carries the element's styles builds them from this manifest.
const styleOptions = { manifest: 'src/styles.ts' };

const sharedOptions = {
  bundle: true,
  sourcemap: true,
  metafile: true,
  format: 'esm',
};

const watching = isWatchMode ? [watchPlugin] : [];

// The mapping inference for `auto-mapping` is a file of its own (`log2trace-mapping.js`) that the element
// imports on demand (`src/element/mapping-loader.ts`), so a page that never uses `auto-mapping` does not
// download it. The element itself stays one file: `log2trace.min.js` copied alone still works, and only
// `auto-mapping` needs the mapping file next to it. The plugin turns the element's dynamic import of
// `mapping-chunk.ts` into an import of that file by a relative path, so loading the element from a CDN
// as a module works too. The mapping file has its own copy of what it shares with the element (the
// transform); that is what keeps the element one file.
const mappingFile = (minify) => (minify ? 'log2trace-mapping.min.js' : 'log2trace-mapping.js');
const mappingImport = (minify) => ({
  name: 'mapping-chunk-import',
  setup(build) {
    build.onResolve({ filter: /mapping-chunk\.ts$/ }, (args) => (args.kind === 'dynamic-import' ? { path: `./${mappingFile(minify)}`, external: true } : undefined));
  },
});
const elementOptions = (minify) => ({
  ...sharedOptions,
  entryPoints: ['src/log2trace.ts'],
  minify,
  outfile: minify ? 'dist/log2trace.min.js' : 'dist/log2trace.js',
  plugins: [mappingImport(minify), ...makeVanillaExtractPlugins(styleOptions), ...watching],
});
const mappingChunkOptions = (minify) => ({
  ...sharedOptions,
  entryPoints: ['src/element/mapping-chunk.ts'],
  minify,
  outfile: `dist/${mappingFile(minify)}`,
  plugins: [...watching],
});

// Four bundles, each in a dev and a minified flavour: the element (`log2trace`, registers
// <trace-visualizer> and brings its styles), the element's mapping file (`log2trace-mapping`, which the
// element loads for `auto-mapping`), the headless core (`core`, no DOM and no styles, so it gets no
// vanilla-extract plugins and loads in Node) and the headless mapping inference (`mapping`).
const buildOptions = [
  elementOptions(true),
  elementOptions(false),
  mappingChunkOptions(true),
  mappingChunkOptions(false),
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
