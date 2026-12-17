// Ported timer features — executable browser spec.
//
// Every case drives the real page from file:// through tests/lib/driver.mjs and asserts
// only user-observable behaviour: visible controls, labels, displayed times, ring state,
// persisted preferences, layout geometry and audible playback. No app internals are read.
//
// Run: cd tests && node --test --test-concurrency=1 port.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';
import { buildWav } from './lib/wav.mjs';

const CLICK_TIMEOUT = 2500;
const DESKTOP = { width: 1280, height: 800 };
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 800, height: 600 },
  { width: 390, height: 844 }
];

async function open(t, options = {}) {
  const app = await openApp(options);
  t.after(() => app.close());
  return app;
}

const click = (app, selector, opts = {}) =>
  app.page.click(selector, { timeout: CLICK_TIMEOUT, ...opts });

const fill = (app, selector, value) =>
  app.page.fill(selector, value, { timeout: CLICK_TIMEOUT });

async function exists(page, selector) {
  return (await page.$(selector)) !== null;
}

// What the user can actually see of an element right now.
async function visible(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  }, selector);
}

// Wait until the element exists and is on screen.
function waitForVisible(page, selector, timeout = 5000) {
  return page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  }, selector, { timeout });
}

// Wait until some audio element is actually playing a decodable source.
function waitForAudible(page, timeout = 4000) {
  return page.waitForFunction(
    () => window.__instr.audioElements.some((el) => el.paused === false && !el.error),
    null,
    { timeout }
  );
}

// Open the hidden-by-default timer options panel via its public toggle.
async function openTimerOptions(app) {
  assert.equal(await exists(app.page, '#timerOptionsBtn'), true, 'timer view is missing #timerOptionsBtn');
  if (!(await visible(app.page, '#timerOptionsPanel'))) {
    await click(app, '#timerOptionsBtn');
    await app.settle(150);
  }
}

// Open the settings panel if the control lives inside it and is not currently on screen.
async function revealControl(app, selector) {
  if (await visible(app.page, selector)) return;
  if (await exists(app.page, '#settingsBtn')) {
    await click(app, '#settingsBtn');
    await app.settle(150);
  }
}

function toSeconds(text) {
  const parts = text.trim().split(':').map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n))) {
    throw new Error(`unparsable display text: ${JSON.stringify(text)}`);
  }
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

function parseStopwatch(text) {
  const m = /^(\d+):(\d{2})\.(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`unparsable stopwatch display: ${JSON.stringify(text)}`);
  return Number(m[1]) * 6000 + Number(m[2]) * 100 + Number(m[3]);
}

// Arm the countdown to `seconds` through the real time editor and start it.
async function startCustomTimer(app, seconds) {
  await click(app, '#display');
  await fill(app, '#inS', String(seconds));
  await click(app, '#startBtn');
}

function waitForRing(app, timeout = 15000) {
  return app.page.waitForFunction(() => document.title === "Time's Up!", null, { timeout });
}

const audible = (list) => list.find((el) => el.paused === false && !el.error) || null;
const broken = (list) => list.find((el) => el.error) || null;

const stateLine = (list) => JSON.stringify(list.map((el) => ({
  src: (el.src || '').split('/').slice(-2).join('/'),
  paused: el.paused,
  error: el.error ? el.error.code : null
})));

// ---------------------------------------------------------------------------
// Layout measurement helpers
// ---------------------------------------------------------------------------

async function measureCircle(page, viewSelector) {
  return page.evaluate((viewSel) => {
    const view = document.querySelector(viewSel);
    if (!view) return null;
    const csV = getComputedStyle(view);
    const viewVisible = csV.display !== 'none' && csV.visibility !== 'hidden';
    const circle = view.querySelector('.timer-circle');
    if (!circle) return { viewVisible, missing: true };
    const r = circle.getBoundingClientRect();
    return {
      viewVisible,
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      cx: (r.left + r.right) / 2,
      cy: (r.top + r.bottom) / 2
    };
  }, viewSelector);
}

// Tight visible text range of an element plus overflow/wrap signals.
async function measureText(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      text: el.textContent.trim(),
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      centerX: (r.left + r.right) / 2,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      elLeft: er.left,
      elRight: er.right,
      elWidth: er.width,
      fontSize: parseFloat(cs.fontSize),
      whiteSpace: cs.whiteSpace
    };
  }, selector);
}

// Button label fit: no internal scroll, no clipping, single line.
async function measureButton(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const tr = range.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      text: el.textContent.trim().replace(/\s+/g, ' '),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      trLeft: tr.left,
      trRight: tr.right,
      trTop: tr.top,
      trBottom: tr.bottom,
      trHeight: tr.height,
      fontSize: parseFloat(cs.fontSize),
      whiteSpace: cs.whiteSpace
    };
  }, selector);
}

function assertTextInsideInnerRing(measure, circle, label, minMargin = 0) {
  assert.ok(measure, `${label}: display element missing`);
  assert.ok(measure.width > 0 && measure.height > 0, `${label}: text has no visible box (${JSON.stringify(measure.text)})`);
  const innerDiameter = circle.width * 292 / 360;
  const innerLeft = circle.cx - innerDiameter / 2;
  const innerRight = circle.cx + innerDiameter / 2;
  const marginLeft = measure.left - innerLeft;
  const marginRight = innerRight - measure.right;
  assert.ok(
    marginLeft >= minMargin - 0.25 && marginRight >= minMargin - 0.25,
    `${label}: text "${measure.text}" (${measure.width.toFixed(1)}px wide) does not fit inside inner ring ` +
      `(${innerDiameter.toFixed(1)}px) with ${minMargin}px margin: left margin ${marginLeft.toFixed(1)}px, ` +
      `right margin ${marginRight.toFixed(1)}px at circle ${circle.width.toFixed(1)}px`
  );
  assert.ok(
    measure.left >= circle.left - 0.5 && measure.right <= circle.right + 0.5,
    `${label}: text "${measure.text}" extends outside the circle bounds`
  );
  assert.ok(
    measure.height <= measure.fontSize * 1.9,
    `${label}: text "${measure.text}" appears to wrap (height ${measure.height.toFixed(1)}px, font ${measure.fontSize}px)`
  );
  if (measure.clientWidth > 0) {
    assert.ok(
      measure.scrollWidth <= measure.clientWidth + 1,
      `${label}: text "${measure.text}" overflows horizontally (scrollWidth ${measure.scrollWidth} > clientWidth ${measure.clientWidth})`
    );
  }
}

function assertButtonFits(m, selector) {
  assert.ok(m, `${selector}: button missing`);
  assert.ok(m.text.length > 0, `${selector}: button has no label`);
  assert.ok(
    m.scrollWidth <= m.clientWidth + 1,
    `${selector} ("${m.text}") overflows horizontally: scrollWidth ${m.scrollWidth} > clientWidth ${m.clientWidth}`
  );
  assert.ok(
    m.scrollHeight <= m.clientHeight + 1,
    `${selector} ("${m.text}") overflows vertically: scrollHeight ${m.scrollHeight} > clientHeight ${m.clientHeight}`
  );
  assert.ok(
    m.trLeft >= m.left - 1 && m.trRight <= m.right + 1 && m.trTop >= m.top - 1 && m.trBottom <= m.bottom + 1,
    `${selector} ("${m.text}") label is clipped: text box ` +
      `[${m.trLeft.toFixed(1)},${m.trTop.toFixed(1)}]-[${m.trRight.toFixed(1)},${m.trBottom.toFixed(1)}] ` +
      `outside button [${m.left.toFixed(1)},${m.top.toFixed(1)}]-[${m.right.toFixed(1)},${m.bottom.toFixed(1)}]`
  );
  assert.ok(
    m.trHeight <= m.fontSize * 1.9,
    `${selector} ("${m.text}") label wraps (height ${m.trHeight.toFixed(1)}px, font ${m.fontSize}px)`
  );
}

// ---------------------------------------------------------------------------
// Sound catalog
// ---------------------------------------------------------------------------

test('sound catalog keeps the original 7 sounds and adds bells + xylophone, previewable offline', async (t) => {
  const app = await open(t, { offline: true, mediaSeconds: 5 });

  const values = await app.page.$$eval('#soundSelect option', (opts) => opts.map((o) => o.value));
  const original = ['flute', 'alert_alarm', 'loud_alarm', 'fire_alarm', 'church_bell', 'emergency_alarm', 'rooster'];
  for (const v of original) {
    assert.ok(values.includes(v), `original sound option "${v}" was removed; options: ${JSON.stringify(values)}`);
  }
  assert.ok(values.includes('bells'), `#soundSelect is missing the "bells" option; options: ${JSON.stringify(values)}`);
  assert.ok(values.includes('xylophone'), `#soundSelect is missing the "xylophone" option; options: ${JSON.stringify(values)}`);

  await app.page.selectOption('#soundSelect', 'bells', { timeout: CLICK_TIMEOUT });
  await click(app, '#previewBtn');
  await app.page.waitForTimeout(600);

  assert.equal(await app.text('#previewBtn'), '■', 'previewing bells offline should show the playing glyph ■');

  const state = await app.audioState();
  assert.equal(broken(state), null, `bells preview has no decodable source offline: ${stateLine(state)}`);
  const playing = audible(state);
  assert.ok(playing, `nothing is playing after previewing bells offline: ${stateLine(state)}`);
  assert.match(playing.src, /sounds\/bells\.mp3$/, `bells should play the local sounds/bells.mp3, got ${playing.src}`);
});

// ---------------------------------------------------------------------------
// Stopwatch
// ---------------------------------------------------------------------------

test('stopwatch starts, laps, pauses, resets and shows 00:00.00 at rest', async (t) => {
  const app = await open(t);

  await click(app, '#tabStopwatch');
  await app.settle(150);
  assert.equal(await visible(app.page, '#stopwatchView'), true, '#tabStopwatch should show #stopwatchView');
  assert.equal(await app.text('#stopwatchDisplay'), '00:00.00', 'stopwatch should start at 00:00.00');

  const lapRows = () => app.page.evaluate(() => {
    const root = document.getElementById('swLaps');
    if (!root) return -1;
    const tagged = root.querySelectorAll('tr, li, .lap-row, .lap, .lap-item');
    if (tagged.length) return tagged.length;
    return [...root.children].filter((c) => c.textContent.trim()).length;
  });

  await click(app, '#swStartBtn');
  assert.match(await app.text('#swStartBtn'), /Pause/i, 'starting the stopwatch should change the button label to Pause');

  await app.page.waitForTimeout(1250);
  const running = parseStopwatch(await app.text('#stopwatchDisplay'));
  assert.ok(running >= 70, `stopwatch should advance while running, display is ${await app.text('#stopwatchDisplay')}`);

  assert.equal(await lapRows(), 0, 'stopwatch should start with no lap rows');
  await click(app, '#swLapBtn');
  assert.ok(await lapRows() >= 1, 'clicking Lap should add a lap row under #swLaps');

  await click(app, '#swStartBtn'); // Pause
  await app.settle(100);
  const pausedAt = await app.text('#stopwatchDisplay');
  await app.page.waitForTimeout(650);
  assert.equal(await app.text('#stopwatchDisplay'), pausedAt, 'a paused stopwatch must hold its displayed time');

  await click(app, '#swResetBtn');
  assert.equal(await app.text('#stopwatchDisplay'), '00:00.00', 'Reset should put the stopwatch back to 00:00.00');
  assert.equal(await lapRows(), 0, 'Reset should clear the lap rows');
});

// ---------------------------------------------------------------------------
// Timer options
// ---------------------------------------------------------------------------

test('timer options panel exposes duration/until modes, datetime target and on-zero behavior', async (t) => {
  const app = await open(t);

  assert.equal(await exists(app.page, '#timerOptionsBtn'), true, 'timer view is missing #timerOptionsBtn');
  assert.equal(await visible(app.page, '#timerOptionsPanel'), false, '#timerOptionsPanel should be hidden by default');
  await openTimerOptions(app);
  assert.equal(await visible(app.page, '#timerOptionsPanel'), true, '#timerOptionsBtn should open #timerOptionsPanel');

  for (const sel of ['#timerModeDuration', '#timerModeUntil', '#untilDateTime', '#onZeroSelect']) {
    assert.equal(await exists(app.page, sel), true, `timer options panel is missing ${sel}`);
  }
  const onZero = await app.page.$$eval('#onZeroSelect option', (opts) => opts.map((o) => o.value));
  for (const v of ['stop', 'restart', 'countup']) {
    assert.ok(onZero.includes(v), `#onZeroSelect is missing the "${v}" option; options: ${JSON.stringify(onZero)}`);
  }

  const untilType = await app.page.$eval('#untilDateTime', (el) => el.type);
  assert.equal(untilType, 'datetime-local', '#untilDateTime should be a datetime-local input');
});

test('until mode counts down to a target 5s ahead and shows an overdue indicator after passing it', async (t) => {
  const app = await open(t, { clock: { time: new Date(2026, 0, 1, 9, 0, 0) } });

  await openTimerOptions(app);
  await click(app, '#timerModeUntil');
  await app.settle(100);

  await app.page.$eval('#untilDateTime', (el) => {
    el.value = '2026-01-01T09:00:05';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });

  await click(app, '#timerOptionsBtn'); // collapse so the timer controls are unobstructed
  await app.settle(100);
  await click(app, '#startBtn');
  await app.page.clock.runFor(1200);
  await app.settle(100);

  const remaining = toSeconds(await app.text('#display'));
  assert.ok(remaining > 0 && remaining < 5, `until mode should be counting down 5s ahead; display reads ${await app.text('#display')}`);

  await app.page.clock.runFor(6000);
  await app.page.waitForTimeout(1200); // allow a real worker tick to refresh the display

  const overdue = await app.page.evaluate(() => {
    const badge = document.getElementById('overdueBadge');
    let badgeVisible = false;
    if (badge) {
      const cs = getComputedStyle(badge);
      const r = badge.getBoundingClientRect();
      badgeVisible = cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }
    return { badgeVisible, display: document.getElementById('display').textContent.trim() };
  });

  assert.ok(
    overdue.badgeVisible || /^\+00:0\d$/.test(overdue.display),
    `after passing the until target the app should show #overdueBadge or a +00:0x display; ` +
      `badge visible=${overdue.badgeVisible}, display=${JSON.stringify(overdue.display)}`
  );
});

// ---------------------------------------------------------------------------
// Alarm extras
// ---------------------------------------------------------------------------

test('alarm extras: title, history chip, clock date, late notice, preview toggle and clear', async (t) => {
  const app = await open(t, { clock: { time: new Date(2026, 0, 1, 9, 0, 0) }, mediaSeconds: 5 });

  await click(app, '#tabAlarm');
  await app.settle(150);

  for (const sel of ['#alarmTitleInput', '#alarmTitleDisplay', '#alarmHistory', '#alarmLateNotice', '#clockDate']) {
    assert.equal(await exists(app.page, sel), true, `alarm view is missing ${sel}`);
  }
  assert.ok((await app.text('#clockDate')).length > 0, '#clockDate should show a date');

  await fill(app, '#alarmTimeInput', '09:05');
  await fill(app, '#alarmTitleInput', 'Wake up');
  await click(app, '#setAlarmBtn');
  await app.settle(150);

  assert.match(await app.text('#alarmStatus'), /Alarm set for 09:05/, 'alarmStatus should still read "Alarm set for HH:MM"');
  assert.match(await app.text('#alarmTitleDisplay'), /Wake up/, '#alarmTitleDisplay should show the alarm title');
  assert.ok((await app.page.$$('#alarmHistory .history-chip')).length >= 1, 'setting an alarm should add a .history-chip to #alarmHistory');

  // The global top #previewBtn is the only sound test control, including from the alarm view.
  const playsBefore = app.logs.audio.play.length;
  await click(app, '#previewBtn');
  await app.page.waitForTimeout(500);
  assert.ok(app.logs.audio.play.length > playsBefore || audible(await app.audioState()), '#previewBtn should start a sound preview');
  assert.ok(audible(await app.audioState()), 'the preview should be audible after the first click');
  assert.equal(await app.text('#previewBtn'), '■', '#previewBtn should show the playing glyph ■');

  await click(app, '#previewBtn');
  await app.page.waitForTimeout(400);
  assert.equal(audible(await app.audioState()), null, 'clicking #previewBtn again should stop the sound preview');
  assert.equal(await app.text('#previewBtn'), '▶', 'stopping the preview should reset #previewBtn to ▶');

  await click(app, '#clearAlarmBtn');
  await app.settle(150);
  assert.match(await app.text('#alarmStatus'), /not set/i, '#clearAlarmBtn should clear the armed alarm');
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test('settings panel opens, toggles theme, picks violet accent and closes', async (t) => {
  const app = await open(t, { viewport: DESKTOP });

  assert.equal(await exists(app.page, '#settingsBtn'), true, 'missing #settingsBtn');
  await click(app, '#settingsBtn');
  await app.settle(200);
  assert.equal(await visible(app.page, '#settingsPanel'), true, '#settingsBtn should open a visible #settingsPanel');

  for (const sel of ['#themeToggle', '#accentPicker', '#hour12Toggle', '#showSecondsToggle', '#showDateToggle', '#fullscreenBtn', '#settingsCloseBtn']) {
    assert.equal(await exists(app.page, sel), true, `settings panel is missing ${sel}`);
  }

  const theme = () => app.page.evaluate(() => document.documentElement.dataset.theme || null);
  await click(app, '#themeToggle');
  const first = await theme();
  assert.ok(first === 'dark' || first === 'light', `#themeToggle should set dataset.theme to dark or light, got ${JSON.stringify(first)}`);
  await click(app, '#themeToggle');
  const second = await theme();
  assert.ok(second === 'dark' || second === 'light', `second #themeToggle should leave dataset.theme dark or light, got ${JSON.stringify(second)}`);
  assert.notEqual(second, first, '#themeToggle should switch between dark and light');

  await click(app, '#accentPicker [data-accent="violet"]');
  assert.equal(
    await app.page.evaluate(() => document.documentElement.dataset.accent),
    'violet',
    'clicking [data-accent="violet"] should set documentElement.dataset.accent to violet'
  );

  await click(app, '#settingsCloseBtn');
  await app.settle(200);
  assert.equal(await visible(app.page, '#settingsPanel'), false, '#settingsCloseBtn should hide #settingsPanel');
});

test('theme and accent persist across reload and the closed panel causes no overflow at 390x844', async (t) => {
  const app = await open(t, { viewport: DESKTOP });

  await click(app, '#settingsBtn');
  await app.settle(150);

  // Leave the theme on a known value ('light') and the accent on violet.
  const theme = () => app.page.evaluate(() => document.documentElement.dataset.theme || null);
  for (let i = 0; i < 3; i++) {
    if ((await theme()) === 'light') break;
    await click(app, '#themeToggle');
  }
  assert.equal(await theme(), 'light', 'precondition: theme toggled to light');
  await click(app, '#accentPicker [data-accent="violet"]');

  await app.page.reload({ waitUntil: 'load' });
  await app.page.waitForFunction(() => !!document.getElementById('startBtn'), null, { timeout: 5000 });

  assert.equal(await theme(), 'light', 'theme should persist in localStorage across reload');
  assert.equal(
    await app.page.evaluate(() => document.documentElement.dataset.accent),
    'violet',
    'accent should persist in localStorage across reload'
  );

  await app.page.setViewportSize({ width: 390, height: 844 });
  await app.page.waitForTimeout(150);
  if (await exists(app.page, '#settingsBtn')) {
    await click(app, '#settingsBtn');
    await app.settle(150);
    await click(app, '#settingsCloseBtn');
    await app.settle(200);
  }
  assert.equal(
    await visible(app.page, '#settingsPanel'),
    false,
    'settings panel should be closed for the overflow check'
  );

  const overflow = await app.page.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    winW: innerWidth
  }));
  assert.ok(
    overflow.scrollW <= overflow.winW + 1,
    `closed settings panel leaves the page ${overflow.scrollW}px wide in a ${overflow.winW}px window`
  );
});

test('blocked autoplay recovery notice hides once Play sound resumes audio (timer and alarm)', async (t) => {
  const app = await open(t, { clock: { time: new Date(2026, 0, 1, 9, 0, 0) } });

  // Make every media play() reject with NotAllowedError until the test allows it.
  await app.page.evaluate(() => {
    const HME = HTMLMediaElement.prototype;
    const orig = HME.play;
    window.__blockPlay = true;
    window.__setBlockPlay = (blocked) => { window.__blockPlay = blocked; };
    HME.play = function () {
      if (window.__blockPlay) {
        return Promise.reject(new DOMException('blocked (test stub)', 'NotAllowedError'));
      }
      return orig.apply(this, arguments);
    };
  });

  // --- timer ---
  await startCustomTimer(app, 2);
  await app.page.clock.runFor(3000);
  await app.page.waitForFunction(() => document.title === "Time's Up!", null, { timeout: 8000 });

  await waitForVisible(app.page, '#ringBlockedMsg', 4000);
  assert.equal(await exists(app.page, '#ringPlaySoundBtn'), true, '#ringPlaySoundBtn should be offered when timer playback is blocked');

  await app.page.evaluate(() => window.__setBlockPlay(false));
  await click(app, '#ringPlaySoundBtn', { force: true });
  await waitForAudible(app.page, 4000);
  await app.settle(300);
  assert.equal(
    await visible(app.page, '#ringBlockedMsg'),
    false,
    'after Play sound resumes the timer audio, the blocked-autoplay notice should hide'
  );

  // Stop the timer ring before testing the alarm.
  await click(app, '#startBtn', { force: true });
  await app.settle(200);

  // --- alarm ---
  await click(app, '#tabAlarm');
  await app.settle(150);
  await app.page.evaluate(() => window.__setBlockPlay(true));
  await fill(app, '#alarmTimeInput', '09:01');
  await click(app, '#setAlarmBtn');
  assert.match(await app.text('#alarmStatus'), /Alarm set for 09:01/, 'precondition: alarm is armed');

  await app.page.clock.runFor(62000);
  await app.page.waitForFunction(
    () => document.getElementById('alarmStatus').textContent.trim() === 'ALARM RINGING!',
    null,
    { timeout: 5000 }
  );

  await waitForVisible(app.page, '#alarmBlockedNotice', 4000);
  assert.equal(await exists(app.page, '#alarmPlaySoundBtn'), true, '#alarmPlaySoundBtn should be offered when alarm playback is blocked');

  await app.page.evaluate(() => window.__setBlockPlay(false));
  await click(app, '#alarmPlaySoundBtn', { force: true });
  await waitForAudible(app.page, 4000);
  await app.settle(300);
  assert.equal(
    await visible(app.page, '#alarmBlockedNotice'),
    false,
    'after Play sound resumes the alarm audio, the blocked-autoplay notice should hide'
  );
  assert.equal(await app.text('#alarmStatus'), 'ALARM RINGING!', 'the alarm should still be ringing after playback resumes');
});

// ---------------------------------------------------------------------------
// Custom audio + loop toggle
// ---------------------------------------------------------------------------

test('custom audio input accepts a local file, exposes custom option, previews it and customAudioBtn exists', async (t) => {
  const app = await open(t, { offline: true, mediaSeconds: 5 });

  assert.equal(await exists(app.page, '#customAudioInput'), true, 'missing #customAudioInput');
  assert.equal(await exists(app.page, '#customAudioBtn'), true, 'missing #customAudioBtn');

  await app.page.setInputFiles('#customAudioInput', {
    name: 'my-tone.wav',
    mimeType: 'audio/wav',
    buffer: buildWav({ seconds: 1 })
  });
  await app.settle(400);

  await revealControl(app, '#soundSelect');
  const values = await app.page.$$eval('#soundSelect option', (opts) => opts.map((o) => o.value));
  assert.ok(values.includes('custom'), `#soundSelect should offer a "custom" option after choosing a file; options: ${JSON.stringify(values)}`);

  await app.page.selectOption('#soundSelect', 'custom', { timeout: CLICK_TIMEOUT });
  assert.equal(await app.page.inputValue('#soundSelect'), 'custom', 'selecting the custom option should stick');

  await revealControl(app, '#previewBtn');
  await click(app, '#previewBtn');
  await app.page.waitForTimeout(600);

  assert.equal(await app.text('#previewBtn'), '■', 'previewing the custom audio should show the playing glyph ■');
  const state = await app.audioState();
  assert.equal(broken(state), null, `custom audio preview failed to decode: ${stateLine(state)}`);
  assert.ok(audible(state), `nothing is playing while previewing the custom audio: ${stateLine(state)}`);
});

test('loop toggle exists, toggles and persists across reload', async (t) => {
  const app = await open(t, { viewport: DESKTOP });

  assert.equal(await exists(app.page, '#loopToggle'), true, 'missing #loopToggle');
  await revealControl(app, '#loopToggle');

  const loopState = () => app.page.$eval('#loopToggle', (el) => {
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return !!el.checked;
    if (el.getAttribute('aria-pressed') !== null) return el.getAttribute('aria-pressed') === 'true';
    if (el.getAttribute('aria-checked') !== null) return el.getAttribute('aria-checked') === 'true';
    if (el.dataset.state) return el.dataset.state === 'on' || el.dataset.state === 'true';
    if (el.classList.contains('active') || el.classList.contains('on')) return true;
    return /^(on|enabled|✓|✔|true)$/i.test(el.textContent.trim());
  });

  const before = await loopState();
  await click(app, '#loopToggle', { force: true });
  await app.settle(150);
  const after = await loopState();
  assert.notEqual(after, before, 'clicking #loopToggle should change its on/off state');

  await app.page.reload({ waitUntil: 'load' });
  await app.page.waitForFunction(() => !!document.getElementById('startBtn'), null, { timeout: 5000 });
  await revealControl(app, '#loopToggle');

  assert.equal(await loopState(), after, 'the loop toggle state should persist across reload via localStorage');
});

test('a ring longer than 3s plays its whole clip before repeating (Bells is 7.8s)', async (t) => {
  const app = await open(t);

  await revealControl(app, '#soundSelect');
  await app.page.selectOption('#soundSelect', 'bells', { timeout: CLICK_TIMEOUT });
  assert.equal(await app.page.inputValue('#soundSelect'), 'bells', 'precondition: Bells is selected');

  await startCustomTimer(app, 5);
  await app.page.waitForFunction(() => document.getElementById('btnText').textContent === 'Stop', null, { timeout: 15000 });
  await app.settle(500);

  const playsAtStart = await app.page.evaluate(() => window.__instr.audio.play.length);
  const before = await app.audioState();
  const activeBefore = before.find((el) => el.paused === false && !el.error);
  assert.ok(activeBefore, 'precondition: a clip is playing after the timer rings');

  // 3.4s in, the old 3s interval would have restarted the clip back at 0.
  await app.settle(3400);
  const mid = await app.audioState();
  const activeMid = mid.find((el) => el.paused === false && !el.error);
  assert.ok(activeMid, 'the ring went silent mid-clip');
  assert.ok(activeMid.currentTime > 3.2,
    `clip restarted or stalled before finishing: currentTime=${activeMid.currentTime.toFixed(2)}s (was ${activeBefore.currentTime.toFixed(2)}s at ring start)`);
  const playsMid = await app.page.evaluate(() => window.__instr.audio.play.length);
  assert.equal(playsMid, playsAtStart, `the ring was restarted mid-clip (${playsAtStart} -> ${playsMid} play() calls before the clip could finish)`);

  // Past the clip's end (7.8s) it should repeat on its own.
  await app.settle(5200);
  const later = await app.page.evaluate(() => window.__instr.audio.play.length);
  assert.ok(later > playsAtStart, 'the ring never looped after the clip finished');

  await click(app, '#startBtn', { force: true });
});

// ---------------------------------------------------------------------------
// Regression: clock alignment + stopwatch fit
// ---------------------------------------------------------------------------

test('timer, alarm and stopwatch clocks align and stopwatch text/buttons fit at 1280x800, 800x600 and 390x844', async (t) => {
  const app = await open(t, { viewport: DESKTOP });

  for (const vp of VIEWPORTS) {
    const tag = `${vp.width}x${vp.height}`;
    await app.page.setViewportSize(vp);
    await app.page.waitForTimeout(150);

    // --- Clock consistency across the three tabs ---
    await click(app, '#tabTimer');
    await app.settle(120);
    const timer = await measureCircle(app.page, '#timerView');
    assert.ok(timer && !timer.missing && timer.viewVisible, `${tag}: timer circle is not visible`);

    await click(app, '#tabAlarm');
    await app.settle(120);
    const alarm = await measureCircle(app.page, '#alarmView');
    assert.ok(alarm && !alarm.missing && alarm.viewVisible, `${tag}: alarm circle is not visible`);

    await click(app, '#tabStopwatch');
    await app.settle(120);
    const sw = await measureCircle(app.page, '#stopwatchView');
    assert.ok(sw && !sw.missing && sw.viewVisible, `${tag}: stopwatch circle is not visible`);

    for (const [name, m] of [['alarm', alarm], ['stopwatch', sw]]) {
      assert.ok(
        Math.abs(m.width - timer.width) <= 0.5 && Math.abs(m.height - timer.height) <= 0.5,
        `${tag}: ${name} circle size ${m.width.toFixed(2)}x${m.height.toFixed(2)} differs from timer ` +
          `${timer.width.toFixed(2)}x${timer.height.toFixed(2)} (must be within 0.5px)`
      );
      assert.ok(
        Math.abs(m.left - timer.left) <= 1 && Math.abs(m.top - timer.top) <= 1,
        `${tag}: ${name} circle position (${m.left.toFixed(2)}, ${m.top.toFixed(2)}) differs from timer ` +
          `(${timer.left.toFixed(2)}, ${timer.top.toFixed(2)}) (must be within 1px)`
      );
      assert.ok(
        Math.abs(m.cx - timer.cx) <= 1 && Math.abs(m.cy - timer.cy) <= 1,
        `${tag}: ${name} circle center (${m.cx.toFixed(2)}, ${m.cy.toFixed(2)}) differs from timer ` +
          `(${timer.cx.toFixed(2)}, ${timer.cy.toFixed(2)}) (must be within 1px)`
      );
    }

    // --- Stopwatch idle: text inside inner ring, labels fit ---
    let display = await measureText(app.page, '#stopwatchDisplay');
    assertTextInsideInnerRing(display, sw, `${tag} stopwatch idle`, 2);
    assertButtonFits(await measureButton(app.page, '#swStartBtn'), `${tag} #swStartBtn (Start)`);
    assertButtonFits(await measureButton(app.page, '#swLapBtn'), `${tag} #swLapBtn`);
    assertButtonFits(await measureButton(app.page, '#swResetBtn'), `${tag} #swResetBtn`);

    // --- Stopwatch running (#swStartBtn -> Pause) ---
    await click(app, '#swStartBtn');
    await app.page.waitForTimeout(250);
    assert.match(await app.text('#swStartBtn'), /Pause/i, `${tag}: running stopwatch should show Pause`);
    display = await measureText(app.page, '#stopwatchDisplay');
    assertTextInsideInnerRing(display, sw, `${tag} stopwatch running "${display.text}"`, 2);
    assertButtonFits(await measureButton(app.page, '#swStartBtn'), `${tag} #swStartBtn (Pause)`);
    assertButtonFits(await measureButton(app.page, '#swLapBtn'), `${tag} #swLapBtn (running)`);
    assertButtonFits(await measureButton(app.page, '#swResetBtn'), `${tag} #swResetBtn (running)`);

    // --- Stopwatch paused (#swStartBtn -> Resume) ---
    await click(app, '#swStartBtn');
    await app.settle(120);
    assert.match(await app.text('#swStartBtn'), /Resume/i, `${tag}: paused stopwatch should show Resume`);
    assertButtonFits(await measureButton(app.page, '#swStartBtn'), `${tag} #swStartBtn (Resume)`);

    await click(app, '#swResetBtn');
    await app.settle(120);
    assert.equal(await app.text('#stopwatchDisplay'), '00:00.00', `${tag}: reset should restore 00:00.00`);
  }
});

test('stopwatch display fits the inner ring for a >=10h elapsed value at all three viewports', async (t) => {
  const app = await open(t, { clock: { time: new Date(2026, 0, 1, 9, 0, 0) } });

  await click(app, '#tabStopwatch');
  await app.settle(150);
  await click(app, '#swStartBtn');
  // Jump to the longest realistic format: 10:00:00.xx (two-digit hours).
  await app.page.clock.fastForward(36000000 + 1234);
  await app.page.clock.runFor(120);
  await app.settle(80);

  const shown = await app.text('#stopwatchDisplay');
  assert.match(shown, /^10:00:0\d\.\d{2}$/, `expected a two-digit-hour stopwatch value, got ${JSON.stringify(shown)}`);

  for (const vp of VIEWPORTS) {
    const tag = `${vp.width}x${vp.height}`;
    await app.page.setViewportSize(vp);
    await app.page.waitForTimeout(150);
    const sw = await measureCircle(app.page, '#stopwatchView');
    const display = await measureText(app.page, '#stopwatchDisplay');
    assertTextInsideInnerRing(display, sw, `${tag} stopwatch long "${display.text}"`, 2);
  }
});

// ---------------------------------------------------------------------------
// Regression: 12-hour alarm clock centering
// ---------------------------------------------------------------------------

test('12-hour alarm clock text stays centered inside the ring with seconds/date toggles at desktop and mobile', async (t) => {
  const app = await open(t, { clock: { time: new Date(2026, 0, 1, 21, 40, 55) }, viewport: DESKTOP });

  const checkCentered = async (label, pattern) => {
    await app.settle(120);
    const clock = await measureText(app.page, '#clockDisplay');
    const circle = await measureCircle(app.page, '#alarmView');
    assert.ok(clock, `${label}: #clockDisplay missing`);
    assert.match(clock.text, pattern, `${label}: unexpected #clockDisplay text ${JSON.stringify(clock.text)}`);
    assertTextInsideInnerRing(clock, circle, label, 0);
    assert.ok(
      Math.abs(clock.centerX - circle.cx) <= 1,
      `${label}: #clockDisplay text "${clock.text}" horizontal center ${clock.centerX.toFixed(2)} differs from ` +
        `circle center ${circle.cx.toFixed(2)} by ${Math.abs(clock.centerX - circle.cx).toFixed(2)}px (must be <=1px)`
    );
  };

  // Enable 12-hour clock in settings.
  await click(app, '#settingsBtn');
  await app.settle(150);
  await click(app, '#hour12Toggle');
  await click(app, '#settingsCloseBtn');
  await app.settle(150);

  await click(app, '#tabAlarm');
  await app.settle(150);
  await checkCentered('desktop 12h with seconds', /9:40:5\d\s*PM/i);

  // Show seconds off, show date on.
  await click(app, '#settingsBtn');
  await app.settle(150);
  await click(app, '#showSecondsToggle');
  await click(app, '#showDateToggle');
  await click(app, '#settingsCloseBtn');
  await app.settle(200);
  assert.equal(await visible(app.page, '#clockDate'), true, 'showDate should make #clockDate visible');
  await checkCentered('desktop 12h no seconds + date', /9:40\s*PM/i);

  // Mobile: same state (no seconds + date), then seconds back on.
  await app.page.setViewportSize({ width: 390, height: 844 });
  await app.page.waitForTimeout(150);
  await checkCentered('390x844 12h no seconds + date', /9:40\s*PM/i);

  await click(app, '#settingsBtn');
  await app.settle(150);
  await click(app, '#showSecondsToggle');
  await click(app, '#settingsCloseBtn');
  await app.settle(200);
  await checkCentered('390x844 12h with seconds + date', /9:40:5\d\s*PM/i);
});

// ---------------------------------------------------------------------------
// Regression: mobile bottom navigation
// ---------------------------------------------------------------------------

test('mobile bottom navigation: horizontal bottom bar at 390x844, vertical left sidebar at 800x600', async (t) => {
  const app = await open(t, { viewport: { width: 390, height: 844 } });
  await app.settle(150);

  const mobile = await app.page.evaluate(() => {
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const sidebar = document.querySelector('.sidebar');
    const main = document.querySelector('.main-content');
    const tabs = ['#tabTimer', '#tabAlarm', '#tabStopwatch'].map((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { sel, missing: true };
      const r = rect(el);
      const cs = getComputedStyle(el);
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      return {
        sel,
        rect: r,
        visible: cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0 && r.width > 0 && r.height > 0,
        hit: !!hit && (hit === el || el.contains(hit))
      };
    });
    return {
      innerWidth,
      innerHeight,
      sidebar: sidebar ? rect(sidebar) : null,
      main: main ? rect(main) : null,
      tabs,
      docScrollW: document.documentElement.scrollWidth,
      docScrollH: document.documentElement.scrollHeight,
      mainScrollW: main ? main.scrollWidth : null,
      mainClientW: main ? main.clientWidth : null
    };
  });

  assert.ok(mobile.sidebar, 'missing .sidebar');
  assert.ok(mobile.main, 'missing .main-content');
  assert.ok(
    mobile.sidebar.width > mobile.sidebar.height,
    `390x844: .sidebar should be horizontal, got ${mobile.sidebar.width.toFixed(1)}x${mobile.sidebar.height.toFixed(1)}`
  );
  assert.ok(mobile.sidebar.width >= 300, `390x844: .sidebar width ${mobile.sidebar.width.toFixed(1)} should be >= 300px`);
  assert.ok(mobile.sidebar.height <= 140, `390x844: .sidebar height ${mobile.sidebar.height.toFixed(1)} should be <= 140px`);
  assert.ok(
    mobile.sidebar.top >= mobile.innerHeight - mobile.sidebar.height - 1,
    `390x844: .sidebar should sit at the bottom: top ${mobile.sidebar.top.toFixed(1)}, ` +
      `height ${mobile.sidebar.height.toFixed(1)}, viewport ${mobile.innerHeight}`
  );
  assert.ok(
    mobile.main.bottom <= mobile.sidebar.top + 1,
    `390x844: .main-content bottom ${mobile.main.bottom.toFixed(1)} overlaps .sidebar top ${mobile.sidebar.top.toFixed(1)}`
  );

  for (const tab of mobile.tabs) {
    assert.ok(!tab.missing, `390x844: missing ${tab.sel}`);
    assert.equal(tab.visible, true, `390x844: ${tab.sel} should be visible`);
    assert.equal(tab.hit, true, `390x844: ${tab.sel} should be clickable (not covered by another element)`);
    assert.ok(
      tab.rect.left >= -1 && tab.rect.right <= mobile.innerWidth + 1,
      `390x844: ${tab.sel} is outside the viewport horizontally: ${JSON.stringify(tab.rect)}`
    );
  }
  for (let i = 0; i < mobile.tabs.length; i++) {
    for (let j = i + 1; j < mobile.tabs.length; j++) {
      const a = mobile.tabs[i].rect;
      const b = mobile.tabs[j].rect;
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      assert.ok(
        overlapX <= 0.5 || overlapY <= 0.5,
        `390x844: ${mobile.tabs[i].sel} overlaps ${mobile.tabs[j].sel}: ` +
          `overlap ${overlapX.toFixed(1)}x${overlapY.toFixed(1)}`
      );
    }
  }

  assert.ok(
    mobile.docScrollW <= mobile.innerWidth + 1,
    `390x844: document scrollWidth ${mobile.docScrollW} overflows viewport ${mobile.innerWidth}`
  );
  assert.ok(
    mobile.mainScrollW <= mobile.mainClientW + 1,
    `390x844: .main-content scrollWidth ${mobile.mainScrollW} overflows clientWidth ${mobile.mainClientW}`
  );
  assert.ok(
    mobile.docScrollH <= mobile.innerHeight + 1,
    `390x844: document scrollHeight ${mobile.docScrollH} overflows viewport ${mobile.innerHeight}`
  );

  // The tabs actually switch views by click.
  await click(app, '#tabAlarm');
  await app.settle(120);
  assert.equal(await visible(app.page, '#alarmView'), true, '390x844: #tabAlarm should open #alarmView');
  await click(app, '#tabStopwatch');
  await app.settle(120);
  assert.equal(await visible(app.page, '#stopwatchView'), true, '390x844: #tabStopwatch should open #stopwatchView');
  await click(app, '#tabTimer');
  await app.settle(120);
  assert.equal(await visible(app.page, '#timerView'), true, '390x844: #tabTimer should open #timerView');

  // 800x600 stays a vertical left sidebar.
  await app.page.setViewportSize({ width: 800, height: 600 });
  await app.page.waitForTimeout(150);
  const desktop = await app.page.evaluate(() => {
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const sidebar = document.querySelector('.sidebar');
    const main = document.querySelector('.main-content');
    return {
      sidebar: sidebar ? rect(sidebar) : null,
      main: main ? rect(main) : null
    };
  });
  assert.ok(desktop.sidebar && desktop.main, '800x600: missing .sidebar or .main-content');
  assert.ok(
    desktop.sidebar.height > desktop.sidebar.width,
    `800x600: .sidebar should stay vertical, got ${desktop.sidebar.width.toFixed(1)}x${desktop.sidebar.height.toFixed(1)}`
  );
  assert.ok(
    desktop.sidebar.right <= desktop.main.left + 1,
    `800x600: .sidebar right ${desktop.sidebar.right.toFixed(1)} should be left of .main-content left ${desktop.main.left.toFixed(1)}`
  );
});

// ---------------------------------------------------------------------------
// Regression: removed bloat controls are gone
// ---------------------------------------------------------------------------

test('removed bloat controls are absent from the DOM', async (t) => {
  const app = await open(t);

  const removed = [
    '#testAlarmBtn',
    '#timerHistory',
    '#ringBanner',
    '#ringRestartBtn',
    '#ringDismissBtn',
    '#timerTitleInput',
    '#timerMessageToggle'
  ];
  for (const sel of removed) {
    const count = await app.page.evaluate((s) => document.querySelectorAll(s).length, sel);
    assert.equal(count, 0, `${sel} should be removed from the DOM, found ${count} element(s)`);
  }
});

// ---------------------------------------------------------------------------
// Regression: sidebar tab label fit across desktop and mobile viewports
// ---------------------------------------------------------------------------

async function measureSidebarTab(page, sel) {
  return page.evaluate((s) => {
    const btn = document.querySelector(s);
    if (!btn) return null;
    const span = btn.querySelector('span');
    if (!span) return null;
    const br = btn.getBoundingClientRect();
    const sr = span.getBoundingClientRect();
    const bcs = getComputedStyle(btn);
    const scs = getComputedStyle(span);
    const hit = document.elementFromPoint((br.left + br.right) / 2, (br.top + br.bottom) / 2);
    return {
      label: span.textContent.trim(),
      br: { left: br.left, right: br.right, top: br.top, bottom: br.bottom, width: br.width, height: br.height },
      sr: { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom, width: sr.width, height: sr.height },
      spanScrollW: span.scrollWidth,
      spanClientW: span.clientWidth,
      spanScrollH: span.scrollHeight,
      spanClientH: span.clientHeight,
      spanFontSize: parseFloat(scs.fontSize),
      spanTextOverflow: scs.textOverflow,
      btnVisible: bcs.display !== 'none' && bcs.visibility !== 'hidden' && Number(bcs.opacity) !== 0 && br.width > 0 && br.height > 0,
      hit: !!hit && (hit === btn || btn.contains(hit))
    };
  }, sel);
}

test('sidebar tab labels fit inside every tab on desktop and mobile', async (t) => {
  const app = await open(t, { viewport: DESKTOP });
  await app.settle(150);

  const tabs = [
    ['#tabTimer', 'Timer', '#timerView'],
    ['#tabAlarm', 'Alarm', '#alarmView'],
    ['#tabStopwatch', 'Stopwatch', '#stopwatchView']
  ];
  const viewports = [
    { width: 1280, height: 800 },
    { width: 800, height: 600 },
    { width: 390, height: 844 },
    { width: 360, height: 740 },
    { width: 320, height: 568 }
  ];
  const INSET = 2 - 0.25; // 2px minimum inset, with subpixel tolerance

  for (const vp of viewports) {
    const tag = `${vp.width}x${vp.height}`;
    const mobile = vp.width <= 640;
    await app.page.setViewportSize(vp);
    await app.page.waitForTimeout(120);

    const layout = await app.page.evaluate(() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const sidebar = document.querySelector('.sidebar');
      const main = document.querySelector('.main-content');
      return {
        innerWidth,
        innerHeight,
        sidebar: sidebar ? rect(sidebar) : null,
        main: main ? rect(main) : null,
        docScrollW: document.documentElement.scrollWidth,
        docScrollH: document.documentElement.scrollHeight
      };
    });

    assert.ok(layout.sidebar, `${tag}: missing .sidebar`);
    assert.ok(layout.main, `${tag}: missing .main-content`);

    if (mobile) {
      assert.ok(
        layout.sidebar.width > layout.sidebar.height,
        `${tag}: .sidebar should be horizontal on mobile, got ${layout.sidebar.width.toFixed(1)}x${layout.sidebar.height.toFixed(1)}`
      );
      assert.ok(
        layout.sidebar.top >= layout.innerHeight - layout.sidebar.height - 1,
        `${tag}: .sidebar should sit at the bottom: top ${layout.sidebar.top.toFixed(1)}, ` +
          `height ${layout.sidebar.height.toFixed(1)}, viewport ${layout.innerHeight}`
      );
      assert.ok(
        layout.main.bottom <= layout.sidebar.top + 1,
        `${tag}: .main-content bottom ${layout.main.bottom.toFixed(1)} overlaps .sidebar top ${layout.sidebar.top.toFixed(1)}`
      );
      assert.ok(
        layout.docScrollW <= layout.innerWidth + 1,
        `${tag}: document scrollWidth ${layout.docScrollW} overflows viewport ${layout.innerWidth}`
      );
      assert.ok(
        layout.docScrollH <= layout.innerHeight + 1,
        `${tag}: document scrollHeight ${layout.docScrollH} overflows viewport ${layout.innerHeight}`
      );
    } else {
      assert.ok(
        layout.sidebar.height > layout.sidebar.width,
        `${tag}: .sidebar should stay vertical on desktop, got ${layout.sidebar.width.toFixed(1)}x${layout.sidebar.height.toFixed(1)}`
      );
      assert.ok(
        layout.sidebar.right <= layout.main.left + 1,
        `${tag}: .sidebar right ${layout.sidebar.right.toFixed(1)} should be left of .main-content left ${layout.main.left.toFixed(1)}`
      );
    }

    const measures = [];
    for (const [sel, expectedLabel] of tabs) {
      const m = await measureSidebarTab(app.page, sel);
      assert.ok(m, `${tag}: missing ${sel} or its label span`);
      assert.equal(m.label, expectedLabel, `${tag}: ${sel} label should read ${JSON.stringify(expectedLabel)}`);
      assert.equal(m.btnVisible, true, `${tag}: ${sel} should be visible`);
      assert.equal(m.hit, true, `${tag}: ${sel} should be clickable (not covered by another element)`);
      assert.ok(
        m.sr.left - m.br.left >= INSET &&
          m.br.right - m.sr.right >= INSET &&
          m.sr.top - m.br.top >= INSET &&
          m.br.bottom - m.sr.bottom >= INSET,
        `${tag}: ${sel} label ${JSON.stringify(m.label)} inset must be >=2px on every side: ` +
          `left ${(m.sr.left - m.br.left).toFixed(1)}, right ${(m.br.right - m.sr.right).toFixed(1)}, ` +
          `top ${(m.sr.top - m.br.top).toFixed(1)}, bottom ${(m.br.bottom - m.sr.bottom).toFixed(1)} ` +
          `(button ${m.br.width.toFixed(1)}x${m.br.height.toFixed(1)}, label ${m.sr.width.toFixed(1)}x${m.sr.height.toFixed(1)})`
      );
      assert.ok(
        m.spanScrollW <= m.spanClientW + 1,
        `${tag}: ${sel} label ${JSON.stringify(m.label)} overflows horizontally: scrollWidth ${m.spanScrollW} > clientWidth ${m.spanClientW}`
      );
      assert.ok(
        m.spanScrollH <= m.spanClientH + 1,
        `${tag}: ${sel} label ${JSON.stringify(m.label)} overflows vertically: scrollHeight ${m.spanScrollH} > clientHeight ${m.spanClientH}`
      );
      assert.notEqual(
        m.spanTextOverflow,
        'ellipsis',
        `${tag}: ${sel} label ${JSON.stringify(m.label)} must not be truncated with ellipsis`
      );
      assert.ok(
        m.sr.height <= m.spanFontSize * 1.9,
        `${tag}: ${sel} label ${JSON.stringify(m.label)} appears to wrap (height ${m.sr.height.toFixed(1)}px, font ${m.spanFontSize}px)`
      );
      measures.push({ sel, m });
    }

    if (mobile) {
      const widths = measures.map(({ m }) => m.br.width);
      for (const { m } of measures) {
        assert.ok(
          Math.abs(m.br.width - widths[0]) <= 0.5,
          `${tag}: mobile tab widths should be equal within 0.5px: ${JSON.stringify(widths.map((w) => Number(w.toFixed(1))))}`
        );
      }
    }

    for (const [sel, , viewSel] of tabs) {
      await click(app, sel);
      await app.settle(100);
      assert.equal(await visible(app.page, viewSel), true, `${tag}: clicking ${sel} should show ${viewSel}`);
    }
  }
});
