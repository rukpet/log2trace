// Entry for `node --test examples/brew-shop/test/` (Node 22 treats a folder argument as a
// module, not as a search path): load every *.test.js here. The same files also work one by one,
// or all in parallel with `node --test examples/brew-shop/test/*.test.js`.
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
for (const name of readdirSync(dir).filter(n => n.endsWith('.test.js')).sort()) {
  await import(pathToFileURL(join(dir, name)).href);
}
