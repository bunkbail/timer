// Shared Playwright driver for the focus-timer app (index.html, opened from file://).
//
// Contract (stable, additive only):
//
//   import { openApp, APP_URL, CHROME_PATH } from './lib/driver.mjs';
//   const app = await openApp();            // -> { browser, context, page, logs, ... }
//   ... app.page / app.click('#startBtn') ...
//   await app.close();
//
// openApp(options):
//   offline: false           abort every non-file:// request (mixkit wavs + richtr NoSleep CDN)
//   mediaSeconds: 5          duration of the local WAV served for every assets.mixkit.co URL
//   wakeLock: 'native'       'native' (untouched) | 'grant' | 'deny' (request rejects NotAllowedError)
//   stall: null              {host:'richtr.github.io', delayMs:5000} delays then aborts that host's
//                            requests (a blackholed CDN, not a fast 404). Logged as status
//                            'stalled(<ms>) then aborted'.
//   viewport: {width:1280,height:800}, deviceScaleFactor: 1
//   clock: null              null = real time (default). {time: Date|number} = page.clock.install()
//                            NOTE: page.clock does NOT drive the app's Blob-Worker setInterval,
//                            so the countdown keeps using real 1000ms ticks either way.
//   headless: true, executablePath, args (extras are appended)
//   appPath: null            absolute path of an index.html to load instead of the repo one
//                            (e.g. a `git show HEAD:index.html` copy, for revert checks).
//
// logs (live, appended as events stream in from the page; call app.sync() to re-read
// the page-side buffers if you need to be certain nothing is in flight):
//   logs.console[]   {type,text,ts}       every page console message except the __instr__ channel
//   logs.errors[]    {source:'console'|'page', text, ts}   console.error(...) entries, pageerrors
//   logs.pageErrors[] {message,stack,ts}
//   logs.audio.play[]   {ts,id,src,paused,volume,currentTime}
//   logs.audio.pause[]  {ts,id,src,paused,currentTime,ended}
//   logs.audio.load[]   {ts,id,src}
//   logs.audio.volume[] {ts,id,value}
//   logs.audio.events[] {ts,id,type,error?}   error/ended/abort/playing/pause/stalled/emptied
//   logs.worker.to[]    {ts,data}         page -> Blob Worker ('start'/'stop'/...)
//   logs.worker.from[]  {ts,data}         Blob Worker -> page ('tick')
//   logs.wakeLock.request[] / .reject[] / .sentinelRelease[] / .nosleep[]
//   logs.requests[]     {url,status|failure}
//
// page-side instrumentation (record only, never changes app behaviour):
//   window.__instr.audioElements[]   the app's real Audio element(s); it is detached from the
//                                    DOM (index.html:592), so querySelector('audio') finds nothing.
//   window.__instr.workers[]         the app's Worker instance(s)
//   window.__instr.audio|worker|wakeLock   bounded event buffers (same records as logs)
//
// helpers: boot(), click(sel), text(sel), title(), display(), start(), pause(), reset(),
//          setCountdown(sec) (multiples of 5, via the +5s/-5s buttons),
//          jam(ms) (blocks the main thread synchronously), workerPost(data),
//          audioState(), wakeLockSupported(), sync(), settle(ms), close()

import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWav } from './wav.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_PATH = path.resolve(HERE, '..', '..', 'index.html');
export const APP_URL = 'file://' + APP_PATH;
export const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/home/bunkbail/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome';

const MEDIA_HOST = 'assets.mixkit.co';
const NOSLEEP_HOST = 'richtr.github.io';

// Served instead of https://richtr.github.io/NoSleep.js/dist/NoSleep.min.js.
const NOSLEEP_STUB = `
(function () {
  function rec(name, rec) { try { if (window.__instrEmit) window.__instrEmit(name, rec || {}); } catch (e) {} }
  function NoSleep() { this._enabled = false; this._video = null; }
  NoSleep.prototype.enable = function () { this._enabled = true; rec('nosleep.enable', { enabled: true }); return Promise.resolve(); };
  NoSleep.prototype.disable = function () { this._enabled = false; rec('nosleep.disable', { enabled: false }); };
  Object.defineProperty(NoSleep.prototype, 'enabled', { get: function () { return this._enabled; } });
  NoSleep.isCapable = function () { return true; };
  window.NoSleep = NoSleep;
  rec('nosleep.loaded', {});
})();
`;

// Runs before any page script (page.addInitScript).
const INSTRUMENTATION = String.raw`
(function () {
  var MAX = 600;
  var S = {
    audio: { play: [], pause: [], load: [], volume: [], events: [] },
    worker: { to: [], from: [] },
    wakeLock: { request: [], release: [], reject: [], sentinelRelease: [], nosleep: [] },
    workers: [],
    audioElements: [],
    meta: {}
  };
  Object.defineProperty(window, '__instr', { value: S, configurable: true });

  function now() { return Date.now(); }
  function emit(name, rec) {
    try { console.debug('__instr__' + JSON.stringify({ n: name, r: rec })); } catch (e) {}
  }
  window.__instrEmit = emit;

  function add(bucket, name, rec) {
    if (!bucket) return rec;
    if (!rec.ts) rec.ts = now();
    bucket.push(rec);
    if (bucket.length > MAX) bucket.splice(0, bucket.length - MAX);
    emit(name, rec);
    return rec;
  }

  // ---------- audio ----------
  var HME = HTMLMediaElement.prototype;
  var origPlay = HME.play, origPause = HME.pause, origLoad = HME.load;
  var volDesc = Object.getOwnPropertyDescriptor(HME, 'volume');
  var ids = new WeakMap(), nextId = 0;
  function idOf(el) {
    if (!ids.has(el)) { ids.set(el, ++nextId); }
    return ids.get(el);
  }
  function describe(el) {
    var err = null;
    try { err = el.error ? { code: el.error.code, message: el.error.message } : null; } catch (e) {}
    return { id: idOf(el), src: el.currentSrc || el.src || '', paused: el.paused,
             volume: el.volume, currentTime: el.currentTime, readyState: el.readyState,
             ended: el.ended, error: err };
  }
  window.__instrDescribeAudio = describe;

  function track(el) {
    if (!el || el.__tracked) return el;
    try { Object.defineProperty(el, '__tracked', { value: true }); } catch (e) { el.__tracked = true; }
    S.audioElements.push(el);
    ['error', 'ended', 'abort', 'playing', 'pause', 'emptied', 'stalled', 'volumechange', 'seeking'].forEach(function (type) {
      el.addEventListener(type, function () {
        var rec = { ts: now(), id: idOf(el), type: type, src: el.currentSrc || el.src || '', currentTime: el.currentTime };
        try { if (el.error) rec.error = { code: el.error.code, message: el.error.message }; } catch (e) {}
        S.audio.events.push(rec);
        if (S.audio.events.length > MAX) S.audio.events.shift();
        emit('audio.event', rec);
      });
    });
    return el;
  }
  window.__instrTrackAudio = track;

  HME.play = function () {
    track(this);
    var rec = describe(this);
    add(S.audio.play, 'audio.play', rec);
    try { return origPlay.apply(this, arguments); } catch (e) { throw e; }
  };
  HME.pause = function () {
    track(this);
    add(S.audio.pause, 'audio.pause', describe(this));
    return origPause.apply(this, arguments);
  };
  HME.load = function () {
    track(this);
    add(S.audio.load, 'audio.load', { id: idOf(this), src: this.src || '' });
    return origLoad.apply(this, arguments);
  };
  if (volDesc && volDesc.set) {
    Object.defineProperty(HME, 'volume', {
      configurable: true,
      enumerable: volDesc.enumerable,
      get: volDesc.get,
      set: function (v) {
        track(this);
        add(S.audio.volume, 'audio.volume', { id: idOf(this), value: v });
        return volDesc.set.call(this, v);
      }
    });
  }
  // Keep a handle on constructed Audio elements (the app's element is detached).
  var RealAudio = window.Audio;
  function TrackedAudio() {
    var el = new RealAudio(...arguments);
    track(el);
    return el;
  }
  TrackedAudio.prototype = RealAudio.prototype;
  try { Object.defineProperty(window, 'Audio', { value: TrackedAudio, configurable: true, writable: true }); } catch (e) {}

  // ---------- worker ----------
  var RealWorker = window.Worker;
  function TrackedWorker() {
    var w = new RealWorker(...arguments);
    S.workers.push(w);
    try {
      w.addEventListener('message', function (e) {
        add(S.worker.from, 'worker.from', { data: e.data });
      });
    } catch (e) {}
    return w;
  }
  TrackedWorker.prototype = RealWorker.prototype;
  try { Object.defineProperty(window, 'Worker', { value: TrackedWorker, configurable: true, writable: true }); } catch (e) {}

  var origPost = RealWorker.prototype.postMessage;
  RealWorker.prototype.postMessage = function (data) {
    add(S.worker.to, 'worker.to', { data: data });
    return origPost.apply(this, arguments);
  };

  // ---------- wake lock ----------
  if (navigator.wakeLock && navigator.wakeLock.request) {
    var origRequest = navigator.wakeLock.request.bind(navigator.wakeLock);
    navigator.wakeLock.request = function (type) {
      add(S.wakeLock.request, 'wakeLock.request', { type: type });
      var p = origRequest(type);
      return p.then(function (sentinel) {
        try {
          var origRelease = sentinel.release.bind(sentinel);
          sentinel.release = function () {
            add(S.wakeLock.sentinelRelease, 'wakeLock.sentinelRelease', {});
            return origRelease();
          };
        } catch (e) {}
        return sentinel;
      }, function (err) {
        add(S.wakeLock.reject, 'wakeLock.reject', { name: err && err.name, message: err && err.message });
        throw err;
      });
    };
  }
  S.meta.hasWakeLock = 'wakeLock' in navigator;

  // ---------- boot timing (all values are performance.now(), i.e. ms after navigation start) ----------
  var boot = {
    timeOrigin: performance.timeOrigin,
    dcl: null,
    load: null,
    displayTextAt: null,
    displayVisibleAt: null
  };
  Object.defineProperty(window, '__boot', { value: boot, configurable: true });
  document.addEventListener('DOMContentLoaded', function () { boot.dcl = performance.now(); });
  window.addEventListener('load', function () { boot.load = performance.now(); });
  var mo = new MutationObserver(function () {
    if (boot.displayTextAt !== null) return;
    var el = document.getElementById('display');
    if (el && el.textContent.trim()) {
      boot.displayTextAt = performance.now();
      mo.disconnect();
    }
  });
  mo.observe(document, { childList: true, subtree: true, characterData: true });
  function frame() {
    if (boot.displayVisibleAt === null) {
      var el = document.getElementById('display');
      if (el && el.textContent.trim()) {
        var r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) { boot.displayVisibleAt = performance.now(); return; }
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
`;

const WAKE_LOCK_OVERRIDES = {
  grant: `
(function () {
  var sentinels = [];
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true,
    value: {
      request: function () {
        var s = { released: false, type: 'screen', onrelease: null };
        s.addEventListener = function () {};
        s.removeEventListener = function () {};
        s.release = function () { s.released = true; return Promise.resolve(); };
        sentinels.push(s);
        if (window.__instrEmit) window.__instrEmit('wakeLock.stubGrant', {});
        return Promise.resolve(s);
      }
    }
  });
})();
`,
  deny: `
(function () {
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true,
    value: {
      request: function () {
        var e = new DOMException('Wake Lock permission denied (test stub)', 'NotAllowedError');
        if (window.__instrEmit) window.__instrEmit('wakeLock.stubDeny', {});
        return Promise.reject(e);
      }
    }
  });
})();
`
};

export async function openApp(options = {}) {
  const {
    offline = false,
    mediaSeconds = 5,
    wakeLock = 'native',
    viewport = { width: 1280, height: 800 },
    deviceScaleFactor = 1,
    clock = null,
    stall = null,
    appPath = null,
    headless = true,
    executablePath = CHROME_PATH,
    args = []
  } = options;

  const logs = {
    console: [],
    errors: [],
    pageErrors: [],
    audio: { play: [], pause: [], load: [], volume: [], events: [] },
    worker: { to: [], from: [] },
    wakeLock: { request: [], release: [], reject: [], sentinelRelease: [], nosleep: [] },
    requests: [],
    meta: {}
  };

  const wav = buildWav({ seconds: mediaSeconds });

  const browser = await chromium.launch({
    headless,
    executablePath,
    args: [
      '--no-sandbox',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
      ...args
    ]
  });

  const context = await browser.newContext({ viewport, deviceScaleFactor });
  const page = await context.newPage();

  const record = (name, r) => {
    r = r || {};
    switch (name) {
      case 'audio.play': logs.audio.play.push(r); break;
      case 'audio.pause': logs.audio.pause.push(r); break;
      case 'audio.load': logs.audio.load.push(r); break;
      case 'audio.volume': logs.audio.volume.push(r); break;
      case 'audio.event': logs.audio.events.push(r); break;
      case 'worker.to': logs.worker.to.push(r); break;
      case 'worker.from': logs.worker.from.push(r); break;
      case 'wakeLock.request': logs.wakeLock.request.push(r); break;
      case 'wakeLock.reject': logs.wakeLock.reject.push(r); break;
      case 'wakeLock.sentinelRelease': logs.wakeLock.sentinelRelease.push(r); break;
      case 'nosleep.enable':
      case 'nosleep.disable':
      case 'nosleep.loaded':
        logs.wakeLock.nosleep.push({ name, ...r }); break;
      default: break; // stubGrant / stubDeny / anything else: ignore
    }
  };

  page.on('console', (msg) => {
    const text = msg.text();
    if (text.startsWith('__instr__')) {
      try { const { n, r } = JSON.parse(text.slice(9)); record(n, r); } catch (e) {}
      return;
    }
    const entry = { type: msg.type(), text, ts: Date.now() };
    logs.console.push(entry);
    if (msg.type() === 'error') logs.errors.push({ source: 'console', text, ts: entry.ts });
  });
  page.on('pageerror', (err) => {
    logs.pageErrors.push({ message: String(err && err.message || err), stack: String(err && err.stack || ''), ts: Date.now() });
    logs.errors.push({ source: 'page', text: String(err && err.message || err), ts: Date.now() });
  });
  page.on('requestfailed', (req) => {
    const url = req.url();
    if (url.startsWith('file://')) return;
    logs.requests.push({ url, failure: (req.failure() || {}).errorText || 'failed' });
  });

  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.startsWith('file://') || url.startsWith('data:') || url.startsWith('blob:')) {
      return route.continue().catch(() => {});
    }
    const host = (() => { try { return new URL(url).host; } catch (e) { return ''; } })();
    if (stall && host === stall.host) {
      const delayMs = stall.delayMs ?? 5000;
      logs.requests.push({ url, status: `stalled(${delayMs}ms) then aborted` });
      await sleep(delayMs);
      return route.abort('failed').catch(() => {});
    }
    if (offline) {
      logs.requests.push({ url, status: 'aborted(offline)' });
      return route.abort('failed').catch(() => {});
    }
    if (host === MEDIA_HOST) {
      const range = req.headers()['range'];
      const headers = {
        'content-type': 'audio/wav',
        'accept-ranges': 'bytes',
        'access-control-allow-origin': '*',
        'cache-control': 'no-store'
      };
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
          const start = m[1] === '' ? 0 : parseInt(m[1], 10);
          const end = m[2] === '' ? wav.length - 1 : Math.min(parseInt(m[2], 10), wav.length - 1);
          const body = wav.subarray(start, end + 1);
          headers['content-range'] = `bytes ${start}-${end}/${wav.length}`;
          headers['content-length'] = String(body.length);
          logs.requests.push({ url, status: 206 });
          return route.fulfill({ status: 206, headers, body }).catch(() => {});
        }
      }
      logs.requests.push({ url, status: 200 });
      return route.fulfill({ status: 200, headers, body: wav }).catch(() => {});
    }
    if (host === NOSLEEP_HOST) {
      logs.requests.push({ url, status: 'stub(NoSleep)' });
      return route
        .fulfill({ status: 200, headers: { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' }, body: NOSLEEP_STUB })
        .catch(() => {});
    }
    logs.requests.push({ url, status: 'aborted(unknown-external)' });
    return route.abort('failed').catch(() => {});
  });

  await page.addInitScript(INSTRUMENTATION);
  if (wakeLock === 'grant' || wakeLock === 'deny') {
    await page.addInitScript(WAKE_LOCK_OVERRIDES[wakeLock]);
  }
  if (clock) {
    await page.clock.install(typeof clock === 'object' && clock.time ? { time: clock.time } : {});
  }

  const targetUrl = appPath ? 'file://' + path.resolve(appPath) : APP_URL;
  await page.goto(targetUrl, { waitUntil: 'load' });
  await page.waitForFunction(() => !!document.getElementById('startBtn'));

  const app = {
    browser,
    context,
    page,
    logs,
    url: targetUrl,
    async click(selector, opts = {}) {
      await page.click(selector, opts);
      return app;
    },
    text(selector) {
      return page.$eval(selector, (el) => el.textContent.trim());
    },
    title() {
      return page.title();
    },
    display() {
      return page.$eval('#display', (el) => el.textContent.trim());
    },
    async start() { await page.click('#startBtn'); return app; },
    async reset() { await page.click('#resetBtn'); return app; },
    // Fast way to a short countdown without touching app state: multiples of 5 seconds.
    async setCountdown(seconds) {
      if (seconds % 5 !== 0) throw new Error('setCountdown expects a multiple of 5 (uses the +5s/-5s buttons)');
      const steps = seconds / 5;
      for (let i = 0; i < Math.abs(steps); i++) await page.click(steps > 0 ? '#add5Btn' : '#sub5Btn');
      return app;
    },
    // Blocks the page's main thread synchronously for ms (simulates a long task/jank).
    async jam(ms) {
      await page.evaluate((duration) => {
        const end = performance.now() + duration;
        while (performance.now() < end) { /* chew the main thread */ }
      }, ms);
      return app;
    },
    // Raw message to the app's own Blob Worker. Used by tests to emulate the browser
    // throttling/suspending worker timers (ticks simply stop being posted).
    async workerPost(data) {
      return page.evaluate((d) => {
        const w = window.__instr.workers[0];
        if (!w) throw new Error('no app worker registered');
        w.postMessage(d);
      }, data);
    },
    // Countdown boot timing: displayTextAt/displayVisibleAt are performance.now() values
    // (ms after navigation start), i.e. comparable with paint/nav entries.
    boot() {
      return page.evaluate(() => {
        const b = Object.assign({}, window.__boot);
        b.paint = performance.getEntriesByType('paint').map((e) => ({ name: e.name, at: e.startTime }));
        b.resources = performance.getEntriesByType('resource').map((e) => ({
          name: e.name, type: e.initiatorType, start: e.startTime, duration: e.duration,
          transferSize: e.transferSize, encodedBodySize: e.encodedBodySize
        }));
        const n = performance.getEntriesByType('navigation')[0];
        if (n) {
          b.nav = {
            responseEnd: n.responseEnd, domContentLoaded: n.domContentLoadedEventEnd,
            loadEvent: n.loadEventEnd, duration: n.duration
          };
        }
        return b;
      });
    },
    audioState() {
      return page.evaluate(() =>
        window.__instr.audioElements.map((el) => window.__instrDescribeAudio(el))
      );
    },
    wakeLockSupported() {
      return page.evaluate(() => 'wakeLock' in navigator);
    },
    // Re-read the page-side buffers (authoritative copy of everything streamed so far).
    async sync() {
      const snap = await page.evaluate(() => {
        const s = window.__instr;
        return {
          audio: s.audio,
          worker: s.worker,
          wakeLock: s.wakeLock,
          meta: s.meta,
          workers: s.workers.length,
          audioElements: s.audioElements.map((el) => window.__instrDescribeAudio(el))
        };
      });
      logs.audio = snap.audio;
      logs.worker = snap.worker;
      logs.wakeLock = snap.wakeLock;
      logs.meta = { ...snap.meta, workers: snap.workers, audioElements: snap.audioElements };
      return logs;
    },
    async settle(ms = 120) {
      await page.waitForTimeout(ms);
      return app;
    },
    async close() {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  };

  return app;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
