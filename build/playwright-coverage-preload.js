import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';

/**
 * @typedef {{ url?: string }} CoverageEntry
 * @typedef {{
 *   coverage?: {
 *     startJSCoverage(opts: { resetOnNavigation: boolean }): Promise<void>;
 *     stopJSCoverage(): Promise<CoverageEntry[]>;
 *   };
 *   close?: (...args: unknown[]) => Promise<unknown>;
 * }} CoveragePage
 * @typedef {{
 *   newPage?: (...args: unknown[]) => Promise<CoveragePage>;
 *   on?: (event: string, listener: (page: CoveragePage) => void) => void;
 *   pages(): CoveragePage[];
 * }} CoverageContext
 * @typedef {{
 *   addListener(listener: {
 *     runAfterCreateBrowserContext?: (context: CoverageContext) => Promise<void>;
 *     runBeforeCloseBrowserContext?: (context: CoverageContext) => Promise<void>;
 *   }): void;
 * }} PlaywrightInstrumentation
 * @typedef {{
 *   _instrumentation?: PlaywrightInstrumentation;
 *   inprocess?: { playwright?: PlaywrightInstance };
 * }} PlaywrightInstance
 * @typedef {{
 *   _load?: (...args: unknown[]) => unknown;
 * }} ModuleWithLoad
 */

const outDir = process.env.L2T_E2E_COV_DIR;
let seq = 0;

/** @type {WeakSet<object>} */
const hookedPlaywright = new WeakSet();
/** @type {WeakSet<object>} */
const patchedContextProtos = new WeakSet();
/** @type {WeakSet<object>} */
const startedPages = new WeakSet();
/** @type {WeakMap<object, Promise<void>>} */
const dumpPromises = new WeakMap();

/**
 * Start V8 JS coverage collection for a Playwright page once.
 *
 * @param {CoveragePage} page
 * @returns {Promise<void>}
 */
async function ensureCoverageStarted(page) {
  if (!outDir || !page || startedPages.has(page)) return;
  startedPages.add(page);
  try {
    await page.coverage?.startJSCoverage({ resetOnNavigation: false });
  } catch {
    // Page may have already closed
  }
  const origClose = page.close;
  if (typeof origClose === 'function') {
    page.close = async function (...args) {
      await dumpPageCoverage(page);
      return await origClose.apply(page, args);
    };
  }
}

/**
 * Stop and persist Playwright Chromium JS coverage for `/dist/log2trace*`.
 *
 * @param {CoveragePage} page
 * @returns {Promise<void>}
 */
function dumpPageCoverage(page) {
  if (!outDir || !page || !startedPages.has(page)) return Promise.resolve();
  const existing = dumpPromises.get(page);
  if (existing) return existing;

  const p = (async () => {
    try {
      const entries = (await page.coverage?.stopJSCoverage()) ?? [];
      const filtered = entries.filter((e) => typeof e.url === 'string' && e.url.includes('/dist/log2trace'));
      if (filtered.length > 0) {
        fs.mkdirSync(outDir, { recursive: true });
        const file = path.join(outDir, `cov-${process.pid}-${++seq}.json`);
        fs.writeFileSync(file, JSON.stringify({ entries: filtered }));
      }
    } catch {
      // Ignore if page/target was already closed
    }
  })();

  dumpPromises.set(page, p);
  return p;
}

/**
 * Attach lifecycle hooks to Playwright's internal instrumentation instance.
 *
 * @param {PlaywrightInstance | null | undefined} pw
 */
function hookPlaywright(pw) {
  if (!outDir || !pw || typeof pw !== 'object' || hookedPlaywright.has(pw)) return;
  const inst = pw._instrumentation;
  if (!inst || typeof inst.addListener !== 'function') return;
  hookedPlaywright.add(pw);

  inst.addListener({
    runAfterCreateBrowserContext: async (context) => {
      const proto = /** @type {CoverageContext | null} */ (Object.getPrototypeOf(context));
      if (proto && !patchedContextProtos.has(proto)) {
        patchedContextProtos.add(proto);
        const origNewPage = proto.newPage;
        if (typeof origNewPage === 'function') {
          /** @this {CoverageContext} */
          proto.newPage = async function (...args) {
            const page = await origNewPage.apply(this, args);
            await ensureCoverageStarted(page);
            return page;
          };
        }
      }
      if (typeof context.on === 'function') {
        context.on('page', (page) => {
          void ensureCoverageStarted(page);
        });
      }
      for (const page of context.pages()) {
        await ensureCoverageStarted(page);
      }
    },
    runBeforeCloseBrowserContext: async (context) => {
      await Promise.all(context.pages().map((page) => dumpPageCoverage(page)));
    },
  });
}

if (outDir) {
  const mod = /** @type {ModuleWithLoad} */ (/** @type {unknown} */ (Module));
  const origLoad = mod._load;
  if (typeof origLoad === 'function') {
    /** @this {unknown} */
    mod._load = function (...args) {
      const result = origLoad.apply(this, args);
      if (result && typeof result === 'object') {
        const candidate = /** @type {PlaywrightInstance} */ (result);
        if (candidate._instrumentation && typeof candidate._instrumentation.addListener === 'function') {
          hookPlaywright(candidate);
        } else if (candidate.inprocess?.playwright) {
          hookPlaywright(candidate.inprocess.playwright);
        }
      }
      return result;
    };
  }
}
