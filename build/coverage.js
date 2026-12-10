/**
 * Repository test coverage runner (Unit + Playwright E2E + Combined).
 *
 * Collects raw V8 coverage from Node's test runner (`NODE_V8_COVERAGE`) and
 * Playwright Chromium (`page.coverage`), maps ranges back to TypeScript
 * executable lines, AST functions, and V8 branches, and prints summary tables.
 *
 * Usage:
 *   node build/coverage.js [--unit-only] [--e2e-only] [--no-build] [--json <path>]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { CHUNKS, chunkFile } from './chunks.js';

/**
 * @typedef {{ generatedLine: number, generatedColumn: number, source: string | null, originalLine: number | null, originalColumn: number | null }} MappingEntry
 * @typedef {{ source: string | null, line: number | null, column: number | null }} OriginalPosition
 * @typedef {{ eachMapping: (cb: (m: MappingEntry) => void) => void, originalPositionFor: (pos: { line: number, column: number }) => OriginalPosition }} SourceMapIndex
 * @typedef {{ name: string, startLine: number, startCol: number, endLine: number }} AstFunction
 * @typedef {{ startLine: number, endLine: number }} LineSpan
 * @typedef {{ execLines: Set<number>, functions: AstFunction[], enumSpans: LineSpan[] }} FileMeta
 * @typedef {{ line: number, col: number, count: number }} BranchPoint
 * @typedef {{ loadedFiles: Set<string>, coveredLines: Map<string, Set<number>>, coveredFns: Map<string, Set<number>>, branches: Map<string, Map<string, BranchPoint>> }} CoverageBucket
 * @typedef {{ lines: number, fns: number, brHit: number, brTotal: number, loaded: boolean }} BucketSummary
 * @typedef {{ rel: string, totalLines: number, totalFns: number, unit: BucketSummary, e2e: BucketSummary, comb: BucketSummary }} FileCoverageStats
 * @typedef {{ startOffset: number, endOffset: number, count: number }} V8Range
 * @typedef {{ functionName: string, isBlockCoverage?: boolean, ranges?: V8Range[] }} V8Function
 */

const REPO_ROOT = process.cwd();
const SRC_DIR = path.join(REPO_ROOT, 'src');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const PRELOAD_PATH = path.resolve(REPO_ROOT, 'build', 'playwright-coverage-preload.js');

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < VLQ_CHARS.length; i++) VLQ_LOOKUP[VLQ_CHARS.charCodeAt(i)] = i;

/**
 * @param {string} p
 * @returns {string}
 */
function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function walkTs(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

/**
 * Decode a Source Map v3 JSON payload into an indexed lookup.
 * @param {{ sources?: string[], mappings?: string }} rawMap
 * @returns {SourceMapIndex}
 */
function createSourceMapIndex(rawMap) {
  const sources = rawMap.sources ?? [];
  const mappingsStr = rawMap.mappings ?? '';
  /** @type {MappingEntry[][]} */
  const byGenLine = [];
  /** @type {MappingEntry[]} */
  const allMappings = [];

  let genLine = 1;
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let i = 0;
  const len = mappingsStr.length;

  /** @returns {number} */
  function readVLQ() {
    let result = 0;
    let shift = 0;
    while (i < len) {
      const code = mappingsStr.charCodeAt(i++);
      const digit = code < 128 ? VLQ_LOOKUP[code] : -1;
      if (digit < 0) throw new Error('Invalid VLQ character in source map');
      result += (digit & 31) << shift;
      shift += 5;
      if ((digit & 32) === 0) {
        const neg = (result & 1) === 1;
        const val = result >> 1;
        return neg ? -val : val;
      }
    }
    return 0;
  }

  let genCol = 0;
  /** @type {MappingEntry[]} */
  let lineList = [];
  byGenLine[1] = lineList;

  while (i < len) {
    const ch = mappingsStr.charCodeAt(i);
    if (ch === 59) {
      i++;
      genLine++;
      genCol = 0;
      lineList = [];
      byGenLine[genLine] = lineList;
      continue;
    }
    if (ch === 44) {
      i++;
      continue;
    }

    genCol += readVLQ();
    /** @type {string | null} */
    let src = null;
    /** @type {number | null} */
    let oLine = null;
    /** @type {number | null} */
    let oCol = null;

    if (i < len && mappingsStr.charCodeAt(i) !== 44 && mappingsStr.charCodeAt(i) !== 59) {
      sourceIdx += readVLQ();
      origLine += readVLQ();
      origCol += readVLQ();
      src = sources[sourceIdx] ?? null;
      oLine = origLine + 1;
      oCol = origCol;
      if (i < len && mappingsStr.charCodeAt(i) !== 44 && mappingsStr.charCodeAt(i) !== 59) {
        readVLQ(); // name index
      }
    }

    /** @type {MappingEntry} */
    const entry = {
      generatedLine: genLine,
      generatedColumn: genCol,
      source: src,
      originalLine: oLine,
      originalColumn: oCol,
    };
    lineList.push(entry);
    allMappings.push(entry);
  }

  return {
    eachMapping(cb) {
      for (const m of allMappings) cb(m);
    },
    originalPositionFor({ line, column }) {
      const arr = byGenLine[line];
      if (!arr || arr.length === 0) return { source: null, line: null, column: null };
      let lo = 0;
      let hi = arr.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].generatedColumn <= column) lo = mid + 1;
        else hi = mid - 1;
      }
      if (hi < 0) return { source: null, line: null, column: null };
      const m = arr[hi];
      return { source: m.source, line: m.originalLine, column: m.originalColumn };
    },
  };
}

/**
 * @param {string} text
 * @returns {number[]}
 */
function computeLineStartsFromText(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/**
 * @param {number[]} lineLengths
 * @returns {number[]}
 */
function computeLineStartsFromLengths(lineLengths) {
  /** @type {number[]} */
  const starts = [];
  let offset = 0;
  for (const len of lineLengths) {
    starts.push(offset);
    offset += len + 1;
  }
  return starts;
}

/**
 * @param {number[]} starts
 * @param {number} offset
 * @returns {{ line: number, column: number }}
 */
function offsetToLineCol(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, hi);
  return { line: idx + 1, column: Math.max(0, offset - starts[idx]) };
}

/**
 * Flatten nested V8 function/block ranges into sorted disjoint segments.
 * @param {V8Function[]} functions
 * @returns {(offset: number) => number}
 */
function buildOffsetCoverage(functions) {
  /** @type {Array<{ start: number, end: number, count: number }>} */
  const ranges = [];
  for (const fn of functions) {
    if (!fn.ranges) continue;
    for (const r of fn.ranges) {
      if (r.endOffset > r.startOffset) {
        ranges.push({ start: r.startOffset, end: r.endOffset, count: r.count });
      }
    }
  }
  if (ranges.length === 0) return () => 0;

  ranges.sort((a, b) => (a.start - b.start) || (b.end - a.end));

  /** @type {Array<{ start: number, end: number, count: number }>} */
  const segments = [];
  /** @type {Array<{ start: number, end: number, count: number }>} */
  const stack = [];
  let cursor = 0;

  /** @param {number} limit */
  const flushUpTo = (limit) => {
    while (stack.length > 0 && stack[stack.length - 1].end <= limit) {
      const top = stack.pop();
      if (top && top.end > cursor) {
        segments.push({ start: cursor, end: top.end, count: top.count });
        cursor = top.end;
      }
    }
  };

  for (const r of ranges) {
    flushUpTo(r.start);
    if (stack.length > 0 && r.start > cursor) {
      segments.push({ start: cursor, end: r.start, count: stack[stack.length - 1].count });
    }
    cursor = Math.max(cursor, r.start);
    stack.push(r);
  }
  flushUpTo(Number.MAX_SAFE_INTEGER);

  return (offset) => {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = segments[mid];
      if (offset < seg.start) hi = mid - 1;
      else if (offset >= seg.end) lo = mid + 1;
      else return seg.count;
    }
    return 0;
  };
}

/**
 * Inspect a function-like AST node for its display name.
 * @param {ts.Node} node
 * @returns {string}
 */
function getAstFnName(node) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.name
  ) {
    if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) return node.name.text;
  }
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return '';
}

/**
 * @returns {CoverageBucket}
 */
function createBucket() {
  return {
    loadedFiles: new Set(),
    coveredLines: new Map(),
    coveredFns: new Map(),
    branches: new Map(),
  };
}

/**
 * Check whether unit test failures came solely from perf-budget tests under V8 overhead.
 * @param {string} tapOutput
 * @returns {boolean}
 */
function onlyPerfTestsFailed(tapOutput) {
  const lines = tapOutput.split(/\r?\n/);
  /** @type {string[]} */
  const failLocations = [];
  let inFailBlock = false;

  for (const line of lines) {
    if (/^not ok \d+ - /.test(line)) {
      inFailBlock = true;
      continue;
    }
    if (inFailBlock) {
      const match = line.match(/^\s*location:\s*'(.*)'\s*$/);
      if (match) {
        failLocations.push(match[1]);
        inFailBlock = false;
      } else if (/^(ok |not ok |1\.\.)/.test(line)) {
        failLocations.push('<unknown>');
        inFailBlock = false;
      }
    }
  }
  if (inFailBlock) failLocations.push('<unknown>');

  return failLocations.length > 0 && failLocations.every((loc) => loc.includes('perf.test.ts'));
}

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let unitOnly = false;
  let e2eOnly = false;
  let noBuild = false;
  /** @type {string | null} */
  let jsonPath = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--unit-only') unitOnly = true;
    else if (arg === '--e2e-only') e2eOnly = true;
    else if (arg === '--no-build') noBuild = true;
    else if (arg === '--json' && i + 1 < argv.length) {
      jsonPath = argv[++i];
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  if (unitOnly && e2eOnly) {
    console.error('Cannot combine --unit-only and --e2e-only.');
    process.exit(1);
  }

  return { runUnit: !e2eOnly, runE2E: !unitOnly, noBuild, jsonPath };
}

/**
 * @param {number} n
 * @param {number} d
 * @returns {string}
 */
function pct(n, d) {
  return d === 0 ? '100.00%' : `${((n / d) * 100).toFixed(2)}%`;
}

/**
 * @param {string} rel
 * @returns {string}
 */
function getSubsystem(rel) {
  if (rel === 'src/log2trace.ts') return 'src (entry)';
  const parts = rel.split('/');
  if (parts[1] === 'core' && parts[2] === 'mapping') return 'src/core/mapping';
  if (parts[1] === 'core' && parts[2] === 'insights') return 'src/core/insights';
  if (parts[1] === 'core' && parts[2] === 'otel') return 'src/core/otel';
  if (parts[1] === 'views') return `src/views/${parts[2]}`;
  return `src/${parts[1]}`;
}

/**
 * Main coverage orchestration.
 */
function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'log2trace-cov-'));
  const unitDir = path.join(tmpDir, 'unit');
  const e2eDir = path.join(tmpDir, 'e2e');

  try {
    if (opts.runE2E && !opts.noBuild) {
      console.log('Building bundles for E2E coverage...');
      const buildRes = spawnSync(process.execPath, ['esbuild.config.js'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
      });
      if (buildRes.status !== 0) process.exit(buildRes.status ?? 1);
    }

    if (opts.runUnit) {
      fs.mkdirSync(unitDir, { recursive: true });
      console.log('Running unit tests with V8 coverage...');
      const unitRes = spawnSync(
        process.execPath,
        ['--experimental-transform-types', '--no-warnings', '--test', '--test-reporter=tap', 'test/**/*.test.ts'],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, NODE_V8_COVERAGE: unitDir },
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      const unitOut = unitRes.stdout ?? '';
      const unitErr = unitRes.stderr ?? '';
      if (unitRes.status !== 0) {
        if (onlyPerfTestsFailed(unitOut)) {
          console.warn(
            'Warning: perf-budget test(s) exceeded their ms threshold under V8 coverage overhead (run `npm run test:unit` to verify timing).',
          );
        } else {
          if (unitOut) process.stdout.write(unitOut);
          if (unitErr) process.stderr.write(unitErr);
          process.exit(unitRes.status ?? 1);
        }
      } else {
        const summary = unitOut
          .split(/\r?\n/)
          .filter((l) => /^# (tests|pass|fail|duration_ms)/.test(l))
          .join(' | ');
        if (summary) console.log(`Unit: ${summary}`);
      }
    }

    if (opts.runE2E) {
      fs.mkdirSync(e2eDir, { recursive: true });
      console.log('Running Playwright E2E tests with Chromium JS coverage...');
      const preloadArg = `--import=${pathToFileURL(PRELOAD_PATH).href}`;
      const existingNodeOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
      const pwCli = path.join(REPO_ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
      const e2eRes = spawnSync(process.execPath, [pwCli, 'test'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          NODE_OPTIONS: `${existingNodeOpts}${preloadArg}`,
          L2T_E2E_COV_DIR: e2eDir,
        },
        stdio: 'inherit',
      });
      if (e2eRes.status !== 0) process.exit(e2eRes.status ?? 1);
    }

    // 1. Classify src/**/*.ts and discover runtime executable lines, functions, and enum spans
    const allSrcFiles = walkTs(SRC_DIR);
    /** @type {{ dts: string[], css: string[], typeOnly: string[], barrels: string[], runtime: string[] }} */
    const classification = { dts: [], css: [], typeOnly: [], barrels: [], runtime: [] };
    /** @type {Map<string, FileMeta>} */
    const fileMeta = new Map();

    for (const absPath of allSrcFiles) {
      const rel = toPosix(path.relative(REPO_ROOT, absPath));
      if (rel.endsWith('.d.ts')) {
        classification.dts.push(rel);
        continue;
      }
      if (rel.endsWith('.css.ts') || rel === 'src/styles.ts') {
        classification.css.push(rel);
        continue;
      }

      const code = fs.readFileSync(absPath, 'utf8');
      const transpiled = ts.transpileModule(code, {
        fileName: absPath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ESNext,
          verbatimModuleSyntax: true,
          removeComments: true,
          sourceMap: true,
        },
      });

      const strippedOut = transpiled.outputText.replace(/export \{\};?\s*$/, '').trim();
      if (!strippedOut) {
        classification.typeOnly.push(rel);
        continue;
      }

      classification.runtime.push(rel);

      const outAst = ts.createSourceFile(`${absPath}.js`, transpiled.outputText, ts.ScriptTarget.ESNext, true);
      const outLines = transpiled.outputText.split(/\r?\n/);
      /** @type {Set<number>} */
      const execGenLines = new Set();

      for (const stmt of outAst.statements) {
        if (ts.isImportDeclaration(stmt) || ts.isEmptyStatement(stmt) || ts.isExportDeclaration(stmt)) continue;
        const startLn = outAst.getLineAndCharacterOfPosition(stmt.getStart(outAst)).line + 1;
        const endLn = outAst.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
        for (let ln = startLn; ln <= endLn; ln++) {
          const text = (outLines[ln - 1] ?? '').trim();
          if (!text || /^[{}[\]();,]+$/.test(text)) continue;
          execGenLines.add(ln);
        }
      }

      /** @type {Set<number>} */
      const execLines = new Set();
      if (execGenLines.size === 0) {
        classification.barrels.push(rel);
      } else if (transpiled.sourceMapText) {
        const rawSm = JSON.parse(transpiled.sourceMapText);
        const smc = createSourceMapIndex(rawSm);
        smc.eachMapping((m) => {
          if (m.originalLine != null && execGenLines.has(m.generatedLine)) {
            execLines.add(m.originalLine);
          }
        });
      }

      const srcAst = ts.createSourceFile(absPath, code, ts.ScriptTarget.ESNext, true);
      /** @type {AstFunction[]} */
      const astFns = [];
      /** @type {LineSpan[]} */
      const enumSpans = [];

      /** @param {ts.Node} node */
      function visit(node) {
        if (ts.isEnumDeclaration(node)) {
          const startPos = srcAst.getLineAndCharacterOfPosition(node.getStart(srcAst));
          const endPos = srcAst.getLineAndCharacterOfPosition(node.getEnd());
          enumSpans.push({ startLine: startPos.line + 1, endLine: endPos.line + 1 });
        }
        if (
          (ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isGetAccessorDeclaration(node) ||
            ts.isSetAccessorDeclaration(node) ||
            ts.isConstructorDeclaration(node)) &&
          node.body !== undefined
        ) {
          const startPos = srcAst.getLineAndCharacterOfPosition(node.getStart(srcAst));
          const endPos = srcAst.getLineAndCharacterOfPosition(node.getEnd());
          astFns.push({
            name: getAstFnName(node),
            startLine: startPos.line + 1,
            startCol: startPos.character,
            endLine: endPos.line + 1,
          });
        }
        ts.forEachChild(node, visit);
      }
      visit(srcAst);

      fileMeta.set(rel, { execLines, functions: astFns, enumSpans });
    }

    /**
     * @param {string} relPath
     * @param {number} origLine
     * @param {string} fnName
     * @returns {number}
     */
    function matchAstFunction(relPath, origLine, fnName) {
      const meta = fileMeta.get(relPath);
      if (!meta || meta.functions.length === 0) return -1;
      let bestIdx = -1;
      let bestScore = Infinity;
      for (let i = 0; i < meta.functions.length; i++) {
        const f = meta.functions[i];
        if (origLine >= f.startLine - 1 && origLine <= f.endLine) {
          const lineDist = Math.abs(origLine - f.startLine);
          if (lineDist > 2 && !(origLine > f.startLine && origLine <= f.endLine)) continue;
          const namePenalty = fnName && f.name && fnName !== f.name ? 50 : 0;
          const startPenalty = lineDist * 10;
          const spanSize = (f.endLine - f.startLine) * 0.01;
          const score = namePenalty + startPenalty + spanSize;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
      }
      return bestIdx;
    }

    /**
     * @param {CoverageBucket} bucket
     * @param {string} relPath
     * @param {number} line
     */
    function markLine(bucket, relPath, line) {
      const meta = fileMeta.get(relPath);
      if (!meta || !meta.execLines.has(line)) return;
      let set = bucket.coveredLines.get(relPath);
      if (!set) {
        set = new Set();
        bucket.coveredLines.set(relPath, set);
      }
      set.add(line);
    }

    /**
     * @param {CoverageBucket} bucket
     * @param {string} relPath
     * @param {number} fnIdx
     */
    function markFn(bucket, relPath, fnIdx) {
      if (fnIdx < 0) return;
      let set = bucket.coveredFns.get(relPath);
      if (!set) {
        set = new Set();
        bucket.coveredFns.set(relPath, set);
      }
      set.add(fnIdx);
    }

    /**
     * @param {CoverageBucket} bucket
     * @param {string} relPath
     * @param {number} line
     * @param {number} col
     * @param {number} count
     */
    function markBranch(bucket, relPath, line, col, count) {
      let map = bucket.branches.get(relPath);
      if (!map) {
        map = new Map();
        bucket.branches.set(relPath, map);
      }
      const key = `${line}:${col}`;
      const prev = map.get(key);
      if (!prev || count > prev.count) {
        map.set(key, { line, col, count });
      }
    }

    /**
     * Propagate execution of any line in a TypeScript EnumDeclaration to all of its
     * executable member lines (since an enum compiles to a single unconditional IIFE).
     * @param {CoverageBucket} bucket
     */
    function propagateEnumLines(bucket) {
      for (const rel of bucket.loadedFiles) {
        const meta = fileMeta.get(rel);
        const cov = bucket.coveredLines.get(rel);
        if (!meta || !cov || meta.enumSpans.length === 0) continue;
        for (const span of meta.enumSpans) {
          let hit = false;
          for (let ln = span.startLine; ln <= span.endLine; ln++) {
            if (cov.has(ln)) {
              hit = true;
              break;
            }
          }
          if (!hit) continue;
          for (const ln of meta.execLines) {
            if (ln >= span.startLine && ln <= span.endLine) cov.add(ln);
          }
        }
      }
    }

    const unitBucket = createBucket();
    const e2eBucket = createBucket();

    // 2. Map Unit V8 coverage
    if (opts.runUnit && fs.existsSync(unitDir)) {
      const unitFiles = fs.readdirSync(unitDir).filter((f) => f.endsWith('.json'));
      for (const uf of unitFiles) {
        const data = JSON.parse(fs.readFileSync(path.join(unitDir, uf), 'utf8'));
        const smCache = data['source-map-cache'] ?? {};

        for (const script of data.result ?? []) {
          if (typeof script.url !== 'string' || !script.url.startsWith('file://')) continue;
          const rel = toPosix(path.relative(REPO_ROOT, fileURLToPath(script.url)));
          if (!fileMeta.has(rel)) continue;
          unitBucket.loadedFiles.add(rel);

          const cacheEntry = smCache[script.url];
          if (!cacheEntry || !cacheEntry.data || !cacheEntry.lineLengths) continue;

          const starts = computeLineStartsFromLengths(cacheEntry.lineLengths);
          /** @type {V8Function[]} */
          const fns = script.functions ?? [];
          const countAt = buildOffsetCoverage(fns);
          const smc = createSourceMapIndex(cacheEntry.data);

          smc.eachMapping((m) => {
            if (m.originalLine == null || m.generatedLine < 1 || m.generatedLine > starts.length) return;
            const genOffset = starts[m.generatedLine - 1] + m.generatedColumn;
            if (countAt(genOffset) > 0) markLine(unitBucket, rel, m.originalLine);
          });

          for (const fn of fns) {
            if (!fn.ranges || fn.ranges.length === 0) continue;
            const outer = fn.ranges[0];
            if (!(fn.functionName === '' && outer.startOffset === 0)) {
              const pos = offsetToLineCol(starts, outer.startOffset);
              const orig = smc.originalPositionFor({ line: pos.line, column: pos.column });
              if (orig.line != null) {
                const idx = matchAstFunction(rel, orig.line, fn.functionName);
                if (idx >= 0 && outer.count > 0) markFn(unitBucket, rel, idx);
              }
            }
            if (fn.isBlockCoverage) {
              for (let i = 1; i < fn.ranges.length; i++) {
                const r = fn.ranges[i];
                if (r.startOffset === outer.startOffset && r.endOffset === outer.endOffset) continue;
                const bPos = offsetToLineCol(starts, r.startOffset);
                const bOrig = smc.originalPositionFor({ line: bPos.line, column: bPos.column });
                if (bOrig.line != null) markBranch(unitBucket, rel, bOrig.line, bOrig.column ?? 0, r.count);
              }
            }
          }
        }
      }
      propagateEnumLines(unitBucket);
    }

    // 3. Map Playwright E2E coverage
    if (opts.runE2E && fs.existsSync(e2eDir)) {
      /** @type {Map<string, SourceMapIndex>} */
      const bundleConsumers = new Map();
      const bundleNames = ['log2trace.js', 'log2trace.min.js', ...CHUNKS.flatMap((chunk) => [chunkFile(chunk, false), chunkFile(chunk, true)])];
      for (const name of bundleNames) {
        const mapPath = path.join(DIST_DIR, `${name}.map`);
        if (fs.existsSync(mapPath)) {
          const rawMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
          bundleConsumers.set(`/dist/${name}`, createSourceMapIndex(rawMap));
        }
      }

      /**
       * @param {string | null} src
       * @returns {string | null}
       */
      const resolveBundleSource = (src) => {
        if (!src || src.startsWith('virtual:') || src.includes('node_modules')) return null;
        const rel = toPosix(path.relative(REPO_ROOT, path.resolve(DIST_DIR, src)));
        return fileMeta.has(rel) ? rel : null;
      };

      const e2eFiles = fs.readdirSync(e2eDir).filter((f) => f.endsWith('.json'));
      for (const ef of e2eFiles) {
        const data = JSON.parse(fs.readFileSync(path.join(e2eDir, ef), 'utf8'));
        for (const entry of data.entries ?? []) {
          if (!entry.url || !entry.source) continue;
          const pathname = new URL(entry.url).pathname;
          const smc = bundleConsumers.get(pathname);
          if (!smc) continue;

          const starts = computeLineStartsFromText(entry.source);
          /** @type {V8Function[]} */
          const fns = entry.functions ?? [];
          const countAt = buildOffsetCoverage(fns);

          smc.eachMapping((m) => {
            if (m.originalLine == null || m.generatedLine < 1 || m.generatedLine > starts.length) return;
            const rel = resolveBundleSource(m.source);
            if (!rel) return;
            e2eBucket.loadedFiles.add(rel);
            const genOffset = starts[m.generatedLine - 1] + m.generatedColumn;
            if (countAt(genOffset) > 0) markLine(e2eBucket, rel, m.originalLine);
          });

          for (const fn of fns) {
            if (!fn.ranges || fn.ranges.length === 0) continue;
            const outer = fn.ranges[0];
            if (!(fn.functionName === '' && outer.startOffset === 0)) {
              const pos = offsetToLineCol(starts, outer.startOffset);
              const orig = smc.originalPositionFor({ line: pos.line, column: pos.column });
              const rel = resolveBundleSource(orig.source);
              if (rel && orig.line != null) {
                e2eBucket.loadedFiles.add(rel);
                const idx = matchAstFunction(rel, orig.line, fn.functionName);
                if (idx >= 0 && outer.count > 0) markFn(e2eBucket, rel, idx);
              }
            }
            if (fn.isBlockCoverage) {
              for (let i = 1; i < fn.ranges.length; i++) {
                const r = fn.ranges[i];
                if (r.startOffset === outer.startOffset && r.endOffset === outer.endOffset) continue;
                const bPos = offsetToLineCol(starts, r.startOffset);
                const bOrig = smc.originalPositionFor({ line: bPos.line, column: bPos.column });
                const bRel = resolveBundleSource(bOrig.source);
                if (bRel && bOrig.line != null) {
                  markBranch(e2eBucket, bRel, bOrig.line, bOrig.column ?? 0, r.count);
                }
              }
            }
          }
        }
      }
      propagateEnumLines(e2eBucket);
    }

    // 4. Aggregate & report
    /**
     * @param {Map<string, BranchPoint>} map
     * @returns {number}
     */
    const countHitBranches = (map) => {
      let hit = 0;
      for (const v of map.values()) if (v.count > 0) hit++;
      return hit;
    };

    /**
     * @param {string} rel
     * @returns {FileCoverageStats}
     */
    const fileStats = (rel) => {
      const meta = fileMeta.get(rel);
      const totalLines = meta ? meta.execLines.size : 0;
      const totalFns = meta ? meta.functions.length : 0;

      const uLines = unitBucket.coveredLines.get(rel)?.size ?? 0;
      const eLines = e2eBucket.coveredLines.get(rel)?.size ?? 0;
      const cLineSet = new Set([
        ...(unitBucket.coveredLines.get(rel) ?? []),
        ...(e2eBucket.coveredLines.get(rel) ?? []),
      ]);

      const uFns = unitBucket.coveredFns.get(rel)?.size ?? 0;
      const eFns = e2eBucket.coveredFns.get(rel)?.size ?? 0;
      const cFnSet = new Set([
        ...(unitBucket.coveredFns.get(rel) ?? []),
        ...(e2eBucket.coveredFns.get(rel) ?? []),
      ]);

      const uBr = unitBucket.branches.get(rel) ?? new Map();
      const eBr = e2eBucket.branches.get(rel) ?? new Map();

      /** @type {Map<string, BranchPoint>} */
      const cBr = new Map();
      for (const [k, v] of uBr) cBr.set(k, { ...v });
      for (const [k, ev] of eBr) {
        let matchedKey = null;
        for (const [uk, uv] of cBr) {
          if (uv.line === ev.line && Math.abs(uv.col - ev.col) <= 3) {
            matchedKey = uk;
            break;
          }
        }
        if (matchedKey !== null) {
          const cur = cBr.get(matchedKey);
          if (cur) cur.count = Math.max(cur.count, ev.count);
        } else {
          cBr.set(k, { ...ev });
        }
      }

      return {
        rel,
        totalLines,
        totalFns,
        unit: {
          lines: uLines,
          fns: uFns,
          brHit: countHitBranches(uBr),
          brTotal: uBr.size,
          loaded: unitBucket.loadedFiles.has(rel),
        },
        e2e: {
          lines: eLines,
          fns: eFns,
          brHit: countHitBranches(eBr),
          brTotal: eBr.size,
          loaded: e2eBucket.loadedFiles.has(rel),
        },
        comb: {
          lines: cLineSet.size,
          fns: cFnSet.size,
          brHit: countHitBranches(cBr),
          brTotal: cBr.size,
          loaded: unitBucket.loadedFiles.has(rel) || e2eBucket.loadedFiles.has(rel),
        },
      };
    };

    const allStats = classification.runtime.map(fileStats).filter((s) => s.totalLines > 0 || s.totalFns > 0);
    /**
     * @param {FileCoverageStats[]} list
     * @param {(s: FileCoverageStats) => number} pick
     * @returns {number}
     */
    const sum = (list, pick) => list.reduce((acc, item) => acc + pick(item), 0);

    const totalLines = sum(allStats, (s) => s.totalLines);
    const totalFns = sum(allStats, (s) => s.totalFns);
    const totalFiles = allStats.length;

    console.log('');
    console.log(
      `=== OVERALL COVERAGE (${totalFiles} runtime src/**/*.ts files; excluded ${classification.dts.length} .d.ts, ${classification.css.length} css, ${classification.typeOnly.length + classification.barrels.length} type/barrel) ===`,
    );

    /** @type {Array<[string, 'unit' | 'e2e' | 'comb']>} */
    const suites = [];
    if (opts.runUnit) suites.push(['Unit Only', 'unit']);
    if (opts.runE2E) suites.push(['E2E Only', 'e2e']);
    if (opts.runUnit && opts.runE2E) suites.push(['Combined (Unit + E2E)', 'comb']);

    for (const [label, key] of suites) {
      const filesLoaded = allStats.filter((s) => s[key].loaded).length;
      const covLines = sum(allStats, (s) => s[key].lines);
      const covFns = sum(allStats, (s) => s[key].fns);
      const brHit = sum(allStats, (s) => s[key].brHit);
      const brTotal = sum(allStats, (s) => s[key].brTotal);
      console.log(
        `${label.padEnd(22)} | Files: ${filesLoaded}/${totalFiles} | Lines: ${covLines}/${totalLines} (${pct(covLines, totalLines)}) | Funcs: ${covFns}/${totalFns} (${pct(covFns, totalFns)}) | Branches: ${brHit}/${brTotal} (${pct(brHit, brTotal)})`,
      );
    }

    const activeKey = opts.runUnit && opts.runE2E ? 'comb' : opts.runUnit ? 'unit' : 'e2e';
    console.log('');
    console.log('=== SUBSYSTEM BREAKDOWN ===');
    /** @type {Map<string, FileCoverageStats[]>} */
    const groups = new Map();
    for (const s of allStats) {
      const g = getSubsystem(s.rel);
      let list = groups.get(g);
      if (!list) {
        list = [];
        groups.set(g, list);
      }
      list.push(s);
    }
    for (const g of [...groups.keys()].sort()) {
      const list = groups.get(g) ?? [];
      const tl = sum(list, (s) => s.totalLines);
      const tf = sum(list, (s) => s.totalFns);
      const cl = sum(list, (s) => s[activeKey].lines);
      const cf = sum(list, (s) => s[activeKey].fns);
      const bh = sum(list, (s) => s[activeKey].brHit);
      const bt = sum(list, (s) => s[activeKey].brTotal);
      console.log(
        `${g.padEnd(18)} | Files:${String(list.length).padStart(2)} | Lines:${String(cl).padStart(5)}/${String(tl).padStart(5)} (${pct(cl, tl).padStart(7)}) | Funcs:${String(cf).padStart(4)}/${String(tf).padStart(4)} (${pct(cf, tf).padStart(7)}) | Branches:${pct(bh, bt).padStart(7)}`,
      );
    }

    const lowFiles = allStats
      .filter((s) => s.totalLines > 0 && s[activeKey].lines / s.totalLines < 0.85)
      .sort((a, b) => a[activeKey].lines / a.totalLines - b[activeKey].lines / b.totalLines);

    console.log('');
    if (lowFiles.length === 0) {
      console.log('=== LOW COVERAGE FILES (< 85% Lines): None ===');
    } else {
      console.log('=== LOW COVERAGE FILES (< 85% Lines) ===');
      for (const s of lowFiles) {
        const b = s[activeKey];
        console.log(
          `${s.rel.padEnd(42)} | Lines: ${b.lines}/${s.totalLines} (${pct(b.lines, s.totalLines)}) | Funcs: ${b.fns}/${s.totalFns} (${pct(b.fns, s.totalFns)}) | Branches: ${b.brHit}/${b.brTotal} (${pct(b.brHit, b.brTotal)})`,
        );
      }
    }

    if (opts.jsonPath !== null) {
      const payload = {
        classification,
        summary: Object.fromEntries(
          suites.map(([label, key]) => [
            label,
            {
              filesLoaded: allStats.filter((s) => s[key].loaded).length,
              totalFiles,
              lines: sum(allStats, (s) => s[key].lines),
              totalLines,
              functions: sum(allStats, (s) => s[key].fns),
              totalFunctions: totalFns,
              branchesHit: sum(allStats, (s) => s[key].brHit),
              branchesTotal: sum(allStats, (s) => s[key].brTotal),
            },
          ]),
        ),
        files: allStats,
      };
      fs.writeFileSync(opts.jsonPath, JSON.stringify(payload, null, 2));
      console.log(`Wrote JSON coverage report to ${opts.jsonPath}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
