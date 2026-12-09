import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import * as esbuild from 'esbuild';
import { CARRIED_FOR_CHUNKS, CHUNKS, chunkFile, chunkImports } from './chunks.js';

/**
 * The code a chunk takes from the element at run time instead of carrying a copy of it.
 *
 * Problem: a chunk (see `build/chunks.js`) is a bundle of its own, so every module it shares with the
 * element (the scheduler, gestures, the DOM helpers, the transform) would be in the element and again in
 * each chunk, and the page would download it more than once and run two copies of it.
 *
 * Solution, four steps (the element still imports nothing statically, and works alone):
 *  1. The shared set: the modules of `src/` (not stylesheets, not `src/element/`) that the element's own
 *     bundle contains, and the few it carries for the chunks (`CARRIED_FOR_CHUNKS` in `build/chunks.js`).
 *     A chunk may take any of them from the element.
 *  2. The names pass: each chunk is built once with every import of a shared module left external, and
 *     the names it imports are read from the output. All chunks together give {@link SharedApi}: the
 *     modules and names the element must expose.
 *  3. The element gets a generated module that imports exactly those names and stores them in
 *     `globalThis[Symbol.for('log2trace-ui/shared@<hash>')]`, a list with one object per module
 *     ({@link exposeSharedApi}). It is appended to the entry, so it runs when the element is evaluated,
 *     before any chunk can be loaded.
 *  4. The chunks are built again; an import of a shared module becomes a small virtual module that reads
 *     the names from that list ({@link useSharedApi}). A chunk that runs without the list (alone, or
 *     from another build, whose hash differs) throws an error that says so, instead of mixing code.
 *
 * The hash is of the package version, the API and the sources of the shared modules, so the list a
 * chunk finds is the list of the build it came from. When the element is on the page twice (the dev
 * and the minified file, say), the first one to run fills the list, as the first one defines
 * `<trace-visualizer>`, so the chunks run on the modules of the element in use.
 *
 * @typedef {object} SharedApi
 * @property {string} key - The name of the registry: `log2trace-ui/shared@<hash>`, for `Symbol.for`.
 * @property {Array<{ module: string, names: string[] }>} modules - What the element exposes: modules (relative to the repository root, with `/`) and the names taken from each, sorted. A module's index here is its place in the registry.
 * @property {string[]} shared - Every module of the shared set, used by a chunk or not.
 * @property {Record<string, Record<string, string[]>>} used - Per chunk name, the names it takes from each module.
 */

const ENTRY = 'src/log2trace.ts';
const KEY_PREFIX = 'log2trace-ui/shared@';
const REGISTRY_MODULE = 'virtual:shared-api';
const MODULE_NAMESPACE = 'shared-api';
const CHECK_MODULE = 'shared-api-registry';
const CHECK_NAMESPACE = 'shared-api-check';
/** The path that stands for a shared module in the names pass: `shared:src/kit/dom.ts`. */
const EXTERNAL_PREFIX = 'shared:';

/** Options of the throwaway builds that only read module graphs and imports. */
const probeOptions = (/** @type {string} */ root) => ({
  absWorkingDir: root,
  bundle: true,
  format: /** @type {const} */ ('esm'),
  write: /** @type {const} */ (false),
  metafile: /** @type {const} */ (true),
  logLevel: /** @type {const} */ ('silent'),
  outfile: 'out/probe.js',
});

/** The path of a file as modules are named here: relative to the root, with `/`. */
const repoPath = (/** @type {string} */ root, /** @type {string} */ file) => relative(root, file).split(sep).join('/');

/**
 * Stylesheets and their CSS are not shared (vanilla-extract names classes the same in every bundle, and
 * each bundle holds the CSS it needs), and the probe builds do not need them compiled, so they stay
 * external there.
 *
 * @returns {esbuild.Plugin}
 */
function externalStyles() {
  return {
    name: 'shared-api-external-styles',
    setup(build) {
      build.onResolve({ filter: /(?:^virtual:component-css$)|(?:\.css\.ts$)/ }, (args) => ({ path: args.path, external: true }));
    },
  };
}

/**
 * Calls `handle` for each import of a module of the shared set made from a module of the repository.
 * The entry point of a bundle is never one of them.
 *
 * @param {string} name
 * @param {string} root
 * @param {ReadonlySet<string>} shared
 * @param {(module: string, args: esbuild.OnResolveArgs) => esbuild.OnResolveResult} handle
 * @returns {esbuild.Plugin}
 */
function resolveShared(name, root, shared, handle) {
  return {
    name,
    setup(build) {
      build.onResolve({ filter: /\.ts$/ }, (args) => {
        if (args.kind === 'entry-point' || args.resolveDir === '') return undefined;
        const module = repoPath(root, resolve(args.resolveDir, args.path));
        if (!shared.has(module)) return undefined;
        if (args.kind !== 'import-statement') {
          return { errors: [{ text: `${args.importer} imports ${module} with ${args.kind}; a module the element shares with a chunk can only be imported with an import statement` }] };
        }
        return handle(module, args);
      });
    },
  };
}

/**
 * Step 1: the modules of `src/` that the element's bundle contains: `shared`, the ones a chunk may take
 * from it, and `own`, those of `src/element/`, which no chunk may bundle a copy of (they hold the
 * element's state, and a second copy would not share it).
 *
 * The modules in `carried` are shared too, although the element does not use them: the registry then
 * brings into the element what the chunks take from them.
 *
 * @param {string} root
 * @param {readonly import('./chunks.js').Chunk[]} chunks
 * @param {readonly string[]} carried
 * @returns {Promise<{ shared: string[], own: string[] }>}
 */
async function sharedModules(root, chunks, carried) {
  for (const module of carried) {
    if (!module.startsWith('src/') || module.startsWith('src/element/') || !module.endsWith('.ts') || module.endsWith('.css.ts') || !existsSync(resolve(root, module))) {
      throw new Error(`${module} cannot be carried for the chunks: it must be an existing module of src/, not a stylesheet and not in src/element/`);
    }
  }
  const result = await esbuild.build({ ...probeOptions(root), entryPoints: [ENTRY], plugins: [chunkImports(false, chunks), externalStyles()] });
  const [output] = Object.values(result.metafile.outputs);
  // A module that the build parsed but tree-shook away completely is not in the element, and sharing it would put it there
  const code = Object.entries(output.inputs)
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([file]) => file.replaceAll('\\', '/'))
    .filter((file) => file !== ENTRY && file.startsWith('src/') && file.endsWith('.ts') && !file.endsWith('.css.ts') && !file.endsWith('.d.ts'))
    .sort();
  const shared = new Set([...code.filter((file) => !file.startsWith('src/element/')), ...carried]);
  return { shared: [...shared].sort(), own: code.filter((file) => file.startsWith('src/element/')) };
}

/**
 * Every name a module exports, for the chunks that import it as a namespace.
 *
 * @param {string} root
 * @param {string} module
 * @returns {Promise<string[]>}
 */
async function exportsOf(root, module) {
  const result = await esbuild.build({ ...probeOptions(root), entryPoints: [module], plugins: [externalStyles()] });
  // `export * from` an external file would hide names from the metafile
  if (result.outputFiles.some((file) => /\bexport\s*\*\s*from\b/.test(file.text))) throw new Error(`${module} re-exports another module with \`export *\` that the build cannot list; name the exports instead`);
  const output = Object.values(result.metafile.outputs).find((candidate) => candidate.entryPoint !== undefined);
  if (output === undefined) throw new Error(`no output when listing the exports of ${module}`);
  return output.exports;
}

/** One import or re-export of a shared module in the text of a built chunk. */
const SHARED_STATEMENT = new RegExp(`\\b(import|export)\\b([^;"]*?)(?:\\bfrom\\b)?\\s*"${EXTERNAL_PREFIX}([^"]+)"`, 'g');

/**
 * The names of each shared module that a chunk's output imports (step 2, one chunk). The forms that
 * esbuild prints are all handled; anything else fails the build rather than guessing.
 *
 * @param {string} root
 * @param {import('./chunks.js').Chunk} chunk
 * @param {ReadonlySet<string>} shared
 * @param {ReadonlySet<string>} own - The element's own modules (`src/element/`): a chunk that bundles one fails the build.
 * @returns {Promise<Record<string, string[]>>}
 */
async function usedNames(root, chunk, shared, own) {
  const result = await esbuild.build({
    ...probeOptions(root),
    entryPoints: [chunk.entry],
    plugins: [externalStyles(), resolveShared('shared-api-names', root, shared, (module) => ({ path: `${EXTERNAL_PREFIX}${module}`, external: true }))],
  });
  const [output] = Object.values(result.metafile.outputs);
  const copies = Object.entries(output.inputs)
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([file]) => file.replaceAll('\\', '/'))
    .filter((file) => own.has(file) && file !== chunk.entry);
  if (copies.length > 0) throw new Error(`The ${chunk.name} chunk bundles a copy of the element's own ${copies.join(', ')}; move what it needs out of src/element/`);
  const text = result.outputFiles[0].text;
  /** @type {Map<string, Set<string>>} */
  const found = new Map();
  let statements = 0;
  for (const [, kind, clause, module] of text.matchAll(SHARED_STATEMENT)) {
    statements++;
    const names = found.get(module) ?? new Set();
    found.set(module, names);
    for (const name of await namesOfClause(root, module, kind === 'export', clause.trim())) names.add(name);
  }
  if (statements !== (text.match(new RegExp(`"${EXTERNAL_PREFIX}`, 'g')) ?? []).length) {
    throw new Error(`The ${chunk.name} chunk imports a shared module in a form the shared API does not handle`);
  }
  return Object.fromEntries([...found].map(([module, names]) => [module, [...names].sort()]));
}

/**
 * The names an `import`/`export` clause takes from a module: `{ a, b as c }`, `* as ns`, `def`,
 * `def, { a }`, or nothing for a side-effect import.
 *
 * @param {string} root
 * @param {string} module
 * @param {boolean} isExport
 * @param {string} clause
 * @returns {Promise<string[]>}
 */
async function namesOfClause(root, module, isExport, clause) {
  if (clause === '') return [];
  const namespace = /^\*\s*as\s+[\w$]+$/;
  if (namespace.test(clause)) return exportsOf(root, module);
  if (isExport && !clause.startsWith('{')) throw new Error(`Unhandled re-export of ${module}: export ${clause}`);
  /** @type {string[]} */
  const names = [];
  let rest = clause;
  const lead = isExport ? null : /^([\w$]+)\s*(?:,\s*(.*))?$/s.exec(clause);
  if (lead !== null) {
    names.push('default');
    rest = lead[2] ?? '';
  }
  if (rest === '') return names;
  if (namespace.test(rest)) return exportsOf(root, module);
  const list = /^\{([^}]*)\}$/s.exec(rest);
  if (list === null) throw new Error(`Unhandled import of ${module}: import ${clause}`);
  for (const entry of list[1].split(',').map((part) => part.trim()).filter((part) => part !== '')) {
    const imported = /^([\w$]+)(?:\s+as\s+[\w$]+)?$/.exec(entry);
    if (imported === null) throw new Error(`Unhandled import name of ${module}: ${entry}`);
    names.push(imported[1]);
  }
  return names;
}

/**
 * Works out the shared API (steps 1 and 2). The module set does not depend on minification, so one result
 * serves both flavours of the bundles.
 *
 * @param {{ root?: string, chunks?: readonly import('./chunks.js').Chunk[], carried?: readonly string[] }} [options] - `carried`: modules the element carries for the chunks although it does not use them (`CARRIED_FOR_CHUNKS`).
 * @returns {Promise<SharedApi>}
 */
export async function computeSharedApi({ root = process.cwd(), chunks = CHUNKS, carried = CARRIED_FOR_CHUNKS } = {}) {
  const { shared, own } = await sharedModules(root, chunks, carried);
  const sharedSet = new Set(shared);
  const ownSet = new Set(own);
  const perChunk = await Promise.all(chunks.map((chunk) => usedNames(root, chunk, sharedSet, ownSet)));
  /** @type {Map<string, Set<string>>} */
  const union = new Map();
  /** @type {SharedApi['used']} */
  const used = {};
  chunks.forEach((chunk, index) => {
    used[chunk.name] = Object.fromEntries(Object.entries(perChunk[index]).filter(([, names]) => names.length > 0));
    for (const [module, names] of Object.entries(used[chunk.name])) {
      const all = union.get(module) ?? new Set();
      union.set(module, all);
      names.forEach((name) => all.add(name));
    }
  });
  const modules = [...union].map(([module, names]) => ({ module, names: [...names].sort() })).sort((a, b) => (a.module < b.module ? -1 : 1));
  const sources = modules.map(({ module }) => readFileSync(resolve(root, module), 'utf8'));
  // the registry holds the values the element had when it ran: a chunk would not see a later assignment to a `let`
  modules.forEach(({ module }, index) => {
    if (/^\s*export\s+(?:let|var)\b/m.test(sources[index])) throw new Error(`${module} exports a variable (let or var), which a chunk could not follow through the registry; export a function or a const`);
  });
  const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  // the sources too: a chunk from an earlier build of the same version, with the same names, must not run on changed code
  const hash = createHash('sha256').update(JSON.stringify([version, modules, sources])).digest('hex').slice(0, 8);
  return { key: `${KEY_PREFIX}${hash}`, modules, shared, used };
}

/**
 * Step 3: a plugin for the element's bundle. It appends `import 'virtual:shared-api'` to the entry (the
 * source file stays as it is, and so does the published typing) and serves that module: it imports the
 * API's names and puts them in the registry. The module is not tree-shaken, since it is a virtual module.
 *
 * @param {{ api: SharedApi | undefined }} holder - The API to expose; read at every build, so a watch loop can replace it. Without one, the plugin does nothing.
 * @returns {esbuild.Plugin}
 */
export function exposeSharedApi(holder) {
  return {
    name: 'shared-api-expose',
    setup(build) {
      const root = build.initialOptions.absWorkingDir ?? process.cwd();
      const entry = resolve(root, ENTRY);
      build.onLoad({ filter: /log2trace\.ts$/ }, (args) => {
        if (holder.api === undefined || args.path !== entry) return undefined;
        return { contents: `${readFileSync(entry, 'utf8')}\nimport '${REGISTRY_MODULE}';\n`, loader: 'ts', resolveDir: dirname(entry) };
      });
      build.onResolve({ filter: /^virtual:shared-api$/ }, () => ({ path: REGISTRY_MODULE, namespace: MODULE_NAMESPACE }));
      build.onLoad({ filter: /.*/, namespace: MODULE_NAMESPACE }, () => {
        const api = holder.api;
        if (api === undefined) return { contents: '', loader: 'js' };
        const imports = api.modules.map(({ module, names }, index) => `import { ${names.map((name, i) => `${name} as m${index}_${i}`).join(', ')} } from ${JSON.stringify(resolve(root, module))};`);
        const entries = api.modules.map(({ names }, index) => `{ ${names.map((name, i) => `${name}: m${index}_${i}`).join(', ')} }`);
        return { contents: `${imports.join('\n')}\nglobalThis[Symbol.for(${JSON.stringify(api.key)})] ??= [${entries.join(', ')}];\n`, loader: 'js', resolveDir: root };
      });
    },
  };
}

/**
 * Step 4: a plugin for a chunk's bundle. An import of a shared module is served by a virtual module that
 * re-exports the names the chunk takes from the element's registry; every other import is left alone.
 *
 * @param {{ api: SharedApi | undefined }} holder - As for {@link exposeSharedApi}; without an API the chunk keeps its own copies.
 * @param {import('./chunks.js').Chunk} chunk
 * @returns {esbuild.Plugin}
 */
export function useSharedApi(holder, chunk) {
  return {
    name: 'shared-api-use',
    setup(build) {
      const root = build.initialOptions.absWorkingDir ?? process.cwd();
      const file = chunkFile(chunk, build.initialOptions.minify === true);
      build.onResolve({ filter: /\.ts$/ }, (args) => {
        const api = holder.api;
        if (api === undefined || args.kind === 'entry-point' || args.resolveDir === '') return undefined;
        const module = repoPath(root, resolve(args.resolveDir, args.path));
        if (!api.shared.includes(module)) return undefined;
        if (args.kind !== 'import-statement') return { errors: [{ text: `${args.importer} imports ${module} with ${args.kind}; a shared module can only be imported with an import statement` }] };
        return { path: module, namespace: MODULE_NAMESPACE };
      });
      build.onResolve({ filter: new RegExp(`^${CHECK_MODULE}$`) }, () => ({ path: CHECK_MODULE, namespace: CHECK_NAMESPACE }));
      build.onLoad({ filter: /.*/, namespace: CHECK_NAMESPACE }, () => {
        const api = holder.api;
        if (api === undefined) return { errors: [{ text: 'no shared API' }] };
        const message = `${file} must be loaded by the ${build.initialOptions.minify === true ? 'log2trace.min.js' : 'log2trace.js'} of the same build (it uses code that file provides), not on its own or from another version of the package.`;
        return {
          contents: `const registry = globalThis[Symbol.for(${JSON.stringify(api.key)})];\nif (registry === undefined) throw new Error(${JSON.stringify(message)});\nexport default registry;\n`,
          loader: 'js',
        };
      });
      build.onLoad({ filter: /.*/, namespace: MODULE_NAMESPACE }, (args) => {
        const api = holder.api;
        if (api === undefined) return { errors: [{ text: 'no shared API' }] };
        const names = api.used[chunk.name]?.[args.path] ?? [];
        if (names.length === 0) return { contents: 'export {};\n', loader: 'js' };
        const index = api.modules.findIndex((entry) => entry.module === args.path);
        const missing = names.filter((name) => !api.modules[index]?.names.includes(name));
        if (index < 0 || missing.length > 0) return { errors: [{ text: `${args.path} (${missing.join(', ')}) is not in the shared API; compute it again` }] };
        const lines = names.map((name, i) => `const v${i} = m[${JSON.stringify(name)}];\nexport { v${i} as ${name} };`);
        return { contents: `import registry from '${CHECK_MODULE}';\nconst m = registry[${index}];\n${lines.join('\n')}\n`, loader: 'js' };
      });
    },
  };
}
