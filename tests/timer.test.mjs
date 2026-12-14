// Timer-engine specs for index.html @ 62008bd (the only file in this repo).
//
// All timings are real: page.clock() does not drive the app's Blob Worker, so the
// countdown ticks on real 1000ms worker timers (measured: clock.fastForward(3000)
// produced 0 ticks and no movement in the display). Durations stay short on purpose.
//
// A ringing button pulses with a CSS animation (index.html:367), which never becomes
// "stable" for Playwright, so clicking it needs { force: true }.
//
// Run: cd tests && npm test
// One spec: cd tests && node --test --test-concurrency=1 timer.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';

function toSeconds(text) {
  const parts = text.trim().split(':').map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n))) throw new Error(`unparsable display text: ${JSON.stringify(text)}`);
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

async function open(t) {
  const app = await openApp();
  t.after(() => app.close());
  return app;
}

function waitForRing(app, timeout = 15000) {
  return app.page.waitForFunction(() => document.title === "Time's Up!", null, { timeout });
}

test('countdown derives from ticks, so 3s of missing ticks is lost from the real clock', async (t) => {
  const app = await open(t);

  await app.setCountdown(10);
  assert.equal(await app.display(), '00:10');

  const startedAt = Date.now();
  await app.start();
  await app.page.waitForTimeout(1200);
  assert.equal(await app.display(), '00:09', 'sanity: the countdown is running before we take ticks away');

  // What a browser does to a background tab's worker, and what a laptop does when it
  // sleeps: the worker's 1000ms interval stops firing, so no 'tick' is posted. Headless
  // Chromium keeps visibilityState at 'visible', and freezing the whole page does not
  // cost ticks (a frozen page catches up on unfreeze), so the ticks are removed with the
  // worker's own protocol instead.
  await app.workerPost('stop');
  await app.page.waitForTimeout(3000);
  await app.workerPost('start');
  await app.page.waitForTimeout(1200);

  const elapsed = (Date.now() - startedAt) / 1000;
  const expected = 10 - elapsed;
  const remaining = toSeconds(await app.display());
  const lost = remaining - expected;

  assert.ok(
    Math.abs(lost) <= 1.5,
    `${elapsed.toFixed(1)}s of real time passed since Start, so 10s should be down to about ` +
      `${expected.toFixed(0)}s, but the display reads ${await app.display()}: ${lost.toFixed(1)}s of ` +
      `elapsed time were lost for good because only ticks are counted`
  );
});

test('finishing waits for one extra tick, so a 5s countdown rings a second late', async (t) => {
  const app = await open(t);

  await app.setCountdown(5);
  const startedAt = Date.now();
  await app.start();
  await waitForRing(app);
  const ringAfter = Date.now() - startedAt;

  assert.ok(
    ringAfter <= 5500,
    `a 5s countdown rang ${ringAfter}ms after Start: the display reaches 00:00 after five ticks ` +
      `but finishTimer() only runs on the sixth, so the last second is never counted and the ` +
      `alarm starts a full tick late`
  );
});

test('a main-thread jam across the end leaves an alarm that Stop cannot silence', async (t) => {
  const app = await open(t);

  await app.setCountdown(5);
  await app.start();
  await app.page.waitForTimeout(150);

  // 8s of synchronous work on the main thread: the worker thread keeps posting ticks, they
  // queue up, and every queued tick that finds the countdown at 0 runs finishTimer() again.
  await app.jam(8000);
  assert.equal(await app.text('#btnText'), 'Stop', 'the countdown should have finished during the jam');

  const playsFromRing = app.logs.audio.play.length;
  await app.click('#startBtn', { force: true }); // the ringing Start button reads "Stop"
  const playsAtStop = app.logs.audio.play.length;
  await app.page.waitForTimeout(3400);
  const leaked = app.logs.audio.play.length - playsAtStop;

  assert.equal(
    leaked,
    0,
    `after pressing Stop the alarm played ${leaked} more time(s) within 3.4s ` +
      `(${playsFromRing} play calls by the time of the stop: one unlock plus one per repeated ` +
      `finishTimer; startAlarmLoop overwrites activeAlarmLoop without clearing the old interval, ` +
      `so Stop clears only the last one)`
  );
});

test('the finished timer display is still editable while the alarm rings', async (t) => {
  const app = await open(t);

  await app.setCountdown(5);
  await app.start();
  await waitForRing(app);

  const className = await app.page.$eval('#display', (el) => el.className);
  assert.match(
    className,
    /\blocked\b/,
    `while the alarm rings the countdown display has class "${className}" (no 'locked'), so it keeps ` +
      `the pointer cursor and the blue hover/scale affordance of an editable timer that can no longer be edited`
  );
});

test('+5s during the ring shows time the timer is not counting and wipes the ringing title', async (t) => {
  const app = await open(t);

  await app.setCountdown(5);
  await app.start();
  await waitForRing(app);
  assert.equal(await app.display(), '00:00');

  await app.click('#add5Btn');
  const shown = await app.display();
  const button = await app.text('#btnText');
  const title = await app.title();
  const honest = shown === '00:00' || button === 'Start';

  assert.ok(
    honest,
    `with the alarm ringing, +5s made the display read ${shown} while the button still reads "${button}", ` +
      `the alarm kept playing, and document.title became "${title}": either the finished timer keeps 00:00, ` +
      `or the countdown is really armed and the ring stops`
  );
});

test('no double-speed ticks: pausing holds the time and resuming advances 1s per second', async (t) => {
  const app = await open(t);

  await app.setCountdown(10);
  await app.start();
  await app.page.waitForTimeout(2100);
  const running = toSeconds(await app.display());
  assert.ok(running <= 8, `2.1s of running should take 10s down to 8s or 9s, got ${running}`);

  await app.click('#startBtn'); // Pause
  const paused = await app.display();
  await app.page.waitForTimeout(1500);
  assert.equal(await app.display(), paused, 'a paused countdown must not keep counting down');

  await app.click('#startBtn'); // Resume
  await app.page.waitForTimeout(2100);
  const resumed = toSeconds(await app.display());

  assert.ok(
    toSeconds(paused) - resumed === 2,
    `resuming for 2.1s moved the countdown from ${paused} to ${await app.display()}: exactly two ticks ` +
      `are expected; more would mean a second interval leaked into the worker`
  );
});

test('document.title follows idle, running, paused and finished', async (t) => {
  const app = await open(t);

  assert.equal(await app.title(), 'Focus Timer & Alarm');
  await app.setCountdown(5);

  await app.start();
  await app.page.waitForTimeout(1100);
  assert.match(await app.title(), /^\(00:0\d\) Focus$/, 'a running countdown must be visible in the tab title');

  await app.click('#startBtn'); // Pause
  assert.equal(await app.title(), 'Focus Timer & Alarm', 'pausing must stop advertising a countdown');

  await app.click('#startBtn'); // Resume
  await waitForRing(app);
  assert.equal(await app.title(), "Time's Up!");

  await app.click('#startBtn', { force: true }); // Stop the ring
  assert.equal(await app.title(), 'Focus Timer & Alarm');
  assert.equal(await app.display(), '00:00');
});
