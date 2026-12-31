// Measures the "flash" when a new tab opens: how long until the list is on screen.
//
//   npm run bench                             10, 40 and 70 items, 30 tabs each
//   npm run bench -- --items 70 --runs 100    one list size, more samples
//   npm run bench -- --headed                 in a visible window (leave it uncovered)
//
// It loads a minified build in Chromium, saves a sample list, then opens real new tabs.
// Playwright only supplies the browser: attaching it to a tab while it loads hides the
// blank frame this is meant to catch, so each tab loads untouched and is read afterwards.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const WARMUP_TABS = 3; // the first tabs after launch are slower, and not what people see all day
const SETTLE_MS = 400; // how long a tab gets to finish loading before we connect to it

const { values: options } = parseArgs({
  options: {
    items: { type: 'string', default: '10,40,70' }, // about 70 fit in the 8 KB sync quota
    runs: { type: 'string', default: '30' },
    headed: { type: 'boolean', default: false },
  },
});
const sizes = options.items.split(',').map(Number);
const runs = Number(options.runs);
if (![...sizes, runs].every(n => Number.isInteger(n) && n > 0)) {
  console.error('--items takes positive whole numbers separated by commas; --runs takes one.');
  process.exit(1);
}

// Runs in the page just before the app's own code. Times are relative to performance.timeOrigin.
function probe() {
  const times = (globalThis.__bench = { script: performance.now() });
  const get = chrome.storage.sync.get.bind(chrome.storage.sync);
  chrome.storage.sync.get = async (...args) => {
    const result = await get(...args);
    if (!times.mounted) times.loaded = performance.now();
    return result;
  };
  new MutationObserver((_, observer) => {
    if (!document.getElementById('lists-container')) return;
    times.mounted = performance.now();
    observer.disconnect();
  }).observe(document, { childList: true, subtree: true });
  // Resource Timing reports nothing useful for chrome's own favicon URLs, so time the events
  const onIcon = event => {
    if (event.target instanceof HTMLImageElement) times.iconsLoaded = performance.now();
  };
  document.addEventListener('load', onIcon, true);
  document.addEventListener('error', onIcon, true);
}

// Runs in the page once it has settled. Undefined until the list has been painted.
function readTimes() {
  const paint = name => performance.getEntriesByName(name)[0]?.startTime;
  const listVisible = paint('first-contentful-paint');
  if (listVisible === undefined) return undefined;
  return {
    ...globalThis.__bench,
    origin: performance.timeOrigin,
    firstPaint: paint('first-paint'),
    listVisible,
    items: document.querySelectorAll('li.tree-item').length,
  };
}

/** A copy of the extension with the probe added, so the repo's own dist/ is left alone. */
async function buildExtension(dir) {
  for (const name of ['static', '_locales']) {
    cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  }
  // Grant the optional favicon permission up front: the prompt can't be clicked from here,
  // and without it the default icons don't load
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  manifest.permissions.push(...(manifest.optional_permissions ?? []));
  delete manifest.optional_permissions;
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));

  await build({
    absWorkingDir: ROOT,
    entryPoints: ['src/app.ts'],
    bundle: true,
    minify: true, // as released
    banner: { js: `(${probe})();` },
    outfile: path.join(dir, 'dist/app.js'),
    logLevel: 'error',
  });
}

/** Lists of nine links each, under a heading. */
function sampleList(count) {
  return Array.from({ length: count }, (_, i) => {
    const heading = `List ${Math.floor(i / 10) + 1}`;
    return i % 10 === 0
      ? { name: heading }
      : { name: `Sample link ${i}`, parent: heading, url: `https://site-${i}.example.com/` };
  });
}

async function launch(extensionDir, profileDir) {
  const browser = spawn(chromium.executablePath(), [
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * ~NOTFOUND', // stay off the network
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,800',
    ...(options.headed ? [] : ['--headless=new']),
    // Ubuntu 24.04 blocks the sandbox for browsers outside the system folders. Playwright turns
    // it off by default too, and the only page loaded here is our own.
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    'chrome://newtab/',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const port = await new Promise((resolve, reject) => {
    let output = '';
    browser.stderr.on('data', chunk => {
      output += chunk;
      const match = /DevTools listening on ws:\/\/[^:]+:(\d+)/.exec(output);
      if (match) resolve(match[1]);
    });
    browser.once('error', reject);
    browser.once('exit', code => reject(new Error(`Chromium exited early (code ${code}).\n${output}`)));
  });
  return { browser, endpoint: `http://127.0.0.1:${port}` };
}

/** Sends one DevTools command over its own short-lived connection. */
function send(url, method, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
    socket.onerror = () => reject(new Error(`Lost the DevTools connection during ${method}`));
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      socket.close();
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    };
  });
}

/** Closes the whole browser and waits for it; killing the process would orphan its children. */
async function close({ browser, endpoint }) {
  const exited = new Promise(resolve => browser.once('exit', resolve));
  await send((await getJson(`${endpoint}/json/version`)).webSocketDebuggerUrl, 'Browser.close');
  await exited;
}

async function evaluate(tab, expression) {
  const { result, exceptionDetails } = await send(tab.webSocketDebuggerUrl, 'Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

const getJson = async url => (await fetch(url)).json();
const listTabs = async endpoint => (await getJson(`${endpoint}/json/list`)).filter(t => t.type === 'page');

async function waitFor(what, check) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await sleep(100)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Opens a new tab the way the browser does, and returns its times counted from the request. */
async function measureTab(endpoint, opener, expectedItems) {
  const known = new Set((await listTabs(endpoint)).map(tab => tab.id));
  const requested = await evaluate(opener,
    '(() => { const now = performance.timeOrigin + performance.now(); chrome.tabs.create({}); return now; })()');
  await sleep(SETTLE_MS);

  const tab = await waitFor('the new tab', async () =>
    (await listTabs(endpoint)).find(candidate => !known.has(candidate.id)));
  const { origin, items, ...times } = await waitFor('the list to be painted', () => evaluate(tab, `(${readTimes})()`));
  await fetch(`${endpoint}/json/close/${tab.id}`);
  if (items !== expectedItems) throw new Error(`Expected ${expectedItems} items in the new tab, found ${items}`);

  const lag = origin - requested; // from the request to the page's own clock starting
  return Object.fromEntries(Object.entries(times).map(([name, time]) => [name, time + lag]));
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(fraction * sorted.length) - 1];
}

function summarize(samples) {
  const ms = (name, fraction = 0.5) => Math.round(percentile(samples.map(sample => sample[name]), fraction));
  const blank = samples.filter(sample => sample.firstPaint < sample.listVisible).length;
  return {
    'JS starts': ms('script'),
    'data loaded': ms('loaded'),
    'list built': ms('mounted'),
    'first paint': ms('firstPaint'),
    'LIST VISIBLE': ms('listVisible'),
    '(p90)': ms('listVisible', 0.9),
    'icons loaded': ms('iconsLoaded'),
    'blank frame first': `${Math.round((blank / samples.length) * 100)}%`,
  };
}

const workDir = mkdtempSync(path.join(tmpdir(), 'zero-state-bench-'));
let launched;
try {
  const extensionDir = path.join(workDir, 'extension');
  await buildExtension(extensionDir);
  launched = await launch(extensionDir, path.join(workDir, 'profile'));
  const { endpoint } = launched;

  const opener = await waitFor('the first tab', async () => (await listTabs(endpoint))[0]);
  await waitFor('the extension to start', () => evaluate(opener, '!!globalThis.__bench?.mounted'));
  const { Browser: version } = await getJson(`${endpoint}/json/version`);
  console.log(`${version}${options.headed ? '' : ' (headless)'}, ${runs} new tabs per list size\n`);

  const table = {};
  for (const size of sizes) {
    // Through the app's own import, so this doesn't depend on how the list is stored.
    // A failed save calls alert(), which would block the page.
    const payload = JSON.stringify({ format: 'zero-state', version: 1, list: sampleList(size) });
    const saved = await evaluate(opener, `globalThis.alert = () => {}; zeroState.importData(${payload})`);
    if (!saved) throw new Error(`A list of ${size} items couldn't be saved; it may be over the storage quota.`);

    const samples = [];
    for (let i = 0; i < WARMUP_TABS + runs; i++) {
      const sample = await measureTab(endpoint, opener, size);
      if (i >= WARMUP_TABS) samples.push(sample);
    }
    table[`${size} items`] = summarize(samples);
  }

  console.table(table);
  console.log('Median ms since the tab was requested. "Blank frame first": how often an empty page was shown before the list.');
} finally {
  // Neither step may throw, or it would replace the error that got us here
  if (launched) await close(launched).catch(() => launched.browser.kill());
  try {
    // Windows can hold the profile's files for a moment after the browser exits
    rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(`Couldn't delete ${workDir}: ${error.message}`);
  }
}
