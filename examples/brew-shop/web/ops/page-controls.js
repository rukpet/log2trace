// Controls page: fault injection, load test, settlement job and the log stream.
import { initTheme } from '/dom.js';
import { startControls } from '/console-controls.js';
import { startStream } from '/console-stream.js';

const $ = id => document.getElementById(id);

initTheme($('theme-toggle'));
startControls({ switches: $('switches'), actions: $('ops-actions') });
startStream({ pre: $('stream'), pause: $('stream-pause'), clear: $('stream-clear') });
