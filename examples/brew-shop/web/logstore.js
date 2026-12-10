// Reads logs/*.ndjson. Each file is read incrementally (only the bytes appended
// since the last read), so polling "follow live" stays cheap. Lines are kept both
// parsed and raw.
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';

export const SETTLEMENT_FILE = 'settlement.ndjson';

const TAIL_KEEP = 500;

export function createLogStore(dir) {
  const files = new Map(); // file name -> { offset, entries: [{ rec, raw }] }
  const byTrace = new Map(); // trace key (ctx.corr or run) -> entries, so one trace is a lookup, not a scan
  let recent = []; // the newest entries read, for the tail

  function readNew(name) {
    const path = join(dir, name);
    const size = statSync(path).size;
    let state = files.get(name);
    if (!state || size < state.offset) {
      if (state) rebuildIndexes(name);
      files.set(name, state = { offset: 0, entries: [] });
    }
    if (size === state.offset) return state;

    const fd = openSync(path, 'r');
    const buffer = Buffer.alloc(size - state.offset);
    readSync(fd, buffer, 0, buffer.length, state.offset);
    closeSync(fd);

    // Only whole lines count; a half-written last line is read next time.
    const end = buffer.lastIndexOf(0x0a) + 1;
    for (const raw of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (!raw) continue;
      let entry;
      try { entry = { rec: JSON.parse(raw), raw }; } catch { continue; /* skip a corrupt line */ }
      state.entries.push(entry);
      indexEntry(entry);
    }
    state.offset += end;
    return state;
  }

  function indexEntry(entry) {
    const key = entry.rec.ctx?.corr ?? entry.rec.run;
    if (key != null) {
      const list = byTrace.get(key);
      if (list) list.push(entry); else byTrace.set(key, [entry]);
    }
    recent.push(entry);
    if (recent.length > TAIL_KEEP * 2) recent = recent.slice(-TAIL_KEEP);
  }

  /** A file was truncated or replaced: drop it from the indexes and index the rest again. */
  function rebuildIndexes(dropped) {
    files.delete(dropped);
    byTrace.clear();
    recent = [];
    for (const state of files.values()) state.entries.forEach(indexEntry);
  }

  function names() {
    return existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.ndjson')) : [];
  }

  return {
    /** Entries of a dataset: 'orders' = every service file except settlement; 'settlement' = the batch file. */
    load(dataset) {
      const wanted = names().filter(n => (n === SETTLEMENT_FILE) === (dataset === 'settlement'));
      return wanted.flatMap(n => readNew(n).entries);
    },
    /** Every entry of every file. */
    loadAll() {
      return names().flatMap(n => readNew(n).entries);
    },
    /** Entries of one trace (exact ctx.corr or run), after reading what is new. */
    trace(key) {
      for (const n of names()) readNew(n);
      return byTrace.get(key) ?? [];
    },
    /** The newest n entries by time, out of the last few hundred read. */
    tail() {
      for (const n of names()) readNew(n);
      return recent.slice(-TAIL_KEEP);
    },
    /** Empty every log file. */
    reset() {
      for (const n of names()) truncateSync(join(dir, n), 0);
      files.clear();
      byTrace.clear();
      recent = [];
    },
  };
}
