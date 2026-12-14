// Alarm-clock subsystem (index.html:792-899). Every case drives the real page from the
// user's side: fill the time input, click the buttons, let time pass. Nothing here reads
// app internals — the assertions are on what the user sees in the tab and hears.
//
// Two clocks: the page clock is installed so the alarm clock's own 1s loop (index.html:898)
// can be run forward to the minute the alarm is due; the timer's countdown runs on real
// 1000ms ticks from the Blob Worker, which page.clock cannot drive, so a short countdown is
// used to reach the end-of-timer ring in a few real seconds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';

const OPEN_AT = new Date(2026, 0, 1, 9, 0, 0);

const open = () => openApp({ clock: { time: OPEN_AT } });

// Stop buttons pulse with the .alarm-ringing animation, so skip the stability wait.
const press = (app, selector) => app.page.click(selector, { force: true });

const seen = (app) =>
  app.page.evaluate(() => ({
    title: document.title,
    status: document.getElementById('alarmStatus').textContent.trim().replace(/\s+/g, ' '),
    setButton: document.getElementById('setAlarmBtn').textContent.trim().replace(/\s+/g, ' '),
    timerButton: document.getElementById('btnText').textContent,
  }));

// How many times the app starts playback while `ms` of app time passes.
async function beepsIn(app, ms) {
  await app.sync();
  const before = app.logs.audio.play.length;
  await app.page.clock.runFor(ms);
  await app.sync();
  return app.logs.audio.play.length - before;
}

// Drive the timer to its end-of-timer ring with a 5s countdown (~5s of real time).
async function ringTimer(app) {
  await press(app, '#tabTimer');
  await app.setCountdown(5);
  await app.page.click('#startBtn');
  await app.page.waitForFunction(() => document.getElementById('btnText').textContent === 'Stop', null, {
    timeout: 15000,
  });
}

// Arm the alarm clock through the input, then run the clock past it.
async function ringAlarm(app, hhmm) {
  await press(app, '#tabAlarm');
  await app.page.fill('#alarmTimeInput', hhmm);
  await press(app, '#setAlarmBtn');
  await app.page.clock.runFor(130000);
}

test('stopping the ringing timer and the ringing alarm leaves nothing still beeping', async () => {
  // Both rings share one module-level timer id (index.html:588, overwritten at 675 by the
  // timer finish at 943 and by the alarm clock at 824). Stopping removes only the most
  // recent one, so the first interval survives with no control left that clears it.
  const app = await open();
  try {
    await ringTimer(app);
    await ringAlarm(app, '09:02');

    assert.equal((await seen(app)).status, 'ALARM RINGING!', 'the alarm clock should be ringing');
    assert.equal((await seen(app)).timerButton, 'Stop', 'the timer should be ringing');

    await press(app, '#setAlarmBtn'); // Stop the alarm clock
    await press(app, '#tabTimer');
    await press(app, '#startBtn'); // Stop the timer

    const after = await seen(app);
    assert.equal(after.status, 'Alarm not set', 'the alarm clock should be stopped');
    assert.equal(after.setButton, 'Set Alarm', 'the alarm button should offer to set again');
    assert.equal(after.timerButton, 'Start', 'the timer should be stopped');

    const beeps = await beepsIn(app, 10000);
    assert.equal(beeps, 0, `the app kept playing the alarm after both rings were stopped (${beeps} play() calls in the next 10s of app time)`);
  } finally {
    await app.close();
  }
});

test('Clear on the alarm tab does not silence the timer when its time is up', async () => {
  // clearAlarmClock (index.html:887) calls resetAlarmClock -> stopAlarmLoop, which clears
  // whichever ring is running, timer's included. With no alarm clock armed, Clear has
  // nothing of its own to clear.
  const app = await open();
  try {
    await ringTimer(app);
    assert.equal((await seen(app)).timerButton, 'Stop', 'the timer should be ringing');

    await press(app, '#tabAlarm');
    await press(app, '#clearAlarmBtn');

    const beeps = await beepsIn(app, 10000);
    assert.ok(beeps >= 2, `the timer's end-of-timer ring went silent after Clear was clicked on the alarm tab (${beeps} play() calls in the next 10s of app time, expected at least 2)`);
    assert.equal((await seen(app)).timerButton, 'Stop', 'the timer should still be ringing');
  } finally {
    await app.close();
  }
});

test('a preset does not silence an alarm clock that is ringing', async () => {
  // The preset handler (index.html:1044) calls resetTimer when any ring is active, and
  // resetTimer -> stopAlarmLoop (983) kills the alarm clock's own beep interval. Nothing
  // then resets isAlarmClockRinging, so the alarm is gone for good: the view still says
  // ALARM RINGING! and the button still says Stop, but no sound comes out.
  const app = await open();
  try {
    await ringAlarm(app, '09:02');
    assert.equal((await seen(app)).status, 'ALARM RINGING!', 'the alarm clock should be ringing');

    await press(app, '#tabTimer');
    await press(app, '.preset-btn[data-m="15"]');

    const beeps = await beepsIn(app, 10000);
    assert.ok(beeps >= 2, `the alarm clock went silent when an unrelated preset was clicked (${beeps} play() calls in the next 10s of app time, expected at least 2)`);
  } finally {
    await app.close();
  }
});

test('the tab title keeps saying the alarm is ringing while a timer counts down', async () => {
  // triggerAlarmClock writes "⏰ Alarm Ringing!" (index.html:826), but updateDisplay
  // rewrites the title with the countdown on every timer tick (912) and nothing restores
  // the alarm's title, so the alarm is unannounced in the tab a second later.
  const app = await open();
  try {
    await press(app, '#tabTimer');
    await press(app, '.preset-btn[data-m="30"]');
    await app.page.click('#startBtn');
    await app.page.waitForTimeout(1200);
    assert.match((await seen(app)).title, /Focus/, 'the timer should be counting down in the tab title');

    await ringAlarm(app, '09:02');
    await app.page.waitForTimeout(1500); // one real countdown tick refreshes the title

    const after = await seen(app);
    assert.equal(after.status, 'ALARM RINGING!', 'the alarm clock should still be ringing');
    assert.match(after.title, /Alarm Ringing/, `the tab title dropped the ringing alarm: "${after.title}"`);
  } finally {
    await app.close();
  }
});
