// Ported timer features — executable browser spec (written before the port lands).
//
// Every case drives the real page from file:// through tests/lib/driver.mjs and asserts
// only user-observable behaviour: visible controls, labels, displayed times, ring state,
// persisted preferences and audible playback. No app internals are read.
//
// These specs are expected to FAIL on the pre-port app because the new controls do not
// exist yet. Missing controls use short timeouts so failures are fast.
//
// Run: cd tests && node --test --test-concurrency=1 port.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';
import { buildWav } from './lib/wav.mjs';

const CLICK_TIMEOUT = 2500;
const DESKTOP = { width: 1280, height: 800 };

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
// Timer extras
// ---------------------------------------------------------------------------

test('timer extras exist and a titled finish shows the ring banner with Tea, dismisses and offers Restart', async (t) => {
  const app = await open(t);

  // Controls the port adds to the timer view live in a hidden-by-default options panel.
  assert.equal(await exists(app.page, '#timerOptionsBtn'), true, 'timer view is missing #timerOptionsBtn');
  assert.equal(await visible(app.page, '#timerOptionsPanel'), false, '#timerOptionsPanel should be hidden by default');
  await openTimerOptions(app);
  assert.equal(await visible(app.page, '#timerOptionsPanel'), true, '#timerOptionsBtn should open #timerOptionsPanel');

  for (const sel of [
    '#timerModeDuration', '#timerModeUntil', '#untilDateTime',
    '#onZeroSelect', '#timerTitleInput', '#timerMessageToggle', '#timerHistory'
  ]) {
    assert.equal(await exists(app.page, sel), true, `timer view is missing ${sel}`);
  }
  const onZero = await app.page.$$eval('#onZeroSelect option', (opts) => opts.map((o) => o.value));
  for (const v of ['stop', 'restart', 'countup']) {
    assert.ok(onZero.includes(v), `#onZeroSelect is missing the "${v}" option; options: ${JSON.stringify(onZero)}`);
  }

  const untilType = await app.page.$eval('#untilDateTime', (el) => el.type);
  assert.equal(untilType, 'datetime-local', '#untilDateTime should be a datetime-local input');

  await fill(app, '#timerTitleInput', 'Tea');
  await click(app, '#timerOptionsBtn'); // collapse so the timer controls are unobstructed
  await app.settle(100);
  await startCustomTimer(app, 2);

  await waitForRing(app);

  assert.equal(await visible(app.page, '#ringBanner'), true, 'finishing the timer should show #ringBanner');
  assert.match(await app.text('#ringBannerTitle'), /Tea/, '#ringBannerTitle should show the timer title "Tea"');
  assert.equal(await app.title(), "Time's Up!", 'the existing "Time\'s Up!" tab title must be kept');
  assert.equal(await exists(app.page, '#ringRestartBtn'), true, '#ringRestartBtn should exist while ringing');

  await click(app, '#ringDismissBtn', { force: true });
  await app.settle(200);
  assert.equal(await visible(app.page, '#ringBanner'), false, '#ringDismissBtn should hide the ring banner');
  assert.notEqual(await app.title(), "Time's Up!", '#ringDismissBtn should stop the ring (tab title should leave Time\'s Up!)');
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

test('timer history keeps a clickable chip that restores the finished duration', async (t) => {
  const app = await open(t);

  await startCustomTimer(app, 2);
  await waitForRing(app);

  // End the ring through the existing Stop control, then Reset: a finished/reset run.
  await click(app, '#startBtn', { force: true });
  await app.settle(150);
  await click(app, '#resetBtn');
  await app.settle(150);

  const chips = await app.page.$$eval('#timerHistory .history-chip', (els) =>
    els.map((el) => ({ text: el.textContent.trim(), disabled: el.disabled === true }))
  );
  assert.ok(chips.length >= 1, 'a finished timer run should leave a .history-chip in #timerHistory');
  assert.ok(chips.some((c) => !c.disabled), 'the history chip should be clickable, not disabled');

  await app.page.click('#timerHistory .history-chip', { timeout: CLICK_TIMEOUT });
  await app.settle(150);

  assert.equal(toSeconds(await app.text('#display')), 2, 'clicking the history chip should restore the 2s duration on the timer');
});

// ---------------------------------------------------------------------------
// Alarm extras
// ---------------------------------------------------------------------------

test('alarm extras: title, history chip, clock date, late notice, preview toggle and clear', async (t) => {
  const app = await open(t, { clock: { time: new Date(2026, 0, 1, 9, 0, 0) } });

  await click(app, '#tabAlarm');
  await app.settle(150);

  for (const sel of ['#alarmTitleInput', '#alarmTitleDisplay', '#testAlarmBtn', '#alarmHistory', '#alarmLateNotice', '#clockDate']) {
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

  // Sound preview toggles on and off, sharing the preview state/glyph with #previewBtn.
  const playsBefore = app.logs.audio.play.length;
  await click(app, '#testAlarmBtn', { force: true });
  await app.page.waitForTimeout(450);
  assert.ok(app.logs.audio.play.length > playsBefore || audible(await app.audioState()), '#testAlarmBtn should start a sound preview');
  assert.ok(audible(await app.audioState()), 'the alarm preview should be audible after the first click');
  assert.equal(await app.text('#previewBtn'), '■', '#testAlarmBtn preview should share state with #previewBtn (glyph ■)');

  await click(app, '#testAlarmBtn', { force: true });
  await app.page.waitForTimeout(350);
  assert.equal(audible(await app.audioState()), null, 'clicking #testAlarmBtn again should stop the sound preview');
  assert.equal(await app.text('#previewBtn'), '▶', 'stopping the alarm preview should reset #previewBtn to ▶');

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
