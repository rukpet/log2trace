import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type Request, type Response } from '@playwright/test';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE_DIR = path.join(ROOT_DIR, 'demo', 'site');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function collectStaticIds(html: string): ReadonlySet<string> {
  const clean = html
    .replace(/<pre[\s\S]*?<\/pre>/gi, (match) => ' '.repeat(match.length))
    .replace(/<code[\s\S]*?<\/code>/gi, (match) => ' '.repeat(match.length))
    .replace(/<script[\s\S]*?<\/script>/gi, (match) => ' '.repeat(match.length));
  const ids = new Set<string>();
  for (const match of clean.matchAll(/\bid=["']([^"']+)["']/g)) {
    const id = match[1];
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

const GUIDE_PAGES: readonly string[] = readdirSync(SITE_DIR)
  .filter((name) => name.endsWith('.html'))
  .sort();

const PAGE_IDS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  GUIDE_PAGES.map((pageName) => [
    pageName,
    collectStaticIds(readFileSync(path.join(SITE_DIR, pageName), 'utf8')),
  ]),
);

async function ensureBundleExists(): Promise<void> {
  try {
    await fs.access(path.join(DIST_DIR, 'log2trace.min.js'));
  } catch {
    throw new Error(
      'Missing built bundle(s): dist/log2trace.min.js. Run "npm run build:bundle" or "npm run test:e2e" first.',
    );
  }
}

function resolveGuideAsset(pathname: string): string | null {
  if (pathname === '/' || pathname === '' || pathname === '/guide.html') {
    return path.join(SITE_DIR, 'index.html');
  }
  if (pathname.startsWith('/dist/')) {
    const rel = pathname.slice('/dist/'.length);
    const resolved = path.resolve(DIST_DIR, rel);
    return resolved.startsWith(DIST_DIR + path.sep) ? resolved : null;
  }
  const rel = pathname.replace(/^\/+/, '');
  const resolved = path.resolve(SITE_DIR, rel);
  return resolved === SITE_DIR || resolved.startsWith(SITE_DIR + path.sep) ? resolved : null;
}

async function createGuideServer(): Promise<{ url: string; close: () => Promise<void> }> {
  await ensureBundleExists();
  const server = http.createServer((req, res) => {
    void (async () => {
      let pathname: string;
      try {
        const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        pathname = decodeURIComponent(requestUrl.pathname);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad request');
        return;
      }

      const resolved = resolveGuideAsset(pathname);
      if (resolved === null) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      let filePath = resolved;
      try {
        const stat = await fs.stat(filePath);
        if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
        const body = await fs.readFile(filePath);
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface WorkerFixtures {
  readonly guideServer: { readonly url: string };
}

const test = base.extend<{}, WorkerFixtures>({
  guideServer: [
    async ({}, use) => {
      const server = await createGuideServer();
      await use({ url: server.url });
      await server.close();
    },
    { scope: 'worker' },
  ],
});

interface VisualizerSnapshot {
  readonly id: string;
  readonly hasShadow: boolean;
  readonly phase: string;
  readonly spanCount: number;
  readonly loadingNotice: boolean;
  readonly alertCount: number;
}

test.describe('Interactive guide smoke tests', () => {
  test('discovers all guide pages under demo/site', () => {
    expect(GUIDE_PAGES.length).toBeGreaterThanOrEqual(7);
    expect(GUIDE_PAGES).toContain('index.html');
    expect(GUIDE_PAGES).toContain('views.html');
  });

  for (const pageName of GUIDE_PAGES) {
    test(`${pageName} loads without errors, failed assets, or broken links`, async ({ page, guideServer }) => {
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      const failedResponses: string[] = [];
      const failedRequests: string[] = [];

      const onPageError = (error: Error): void => {
        pageErrors.push(error.message);
      };
      const onConsole = (msg: { type(): string; text(): string }): void => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      };
      const onResponse = (response: Response): void => {
        if (response.url().startsWith(guideServer.url) && response.status() >= 400) {
          failedResponses.push(`${response.status()} ${response.url()}`);
        }
      };
      const onRequestFailed = (request: Request): void => {
        if (request.url().startsWith(guideServer.url)) {
          failedRequests.push(`${request.url()} (${request.failure()?.errorText ?? 'failed'})`);
        }
      };

      await page.route('**/*', async (route) => {
        const url = route.request().url();
        if (url.startsWith(guideServer.url) || url.startsWith('data:') || url.startsWith('blob:')) {
          await route.continue();
          return;
        }
        await route.fulfill({ status: 200, contentType: 'text/css', body: '' });
      });

      page.on('pageerror', onPageError);
      page.on('console', onConsole);
      page.on('response', onResponse);
      page.on('requestfailed', onRequestFailed);

      await page.goto(`${guideServer.url}/${pageName}`);
      await page.evaluate(() => customElements.whenDefined('trace-visualizer'));

      const readVisualizers = (): Promise<VisualizerSnapshot[]> =>
        page.evaluate(() => {
          interface VisualizerHost extends HTMLElement {
            readonly store?: {
              readonly state: {
                readonly data: {
                  readonly phase: string;
                  readonly index: { readonly size: number };
                };
              };
            };
          }
          return [...document.querySelectorAll('trace-visualizer')].map((node) => {
            const el = node as VisualizerHost;
            const shadow = el.shadowRoot;
            const loadingNotice = shadow === null
              ? false
              : [...shadow.querySelectorAll('[role="status"]')].some((status) => {
                  if (status instanceof HTMLElement && status.hidden) return false;
                  return (status.textContent ?? '').includes('Loading');
                });
            const alertCount = shadow === null ? 0 : shadow.querySelectorAll('[role="alert"]').length;
            return {
              id: el.id || '(anonymous)',
              hasShadow: shadow !== null,
              phase: el.store?.state.data.phase ?? 'unknown',
              spanCount: el.store?.state.data.index.size ?? 0,
              loadingNotice,
              alertCount,
            };
          });
        });

      await expect
        .poll(async () => {
          const list = await readVisualizers();
          if (list.length === 0) return false;
          const allReady = list.every(
            (item) => item.hasShadow && item.phase !== 'loading' && !item.loadingNotice,
          );
          const anyLoaded = list.some((item) => item.spanCount > 0);
          return allReady && anyLoaded;
        })
        .toBe(true);

      const visualizers = await readVisualizers();
      for (const item of visualizers) {
        expect(item.phase, `Unexpected error phase on ${pageName}#${item.id}`).not.toBe('error');
        expect(item.alertCount, `Unexpected alert notice on ${pageName}#${item.id}`).toBe(0);
      }

      await expect(page.locator('main h1').first()).toBeVisible();

      const domAudit = await page.evaluate(() => {
        const ids = new Map<string, number>();
        for (const el of document.querySelectorAll('[id]')) {
          ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
        }
        const duplicateIds = [...ids.entries()]
          .filter(([, count]) => count > 1)
          .map(([id]) => id);

        const brokenAnchors: string[] = [];
        for (const anchor of document.querySelectorAll('a[href^="#"]')) {
          const href = anchor.getAttribute('href');
          if (href === null || href === '#') continue;
          if (document.getElementById(href.slice(1)) === null) brokenAnchors.push(href);
        }

        const relativeHrefs: string[] = [];
        for (const anchor of document.querySelectorAll('a[href^="./"]')) {
          const href = anchor.getAttribute('href');
          if (href !== null) relativeHrefs.push(href);
        }

        return {
          title: document.title.trim(),
          duplicateIds,
          brokenAnchors,
          relativeHrefs,
        };
      });

      expect(domAudit.title.length, `Missing <title> on ${pageName}`).toBeGreaterThan(0);
      expect(domAudit.duplicateIds, `Duplicate IDs on ${pageName}`).toEqual([]);
      expect(domAudit.brokenAnchors, `Broken same-page anchors on ${pageName}`).toEqual([]);

      for (const rawHref of domAudit.relativeHrefs) {
        const [filePart, hash] = rawHref.split('#');
        const cleanFile = (filePart ?? '').split('?')[0] ?? '';
        if (cleanFile.startsWith('./api/') || cleanFile === './api') continue;
        const resolved = cleanFile === './guide.html'
          ? path.join(SITE_DIR, 'index.html')
          : path.resolve(SITE_DIR, cleanFile);
        expect(
          resolved.startsWith(SITE_DIR + path.sep) && existsSync(resolved),
          `Broken relative link ${rawHref} on ${pageName}`,
        ).toBe(true);
        if (hash !== undefined && hash !== '' && resolved.endsWith('.html')) {
          const targetPage = path.basename(resolved);
          expect(
            PAGE_IDS.get(targetPage)?.has(hash) ?? false,
            `Broken cross-page anchor ${rawHref} on ${pageName}`,
          ).toBe(true);
        }
      }

      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);

      expect(pageErrors, `Uncaught page errors on ${pageName}`).toEqual([]);
      expect(consoleErrors, `Console errors on ${pageName}`).toEqual([]);
      expect(failedResponses, `Failed HTTP responses on ${pageName}`).toEqual([]);
      expect(failedRequests, `Failed requests on ${pageName}`).toEqual([]);
    });
  }
});
