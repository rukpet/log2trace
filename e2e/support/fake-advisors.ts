import type http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const JSON_TYPE = 'application/json; charset=utf-8';

/** Read a request body as text. */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** What one fake advisor keeps between requests, and where its recorded answer is. */
interface AdvisorKind {
  /** The route prefix: `<prefix>` answers, `<prefix>-slow`, `<prefix>-fail`, `<prefix>-last` and `<prefix>-slow-aborted` are the variants. */
  readonly prefix: string;
  readonly answer: string;
  /** The longest a slow answer may be held back, in ms. */
  readonly maxDelayMs: number;
  lastRequest: string;
  slowAborted: number;
}

/**
 * The fake model endpoints of the harness server, for the `mapping-advisor` and the `insights-advisor` attributes:
 * the recorded answer, a failure (502), a slow answer (`?delay=ms`, and how many of its requests the client gave up on),
 * and the last request body.
 *
 * @param rootDir - The repository root, where `test/fixtures/` is.
 * @returns A handler for the server: it answers a request that belongs to a fake advisor and returns `true`, or returns `false`.
 */
export function createFakeAdvisors(rootDir: string): (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean> {
  const kinds: AdvisorKind[] = [
    { prefix: '/fixtures/mapping-advice', answer: path.join(rootDir, 'test', 'fixtures', 'advice', 'fintech-confirm.json'), maxDelayMs: 3000, lastRequest: '', slowAborted: 0 },
    // the recorded answer for the incident trace of the demo
    { prefix: '/fixtures/insights-advice', answer: path.join(rootDir, 'test', 'fixtures', 'insights', 'incident-answer.json'), maxDelayMs: 5000, lastRequest: '', slowAborted: 0 },
  ];

  const sendAnswer = async (res: http.ServerResponse, kind: AdvisorKind): Promise<void> => {
    res.writeHead(200, { 'Content-Type': JSON_TYPE });
    res.end(await fs.readFile(kind.answer));
  };

  return async (req, res, url) => {
    const { pathname, searchParams } = url;
    for (const kind of kinds) {
      if (pathname === kind.prefix && req.method === 'POST') {
        kind.lastRequest = await readBody(req);
        await sendAnswer(res, kind);
        return true;
      }
      // an endpoint that is slow to answer (the recorded answer after `delay` ms), and how many of its requests the client gave up on
      if (pathname === `${kind.prefix}-slow` && req.method === 'POST') {
        await readBody(req);
        const delayMs = Math.min(kind.maxDelayMs, Math.max(50, Number(searchParams.get('delay') ?? '600')));
        const timer = setTimeout(() => {
          void fs.readFile(kind.answer).then((body) => {
            if (res.destroyed) return;
            res.writeHead(200, { 'Content-Type': JSON_TYPE });
            res.end(body);
          });
        }, delayMs);
        res.on('close', () => {
          if (res.writableEnded) return;
          clearTimeout(timer);
          kind.slowAborted++;
        });
        return true;
      }
      if (pathname === `${kind.prefix}-slow-aborted`) {
        res.writeHead(200, { 'Content-Type': JSON_TYPE });
        res.end(JSON.stringify(kind.slowAborted));
        return true;
      }
      if (pathname === `${kind.prefix}-fail` && req.method === 'POST') {
        await readBody(req);
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claude exited with an error');
        return true;
      }
      if (pathname === `${kind.prefix}-last`) {
        res.writeHead(200, { 'Content-Type': JSON_TYPE });
        res.end(kind.lastRequest === '' ? 'null' : kind.lastRequest);
        return true;
      }
    }
    return false;
  };
}
