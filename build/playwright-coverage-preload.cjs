'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const outDir = process.env.L2T_E2E_COV_DIR;
let seq = 0;

const hookedPlaywright = new WeakSet();
const patchedContextProtos = new WeakSet();
const startedPages = new WeakSet();
const dumpPromises = new WeakMap();

async function ensureCoverageStarted(page) {
  if (!outDir || !page || startedPages.has(page)) return;
  startedPages.add(page);
  try {
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
  } catch {
    // Page may have already closed
  }
  const origClose = page.close;
  if (typeof origClose === 'function') {
    page.close = async function (...args) {
      await dumpPageCoverage(this);
      return await origClose.apply(this, args);
    };
  }
}

function dumpPageCoverage(page) {
  if (!outDir || !page || !startedPages.has(page)) return Promise.resolve();
  const existing = dumpPromises.get(page);
  if (existing) return existing;

  const p = (async () => {
    try {
      const entries = await page.coverage.stopJSCoverage();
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

function hookPlaywright(pw) {
  if (!outDir || !pw || typeof pw !== 'object' || hookedPlaywright.has(pw)) return;
  const inst = pw._instrumentation;
  if (!inst || typeof inst.addListener !== 'function') return;
  hookedPlaywright.add(pw);

  inst.addListener({
    runAfterCreateBrowserContext: async (context) => {
      const proto = Object.getPrototypeOf(context);
      if (proto && !patchedContextProtos.has(proto)) {
        patchedContextProtos.add(proto);
        const origNewPage = proto.newPage;
        if (typeof origNewPage === 'function') {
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
  const origLoad = Module._load;
  Module._load = function (...args) {
    const result = origLoad.apply(this, args);
    if (result && typeof result === 'object') {
      if (result._instrumentation && typeof result._instrumentation.addListener === 'function') {
        hookPlaywright(result);
      } else if (result.inprocess && result.inprocess.playwright) {
        hookPlaywright(result.inprocess.playwright);
      }
    }
    return result;
  };
}
