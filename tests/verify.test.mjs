// Independent verification for the timer engine and the alarm clock.
// Written by the verifier from observed behaviour of the real page; every assertion below is
// something a user can see or hear. Each test names the defect it pins, and each one failed
// on the unfixed tree (git HEAD) for the reason in its comment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';

const IDLE_TITLE = 'Focus Timer & Alarm';

// The app announces a finished timer either by title or by turning its own button into Stop.
const ringing = (app, timeout = 10000) =>
  app.page.waitForFunction(
    () => document.title === "Time's Up!" ||
          document.querySelector('#btnText').textContent.trim() === 'Stop',
    null, { timeout }
  );

const alarmRinging = (app, timeout = 10000) =>
  app.page.waitForFunction(
    () => document.querySelector('#alarmStatus').textContent.trim() === 'ALARM RINGING!',
    null, { timeout }
  );

const plays = async (app) => (await app.sync()).audio.play.length;
// One element today, one per ring source after the model in #18: ask all of them.
const sounding = async (app) => (await app.audioState()).some((el) => !el.paused);
// An uncaught error in the page is a defect on its own: it means a handler threw mid-flow.
const assertNoPageErrors = async (app) => {
  await app.sync();
  assert.deepEqual(app.logs.errors.filter((e) => e.source === 'page'), [], 'no uncaught page error');
};
const buttonState = (app) => app.page.evaluate(() => {
  const b = document.querySelector('#startBtn');
  return {
    label: document.querySelector('#btnText').textContent.trim(),
    ringingClass: b.classList.contains('alarm-ringing'),
    title: document.title,
    display: document.querySelector('#display').textContent.trim(),
    shown: getComputedStyle(document.querySelector('#display')).display,
    inputActive: document.querySelector('#inputGroup').classList.contains('active')
  };
});

// ---------------------------------------------------------------------------
// Audio that does not depend on the network at ring time.
// HEAD: every SOUNDS entry is a remote mixkit.co wav (index.html:573-581) and playSound only
// console.error's the rejection (631-638), so with the network gone the UI says the timer is
// up while nothing is audible.
test('offline: a finished timer is audible', async () => {
  const app = await openApp({ offline: true, mediaSeconds: 5 });
  try {
    await app.setCountdown(5);
    await app.start();
    await ringing(app);

    // Give the ring a full loop (the app replays the clip every 3s) to get its audio going.
    await app.settle(1200);
    const logs = await app.sync();

    const playbackErrors = logs.errors.filter((e) => /playback|not supported|MEDIA_ERR/i.test(e.text));
    assert.deepEqual(playbackErrors, [], 'ringing must not log a failed play()');
    const els = await app.audioState();
    assert.ok(els.length > 0, 'an audio element exists');
    assert.ok(els.some((el) => el.paused === false),
      `some audio element must be playing while ringing: ${JSON.stringify(els.map((e) => ({ paused: e.paused, error: e.error, readyState: e.readyState })))}`);
    assert.ok(els.some((el) => el.readyState >= 2 && !el.error),
      `audio must have loadable media: ${JSON.stringify(els.map((e) => ({ error: e.error, readyState: e.readyState })))}`);
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------------------
// The countdown is only stranded when the time editor is left open.
// HEAD: resetTimer (981-989) and adjustTime (924-937) never undo display.style.display='none'
// (996) or isInputMode; switchTab (766-781) ignores both.
test('reset while editing brings the countdown back', async () => {
  const app = await openApp();
  try {
    await app.click('#display');
    let s = await buttonState(app);
    assert.equal(s.shown, 'none', 'precondition: the editor replaces the countdown');

    await app.reset();
    s = await buttonState(app);
    assert.equal(s.shown, 'block', 'countdown must be visible after Reset');
    assert.equal(s.inputActive, false, 'the time editor must be closed after Reset');
    assert.equal(s.display, '00:00', 'countdown must read 00:00 after Reset');
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});

test('tab round-trip while editing brings the countdown back', async () => {
  const app = await openApp();
  try {
    await app.click('#display');
    await app.click('#tabAlarm');
    await app.click('#tabTimer');
    const s = await buttonState(app);
    assert.equal(s.shown, 'block', 'countdown must be visible when returning to the timer view');
    assert.equal(s.inputActive, false, 'the time editor must be closed when returning to the timer view');
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------------------
// While the timer rings, the page must not go quiet about it.
// HEAD: adjustTime (924-937) runs in every state and updateDisplay (912-913) restores the idle
// title whenever !isRunning, so +5s during the ring rewrites document.title to the idle title
// and moves the frozen 00:00 to 00:05 while the ring continues.
test('+5s during the ring does not silence the ring announcement', async () => {
  const app = await openApp({ mediaSeconds: 5 });
  try {
    await app.setCountdown(5);
    await app.start();
    await ringing(app);
    const before = await buttonState(app);
    assert.equal(before.label, 'Stop', 'precondition: the button is in its ringing state');

    await app.click('#add5Btn');
    await app.settle(150);
    const after = await buttonState(app);

    if (after.label === 'Stop') {
      assert.notEqual(after.title, IDLE_TITLE,
        'a button that says Stop must not sit under the idle title');
    }
    assert.ok(after.label !== 'Stop' || after.display === before.display,
      `a ringing timer's display must not move (was ${before.display}, now ${after.display})`);
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------------------
// Two ringing sources at once. HEAD: startAlarmLoop (675) assigns the single activeAlarmLoop,
// so a second ring orphans the first interval; stopAlarmLoop (680-684) can only clear the last.
test('both alarms at once: after both Stops nothing rings again', async () => {
  const app = await openApp({ mediaSeconds: 5, clock: { time: '2026-05-05T23:58:00' } });
  try {
    await app.setCountdown(5);
    await app.start();
    await ringing(app);                                   // timer ring is live

    await app.click('#tabAlarm');
    await app.page.evaluate(() => { document.querySelector('#alarmTimeInput').value = '23:59'; });
    await app.click('#setAlarmBtn');
    await app.page.clock.fastForward(61000);              // the page clock reaches the alarm
    await alarmRinging(app);                              // both sources are ringing now
    await app.settle(400);

    // The ringing button pulses (index.html:368 animation: pulse 1s infinite), so Playwright's
    // stability check never passes: click it directly.
    await app.click('#setAlarmBtn', { force: true });      // Stop on the alarm clock
    await app.settle(400);
    const clockState = await app.page.evaluate(() => ({
      status: document.querySelector('#alarmStatus').textContent.trim(),
      btn: document.querySelector('#setAlarmBtn').textContent.trim(),
      title: document.title
    }));
    assert.equal(clockState.status, 'Alarm not set', 'the alarm clock must be reset by its own Stop');
    assert.equal(clockState.btn, 'Set Alarm');
    assert.notEqual(clockState.title, '⏰ Alarm Ringing!', 'the alarm title must be cleared by its own Stop');

    await app.click('#tabTimer');
    const timerStill = await buttonState(app);
    assert.equal(timerStill.label, 'Stop', 'the timer is still ringing and keeps its own Stop');

    await app.click('#startBtn', { force: true });         // Stop on the timer
    await app.settle(400);
    const afterBoth = await plays(app);
    await app.settle(3400);
    const finalPlays = await plays(app);
    assert.equal(finalPlays, afterBoth,
      `a ring survived both Stop buttons: play count kept rising ${afterBoth} -> ${finalPlays}`);
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------------------
// One subsystem must not silence the other while leaving its "ringing" claim on screen.
// HEAD: the preset handler (1044) routes through resetTimer -> stopAlarmLoop, which stops the
// audio but leaves isAlarmClockRinging true, #alarmStatus "ALARM RINGING!" and the Stop button.
test('preset while the alarm clock rings leaves no silent ringing claim', async () => {
  const app = await openApp({ mediaSeconds: 5, clock: { time: '2026-05-05T23:58:00' } });
  try {
    await app.click('#tabAlarm');
    await app.page.evaluate(() => { document.querySelector('#alarmTimeInput').value = '23:59'; });
    await app.click('#setAlarmBtn');
    await app.page.clock.fastForward(61000);
    await alarmRinging(app);
    await app.settle(300);

    await app.click('#tabTimer');
    await app.click('.preset-btn');
    await app.settle(3400);

    const claim = await app.page.evaluate(() => document.querySelector('#alarmStatus').textContent.trim());
    const audible = await sounding(app);
    assert.ok(!(claim === 'ALARM RINGING!' && !audible),
      'the alarm says ALARM RINGING! while it is silent');
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------------------
// The countdown must follow the wall clock, not the number of ticks that arrived.
// HEAD: `remainingSeconds--` per tick (index.html:1020-1025) with no deadline, so every tick
// the worker misses is a second added to the timer for good.
// The tick loss is imposed through the app's own worker protocol ('stop'/'start'), because a
// suspended worker cannot be produced in headless; what is asserted is the clock on screen.
test('countdown follows the wall clock when worker ticks go missing', async () => {
  const app = await openApp();
  try {
    await app.setCountdown(10);
    await app.start();
    await app.settle(1200);
    assert.equal(await app.display(), '00:09', 'precondition: the countdown started from 10s');

    await app.workerPost('stop');                 // 3.2s with no ticks, as a throttled worker does
    await app.settle(3200);
    assert.equal(await app.display(), '00:09', 'precondition: the display cannot move without ticks');
    await app.workerPost('start');
    await app.settle(1100);

    const left = await app.page.$eval('#display', (el) => el.textContent.trim());
    const secs = left.split(':').reduce((a, b) => a * 60 + Number(b), 0);
    assert.ok(secs <= 6, `${((1.2 + 3.2 + 1.1)).toFixed(1)}s really elapsed on a 10s timer, so at most ~6s can remain, but the display reads ${left}`);
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});

// ---------------------------------------------------------------------------
// An alarm set for the current minute must count down, not vanish.
test('alarm for the next minute arms with a countdown and a live progress ring', async () => {
  const app = await openApp({ clock: { time: '2026-05-05T23:58:00' } });
  try {
    await app.click('#tabAlarm');
    await app.page.evaluate(() => { document.querySelector('#alarmTimeInput').value = '23:59'; });
    await app.click('#setAlarmBtn');
    const state = await app.page.evaluate(() => ({
      status: document.querySelector('#alarmStatus').textContent.trim(),
      btn: document.querySelector('#setAlarmBtn').textContent.trim(),
      clock: document.querySelector('#clockDisplay').textContent.trim(),
      offset: parseFloat(document.querySelector('#alarmProgressRing').style.strokeDashoffset)
    }));
    assert.match(state.status, /Alarm set for 23:59/);
    assert.equal(state.btn, 'Cancel Alarm');
    assert.equal(state.clock, '01:00', 'the ring shows the time until the alarm');
    assert.ok(Number.isFinite(state.offset) && state.offset >= 0,
      `progress ring offset must be a real distance, got ${state.offset}`);
    await assertNoPageErrors(app);
  } finally { await app.close(); }
});
