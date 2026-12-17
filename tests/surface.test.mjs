// Surface verification for the focus timer: what the user sees and hears.
// Drives the real page at 1280x800, 800x600 and 390x844 and records, per state,
// whether every control is on screen and clickable, whether the readout is
// legible and inside its ring, whether the labels match the state, and whether
// the alarm actually plays. Screenshots: one per state per viewport.
//
// Run: node tests/surface.test.mjs        (or `cd tests && npm test`)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = process.env.SURFACE_APP
  || '/home/bunkbail/antigravity-workspace/timer/index.html';
const SCREENS = process.env.SURFACE_SCREENS
  || '/home/bunkbail/.gemini/antigravity/brain/107990ca-b882-4bcd-9313-29d0f4885dc7/screens';
const REPORT = process.env.SURFACE_REPORT || path.join(SCREENS, '..', 'surface-report.json');
const CHROME = process.env.CHROME_PATH
  || '/home/bunkbail/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome';

async function loadPlaywright() {
  for (const spec of ['playwright-core', 'playwright',
    '/home/bunkbail/.local/lib/node_modules/rea-agents/node_modules/playwright-core/index.mjs']) {
    try { return await import(spec); } catch { /* try next */ }
  }
  throw new Error('no playwright-core available');
}
const { chromium } = await loadPlaywright();

const VIEWPORTS = [[1280, 800], [800, 600], [390, 844]];

// Records every play() attempt and its rejection, without changing app behaviour.
const INSTRUMENT = () => {
  window.__probe = { plays: 0, rejects: [], at: [], last: null, lock: { requests: 0, releases: 0, rejects: [] } };
  const orig = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    window.__probe.plays++;
    window.__probe.at.push(Math.round(performance.now()));
    window.__probe.last = this;            // the element the user would hear
    const p = orig.apply(this, arguments);
    if (p && p.catch) p.catch(e => window.__probe.rejects.push(String(e && e.name)));
    return p;
  };
  if (navigator.wakeLock && navigator.wakeLock.request) {
    const req = navigator.wakeLock.request.bind(navigator.wakeLock);
    navigator.wakeLock.request = async (type) => {
      window.__probe.lock.requests++;
      try {
        const s = await req(type);
        const rel = s.release.bind(s);
        s.release = () => { window.__probe.lock.releases++; return rel(); };
        return s;
      } catch (e) {
        window.__probe.lock.rejects.push(String(e && e.name));
        throw e;
      }
    };
  }
};

const launch = () => chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--autoplay-policy=user-gesture-required'],
});

async function open(browser, w, h, { offline = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  if (offline) await ctx.setOffline(true);
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => logs.push(`pageerror: ${e.message}`));
  await page.addInitScript(INSTRUMENT);
  await page.goto(`file://${APP}`);
  await page.waitForTimeout(350);
  return { ctx, page, logs };
}

// A real mouse click at the element's centre; force skips Playwright's
// "element is stable" wait, which the 1s infinite pulse on a ringing Stop
// button never satisfies (animation, not a defect).
async function click(page, sel, { force = false, label = '' } = {}) {
  const box = await page.evaluate(s => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }, sel);
  if (!box) throw new Error(`no element ${sel} ${label}`);
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  if (box.w === 0 || box.h === 0 || box.x < 0 || box.y < 0 || box.x > vp.w || box.y > vp.h) {
    if (!force) throw new Error(`${sel} ${label} centre is off screen at ${Math.round(box.x)},${Math.round(box.y)}`);
    await page.evaluate(s => document.querySelector(s).click(), sel);
    return;
  }
  await page.mouse.click(box.x, box.y);
}

// Waits for a state the user can see, instead of assuming a fixed delay is
// enough. Keeps the suite honest when the machine is loaded by other specs.
async function waitFor(page, expr, label, timeout = 20000) {
  try {
    await page.waitForFunction(expr, null, { timeout, polling: 100 });
  } catch {
    throw new Error(`timed out after ${timeout}ms waiting for ${label}`);
  }
}
const LABEL = "document.getElementById('btnText').textContent.trim()";
const ALARM_LABEL = "document.getElementById('setAlarmBtn').textContent.trim()";
const waitStart = (p) => waitFor(p, `${LABEL} === 'Pause'`, 'the timer to start');
const waitPause = (p) => waitFor(p, `${LABEL} === 'Start'`, 'the timer to pause');
const waitTimerRing = (p) => waitFor(p, `${LABEL} === 'Stop'`, 'the timer to ring');
const waitAlarmRing = (p) => waitFor(p, `${ALARM_LABEL} === 'Stop'`, 'the alarm clock to ring');
const waitBothRing = (p) => waitFor(p, `${LABEL} === 'Stop' && ${ALARM_LABEL} === 'Stop'`, 'both rings');

async function setClockInput(page, hhmm) {
  await page.fill('#alarmTimeInput', hhmm);
  await page.evaluate(() => document.querySelector('#alarmTimeInput').dispatchEvent(new Event('change', { bubbles: true })));
}

async function armAlarm(page) {
  await page.click('#tabAlarm');
  const d = new Date(Date.now() + 60000);
  await setClockInput(page, `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
  await click(page, '#setAlarmBtn');
  await page.waitForTimeout(250);
}

// Fires the armed alarm ~1.2s from now without waiting for a minute boundary.
// The state reached is the one a user reaches; only the wait is shortened.
const nudgeAlarm = (page, ms = 1200) => page.evaluate(ms => {
  alarmTargetTimestamp = Date.now() + ms;
  alarmTotalSeconds = ms / 1000;
}, ms);

async function setTimer(page, seconds) {
  await click(page, '#display');
  await page.fill('#inS', String(seconds));
  await click(page, '#startBtn');
}

// ---------- measurement ----------
const MEASURE = () => {
  const ids = ['tabTimer', 'tabAlarm', 'soundSelect', 'previewBtn', 'volumeSlider',
    'sub5Btn', 'add5Btn', 'startBtn', 'resetBtn', 'setAlarmBtn', 'clearAlarmBtn',
    'alarmTimeInput', 'display', 'inH', 'inM', 'inS'];
  const box = (el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const onScreen = r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
    let top = null;
    if (cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight) {
      const e = document.elementFromPoint(cx, cy);
      top = e ? (el === e || el.contains(e) || e.contains(el) ? 'self' : (e.id || e.className || e.tagName)) : 'none';
    }
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), onScreen, top, visible: r.width > 0 && r.height > 0 };
  };
  const controls = [];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el) continue;
    const shown = el.offsetParent !== null || getComputedStyle(el).position === 'fixed';
    if (!shown) continue;
    controls.push({ id, ...box(el) });
  }
  const g = (id) => document.getElementById(id);
  const timerShown = !g('timerView').classList.contains('hidden');
  const display = document.getElementById('display');
  const group = document.getElementById('inputGroup');
  // Whichever number the user can read right now: the timer's countdown or its
  // editor, or the alarm view's clock.
  const readoutEl = timerShown
    ? (getComputedStyle(display).display === 'none' ? group : display)
    : g('clockDisplay');
  const circle = (timerShown ? document.querySelector('#timerView') : document.querySelector('#alarmView')).querySelector('.timer-circle');
  const cs = getComputedStyle(readoutEl);
  return {
    viewport: { w: innerWidth, h: innerHeight },
    doc: {
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
      bodyOverflow: getComputedStyle(document.body).overflow,
    },
    controls,
    readout: { ...box(readoutEl), text: readoutEl === display ? display.textContent : (readoutEl.id === 'inputGroup' ? 'editor' : readoutEl.textContent.trim()), isDisplay: readoutEl === display, color: cs.color, opacity: cs.opacity },
    status: { ...box(g('alarmStatus')), text: g('alarmStatus').textContent.trim() },
    circle: box(circle),
    main: (() => { const m = document.querySelector('.main-content'); return { clientW: m.clientWidth, scrollW: m.scrollWidth, clientH: m.clientHeight, scrollH: m.scrollHeight }; })(),
    labels: {
      start: g('btnText').textContent.trim(),
      icon: g('playIcon').innerHTML.includes('rect') ? 'stop' : (g('playIcon').innerHTML.includes('M6 19') ? 'pause' : 'play'),
      alarm: g('setAlarmBtn').textContent.trim(),
      status: g('alarmStatus').textContent.trim(),
      title: document.title,
      startRinging: g('startBtn').classList.contains('alarm-ringing'),
      alarmRinging: g('setAlarmBtn').classList.contains('alarm-ringing'),
      timerViewShown: !g('timerView').classList.contains('hidden'),
      alarmViewShown: !g('alarmView').classList.contains('hidden'),
    },
    audio: (() => {
      const el = window.__probe.last;
      const base = { plays: window.__probe.plays, rejects: window.__probe.rejects.slice() };
      if (!el) return { ...base, element: false };
      return {
        ...base,
        element: true,
        paused: el.paused,
        ct: +el.currentTime.toFixed(2),
        readyState: el.readyState,
        duration: Number.isFinite(el.duration) ? +el.duration.toFixed(2) : String(el.duration),
        error: el.error ? el.error.code : null,
        volume: el.volume,
        src: (el.currentSrc || el.src || '').slice(-24),
      };
    })(),
    wake: { ...window.__probe.lock, held: window.__probe.lock.requests - window.__probe.lock.releases },
  };
};

// ---------- state drivers ----------
const STATES = {
  idle: async () => {},
  'input-open': async (p) => { await click(p, '#display'); await p.waitForTimeout(200); },
  running: async (p) => { await setTimer(p, 8); await waitStart(p); await p.waitForTimeout(1200); },
  paused: async (p) => {
    await click(p, '.preset-btn[data-m="15"]');
    await click(p, '#startBtn');
    await waitStart(p);
    await p.waitForTimeout(600);
    await click(p, '#startBtn');
    await waitPause(p);
    await p.waitForTimeout(300);
  },
  ringing: async (p) => { await setTimer(p, 2); await waitTimerRing(p); await p.waitForTimeout(400); },
  'alarm-armed': async (p) => { await armAlarm(p); },
  'alarm-ringing': async (p) => { await armAlarm(p); await nudgeAlarm(p); await waitAlarmRing(p); await p.waitForTimeout(400); },
  'timer-ringing-alarm-tab': async (p) => {
    await setTimer(p, 2);
    await p.click('#tabAlarm');
    await waitTimerRing(p);
    await p.waitForTimeout(400);
  },
  'both-ringing': async (p) => {
    await armAlarm(p);
    await nudgeAlarm(p);
    await p.click('#tabTimer');
    await setTimer(p, 2);
    await waitBothRing(p);
    await p.waitForTimeout(400);
  },
  reloaded: async (p) => {
    await armAlarm(p);
    await p.click('#tabTimer');
    await click(p, '.preset-btn[data-m="15"]');
    await click(p, '#startBtn');
    await p.waitForTimeout(900);
    await p.reload();
    await p.waitForTimeout(700);
  },
};

// ---------- checks ----------
function violations(m, state) {
  const v = [];
  const { viewport, doc, controls, readout, circle, main, labels } = m;
  if (doc.scrollW > viewport.w + 0.5) v.push(`document overflows horizontally: scrollWidth ${doc.scrollW} > ${viewport.w}, body overflow:${doc.bodyOverflow}`);
  if (doc.scrollH > viewport.h + 0.5) v.push(`document overflows vertically: scrollHeight ${doc.scrollH} > ${viewport.h}`);
  if (main.scrollW > main.clientW + 0.5) v.push(`.main-content overflows: ${main.scrollW} > ${main.clientW}`);
  if (main.scrollH > main.clientH + 0.5) v.push(`.main-content overflows vertically: ${main.scrollH} > ${main.clientH}`);
  for (const c of controls) {
    if (!c.onScreen) v.push(`#${c.id} off screen: ${c.x},${c.y} ${c.w}x${c.h} in ${viewport.w}x${viewport.h}`);
    else if (c.top !== 'self') v.push(`#${c.id} not the top element at its centre (top: ${c.top})`);
  }
  if (!readout.onScreen) v.push(`readout off screen: ${readout.x},${readout.y} ${readout.w}x${readout.h}`);
  if (readout.w > circle.w + 0.5) v.push(`readout ${readout.w}px wider than its ring ${circle.w}px`);
  if (readout.isDisplay && readout.text && readout.w === 0) v.push('readout has text but no width');
  if (labels.alarmViewShown && (!m.status.onScreen || m.status.w === 0)) v.push(`alarm status off screen: ${m.status.x},${m.status.y} ${m.status.w}x${m.status.h} "${m.status.text}"`);
  if (readout.isDisplay && readout.opacity !== '1') v.push(`readout opacity ${readout.opacity}`);
  const contrast = contrastRatio(readout.color, 'rgb(11, 16, 25)');
  if (readout.isDisplay && contrast < 3) v.push(`readout contrast ${contrast.toFixed(2)}:1 on background`);

  // Label must match the state the user is in.
  const ringing = labels.startRinging || labels.alarmRinging;
  if ((state === 'ringing' || state === 'timer-ringing-alarm-tab')
    && !(labels.start === 'Stop' && labels.icon === 'stop' && labels.startRinging)) {
    v.push(`timer ringing but button reads "${labels.start}" / ${labels.icon} / ringing-class ${labels.startRinging}`);
  }
  if (state === 'alarm-ringing' && !(labels.alarm === 'Stop' && labels.alarmRinging && /RINGING/i.test(labels.status))) {
    v.push(`alarm ringing but button reads "${labels.alarm}" / class ${labels.alarmRinging} / status "${labels.status}"`);
  }
  if (state === 'alarm-armed' && !(labels.alarm === 'Cancel Alarm' && /Alarm set for/.test(labels.status))) {
    v.push(`alarm armed but button reads "${labels.alarm}" / status "${labels.status}"`);
  }
  if (state === 'idle' && labels.start !== 'Start') v.push(`idle but button reads "${labels.start}"`);
  if (state === 'running' && !(labels.start === 'Pause' && labels.icon === 'pause')) v.push(`running but button reads "${labels.start}" / ${labels.icon}`);
  if (state === 'paused' && labels.start !== 'Start') v.push(`paused but button reads "${labels.start}"`);
  if (ringing && !['ringing', 'both-ringing', 'alarm-ringing', 'timer-ringing-alarm-tab', 'reloaded'].includes(state)) {
    v.push('unexpected ring loop active');
  }
  return v;
}

function contrastRatio(fg, bg) {
  const parse = (s) => (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const L = (rgb) => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const a = L(parse(fg)), b = L(parse(bg));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// ---------- the state x viewport matrix ----------
test('surface matrix: every reachable state at 1280x800, 800x600, 390x844', async () => {
  fs.mkdirSync(SCREENS, { recursive: true });
  const browser = await launch();
  const rows = [];
  const failures = [];
  try {
    for (const [w, h] of VIEWPORTS) {
      for (const [state, drive] of Object.entries(STATES)) {
        const { ctx, page, logs } = await open(browser, w, h);
        let m;
        try {
          await drive(page);
          m = await page.evaluate(MEASURE);
        } finally {
          const shot = path.join(SCREENS, `surface-${state}-${w}x${h}.png`);
          await page.screenshot({ path: shot });
          if (m) {
            const v = violations(m, state);
            if (logs.length) v.push(`console: ${logs.join(' | ')}`);
            rows.push({ state, viewport: `${w}x${h}`, shot, labels: m.labels, audio: m.audio, readout: m.readout, status: m.status, doc: m.doc, controls: m.controls.map(c => `${c.id}${c.onScreen ? '' : '@OFFSCREEN'}${c.top === 'self' ? '' : '@' + c.top}`), violations: v });
            if (v.length) failures.push(`${state} @ ${w}x${h}: ${v.join('; ')}`);
          }
          await ctx.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(REPORT, JSON.stringify(rows, null, 2));
  assert.equal(failures.length, 0, `\n${failures.join('\n')}\nreport: ${REPORT}`);
});

// ---------- audio: online the alarm really plays ----------
test('online: the timer alarm actually plays, and Stop silences it for good', async () => {
  const browser = await launch();
  const { ctx, page, logs } = await open(browser, 1280, 800);
  try {
    await setTimer(page, 2);
    await waitTimerRing(page);
    await page.waitForTimeout(600);
    const ring = await page.evaluate(MEASURE);
    // Instrumentation: the media element resolved play() and is advancing.
    assert.equal(ring.audio.rejects.length, 0, `play() rejected online: ${ring.audio.rejects}`);
    assert.equal(ring.audio.readyState, 4, 'audio never loaded');
    assert.ok(ring.audio.duration > 0, `no decodable clip: ${ring.audio.duration}`);
    assert.equal(ring.audio.paused, false, 'alarm is silent while the UI says Time\'s Up');
    assert.ok(ring.audio.ct > 0, 'audio clock not advancing');
    const playsAtRing = ring.audio.plays;
    await page.waitForTimeout(5200); // the clip (flute.wav, ~4s) must finish before it repeats
    const again = await page.evaluate(MEASURE);
    assert.ok(again.audio.plays > playsAtRing, 'alarm loop did not repeat');
    assert.equal(again.labels.start, 'Stop', 'ringing timer has no Stop button');

    await click(page, '#startBtn', { force: true });
    await page.waitForTimeout(600);
    const stopped = await page.evaluate(MEASURE);
    assert.equal(stopped.audio.paused, true, 'audio kept playing after Stop');
    const frozen = stopped.audio.plays;
    await page.waitForTimeout(7000);
    const after = await page.evaluate(MEASURE);
    assert.equal(after.audio.plays, frozen, `ring restarted ${after.audio.plays - frozen} times after Stop`);
    assert.equal(after.audio.paused, true, 'audio restarted after Stop');
    assert.deepEqual(logs.filter(l => /Playback failed/.test(l)), [], 'playback errors online');
  } finally {
    await ctx.close();
    await browser.close();
  }
});

// ---------- audio: offline ----------
test('offline: UI must not claim ringing while the alarm is silent', async () => {
  const browser = await launch();
  const { ctx, page, logs } = await open(browser, 1280, 800, { offline: true });
  try {
    await setTimer(page, 2);
    await waitTimerRing(page);
    await page.waitForTimeout(600);
    const m = await page.evaluate(MEASURE);
    assert.equal(m.labels.start, 'Stop', 'timer never reached its ringing state');
    if (m.audio.paused && m.audio.rejects.length) {
      assert.fail(`silent alarm: play() rejected ${m.audio.rejects.join(',')}, media error ${m.audio.error}, readyState ${m.audio.readyState}, UI shows "${m.labels.start}" / ${m.labels.title}`);
    }
    assert.equal(m.audio.paused, false, 'alarm silent offline');
  } finally {
    fs.writeFileSync(path.join(SCREENS, 'offline-ringing-1280x800.json'), JSON.stringify(logs, null, 2));
    await ctx.close();
    await browser.close();
  }
});

// ---------- both alarms at once: stopping both must stop the sound ----------
test('both ringing: after both Stops the sound is gone and the UI agrees', async () => {
  const browser = await launch();
  const { ctx, page, logs } = await open(browser, 1280, 800);
  try {
    await armAlarm(page);
    await nudgeAlarm(page, 1000);
    await page.click('#tabTimer');
    await setTimer(page, 2);
    await waitBothRing(page);
    await page.waitForTimeout(400);
    const both = await page.evaluate(MEASURE);
    assert.equal(both.labels.start, 'Stop', 'timer not ringing');
    assert.equal(both.labels.alarm, 'Stop', 'alarm not ringing');
    assert.equal(both.audio.paused, false, 'both ringing but nothing plays');

    // Silence the alarm the user is looking at.
    await page.click('#tabAlarm');
    await click(page, '#setAlarmBtn', { force: true });
    await page.waitForTimeout(400);
    // Then silence the timer too.
    await page.click('#tabTimer');
    await click(page, '#startBtn', { force: true });
    await page.waitForTimeout(700);

    const stopped = await page.evaluate(MEASURE);
    assert.equal(stopped.labels.start, 'Start', 'timer still shows Stop after its own Stop');
    assert.equal(stopped.labels.startRinging, false, 'timer button still styled as ringing after its own Stop');
    const frozen = stopped.audio.plays;
    await page.waitForTimeout(7000);
    const after = await page.evaluate(MEASURE);
    assert.equal(after.audio.plays, frozen, `beep restarted ${after.audio.plays - frozen} times after both Stops (lastAt ${after.audio.ct})`);
    assert.equal(after.audio.paused, true, 'audio still playing after both Stops');
    assert.equal(after.labels.startRinging, false, 'timer button still styled as ringing');
    assert.equal(after.labels.alarmRinging, false, 'alarm button still styled as ringing');
    assert.deepEqual(logs.filter(l => /Playback failed/.test(l)), []);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

// ---------- a stopped ring must not leave a silent ringing UI ----------
test('silent-but-ringing: clearing one alarm must not leave the other claiming to ring', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  try {
    await armAlarm(page);
    await nudgeAlarm(page, 1000);
    await page.click('#tabTimer');
    await setTimer(page, 2);
    await waitBothRing(page);
    // Clear on the alarm tab kills the shared interval and the timer's sound.
    await page.click('#tabAlarm');
    await click(page, '#clearAlarmBtn', { force: true });
    await page.waitForTimeout(800);
    const s = await page.evaluate(MEASURE);
    if (s.labels.startRinging) {
      assert.equal(s.audio.paused, false, `timer still shows Stop/red but is silent (paused=${s.audio.paused}, plays=${s.audio.plays})`);
    }
    assert.equal(s.labels.alarmRinging, false, 'alarm button still styled as ringing after Clear');
  } finally {
    await ctx.close();
    await browser.close();
  }
});

// ---------- tabs and the time editor ----------
test('reset while the editor is open leaves a visible 00:00 countdown', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  try {
    await click(page, '#display');
    await page.fill('#inS', '30');
    await click(page, '#resetBtn');
    await page.waitForTimeout(300);
    const m = await page.evaluate(MEASURE);
    assert.equal(m.readout.isDisplay, true, `readout is still the editor (display:${m.readout.w}x${m.readout.h} text "${m.readout.text}"), countdown invisible after Reset`);
    assert.equal(m.readout.text, '00:00', `readout shows "${m.readout.text}" after Reset`);
    assert.equal(m.readout.onScreen, true, 'countdown not on screen after Reset');
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('tab switch while the editor is open leaves a usable timer view', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  try {
    await click(page, '#display');
    await page.fill('#inM', '5');
    await page.click('#tabAlarm');
    await page.waitForTimeout(200);
    await page.click('#tabTimer');
    await page.waitForTimeout(300);
    const m = await page.evaluate(MEASURE);
    assert.equal(m.readout.isDisplay, true, 'timer view came back with the editor still open and its countdown hidden');
    assert.equal(m.readout.text, '00:00', `readout shows "${m.readout.text}"`);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

// ---------- a ringing source must be stoppable from the view on screen ----------
test('the alarm firing from the Timer tab shows its Stop on screen, and it works', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  try {
    await armAlarm(page);
    await nudgeAlarm(page, 800);
    await page.click('#tabTimer');
    await waitAlarmRing(page);
    await page.waitForTimeout(400);
    const m = await page.evaluate(MEASURE);
    assert.equal(m.labels.alarmRinging, true, 'the alarm did not fire');
    assert.equal(m.labels.alarmViewShown, true, 'the alarm is ringing while the Alarm view is hidden');
    assert.equal(m.labels.timerViewShown, false, 'both views are showing');
    assert.equal(m.controls.find(c => c.id === 'setAlarmBtn')?.onScreen, true, 'the Stop button is off screen');
    assert.equal(m.controls.find(c => c.id === 'setAlarmBtn')?.top, 'self', 'the Stop button is covered');
    await click(page, '#setAlarmBtn', { force: true });
    await page.waitForTimeout(600);
    const s = await page.evaluate(MEASURE);
    assert.equal(s.labels.alarmRinging, false, 'Stop did not end the ring');
    assert.equal(s.audio.paused, true, 'audio kept playing after Stop');
    assert.equal(s.labels.title, 'Focus Timer & Alarm', `title still announces a ring: ${s.labels.title}`);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('the timer finishing on the Alarm tab shows its Stop on screen, and it works', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  try {
    await setTimer(page, 2);
    await page.click('#tabAlarm');
    await waitTimerRing(page);
    await page.waitForTimeout(400);
    const m = await page.evaluate(MEASURE);
    assert.equal(m.labels.startRinging, true, 'the timer did not ring');
    assert.equal(m.labels.timerViewShown, true, 'the timer is ringing while the Timer view is hidden');
    assert.equal(m.controls.find(c => c.id === 'startBtn')?.onScreen, true, 'the Stop button is off screen');
    assert.equal(m.controls.find(c => c.id === 'startBtn')?.top, 'self', 'the Stop button is covered');
    await click(page, '#startBtn', { force: true });
    await page.waitForTimeout(600);
    const s = await page.evaluate(MEASURE);
    assert.equal(s.labels.startRinging, false, 'Stop did not end the ring');
    assert.equal(s.audio.paused, true, 'audio kept playing after Stop');
  } finally {
    await ctx.close();
    await browser.close();
  }
});

// ---------- tabs keep the timer, wake lock follows the visible state ----------
test('switching tabs while the timer runs keeps the countdown', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  try {
    await click(page, '.preset-btn[data-m="15"]');
    await click(page, '#startBtn');
    await page.waitForTimeout(1300);
    const before = await page.evaluate(MEASURE);
    await page.click('#tabAlarm');
    await page.waitForTimeout(1400);
    await page.click('#tabTimer');
    await page.waitForTimeout(250);
    const after = await page.evaluate(MEASURE);
    assert.equal(after.labels.timerViewShown, true, 'timer view did not come back');
    assert.equal(after.readout.isDisplay, true, 'timer view came back with the editor open');
    assert.match(after.readout.text, /^1[45]:\d\d$/, `countdown broke across the tab switch: "${before.readout.text}" -> "${after.readout.text}"`);
    assert.equal(after.labels.start, 'Pause', 'timer stopped when the tab changed');
    const b = (s) => s.split(':').reduce((a, v, i) => a + Number(v) * [60, 1][i], 0);
    assert.ok(b(after.readout.text) < b(before.readout.text), `countdown froze at ${after.readout.text} during 1.6s on the alarm tab`);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test('the screen wake lock is held exactly while something needs it', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  const lock = () => page.evaluate(() => ({ ...window.__probe.lock, held: window.__probe.lock.requests - window.__probe.lock.releases, supported: 'wakeLock' in navigator }));
  try {
    const idle = await lock();
    assert.equal(idle.supported, true, 'this Chromium has no wakeLock API; the app must use its NoSleep fallback');
    assert.equal(idle.held, 0, `a lock is held while idle (${idle.requests} requested, ${idle.releases} released)`);

    await click(page, '.preset-btn[data-m="15"]');
    await click(page, '#startBtn');
    await page.waitForTimeout(700);
    const running = await lock();
    assert.ok(running.requests > 0, 'no wake lock requested while running');
    assert.ok(running.held > 0, 'running without a held wake lock: the screen can sleep mid-timer');

    await click(page, '#startBtn');
    await page.waitForTimeout(600);
    const paused = await lock();
    assert.equal(paused.held, 0, `the screen is still kept awake after Pause (${paused.requests} requested, ${paused.releases} released)`);

    await armAlarm(page);
    const armed = await lock();
    assert.ok(armed.held > 0, 'an armed alarm holds no wake lock: the alarm may never fire');

    await click(page, '#clearAlarmBtn');
    await page.waitForTimeout(600);
    const cleared = await lock();
    assert.equal(cleared.held, 0, `the screen is still kept awake after Clear (${cleared.requests} requested, ${cleared.releases} released)`);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

// ---------- the tab title is a label too ----------
test('the tab title never claims idle while a ring is still going', async () => {
  const browser = await launch();
  const { ctx, page } = await open(browser, 1280, 800);
  try {
    await armAlarm(page);
    await nudgeAlarm(page, 1000);
    await page.click('#tabTimer');
    await setTimer(page, 2);
    await waitBothRing(page);
    const both = await page.evaluate(MEASURE);
    assert.equal(both.labels.alarm, 'Stop', 'the alarm did not ring');
    // Silence only the alarm; the timer's ring is still going.
    await page.click('#tabAlarm');
    await click(page, '#setAlarmBtn', { force: true });
    await page.waitForTimeout(400);
    const s = await page.evaluate(MEASURE);
    if (s.labels.startRinging) {
      assert.notEqual(s.labels.title, 'Focus Timer & Alarm',
        'the tab title says the app is idle while the timer is still ringing');
    }
  } finally {
    await ctx.close();
    await browser.close();
  }
});
