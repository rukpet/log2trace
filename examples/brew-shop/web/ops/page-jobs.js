// Batch jobs page: the settlement job's traces.
import { startPage } from '/console-page.js';
import { DATASETS } from '/console-data.js';

// TODO: drop this note once the library reads dd/mm/yyyy as day-first.
// The settlement log has dd/mm/yyyy times, read month-first: absolute times may be off, durations are right.
startPage({ dataset: DATASETS.settlement, single: true });
