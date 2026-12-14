// Audio engine + screen wake lock probes (audio-probe).
//
// Every test here drives the real page from file:// through the shared driver and
// asserts something the user can observe: whether sound is coming out, and whether
// the device is being kept awake. index.html:592 creates one detached Audio element
// shared by the preview, the timer alarm and the alarm clock, so `audioState()[0]`
// is the single channel to listen to.
//
// Failing today (unfixed index.html @ 62008bd):
//   - "timer finish: the alarm is audible with the network blocked"      -> silent (media error 4)
//   - "alarm clock: the alarm is audible with the network blocked"       -> silent (media error 4)
//   - "start: the preview button matches what is playing"               -> glyph '■' while paused
//   - "alarm arm offline: the NoSleep fallback is available without the network"  -> NoSleep undefined
//   - "start/pause: one Start click takes exactly one screen wake lock"  -> 2 requested, 1 orphaned
//   - "alarm clock arm then clear: ... one screen wake lock"             -> 2 requested, 1 orphaned

import test from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';

// index.html:592 creates one detached Audio element shared by the preview, the timer
// alarm and the alarm clock today; the fixer is splitting it into one player per role.
// So these helpers never assume a single element: "audible" is "some player is
// actually running a decodable source", which stays true through that refactor.

const stateLine = (list) => JSON.stringify(list.map((el) => ({
  src: (el.src || '').split('/').slice(-2).join('/'),
  paused: el.paused,
  currentTime: Number(el.currentTime.toFixed(2)),
  volume: el.volume,
  error: el.error ? el.error.code : null
})));

// The player the user can currently hear: running, with a source it could decode.
const audible = (list) => list.find((el) => el.paused === false && !el.error) || null;

const furthestPlayback = (list) => list.reduce((max, el) => Math.max(max, el.currentTime || 0), 0);

const firstBroken = (list) => list.find((el) => el.error) || null;

// The timer's own "Time's Up!" state: §display 00:00 and the primary button asking for Stop.
async function waitForTimerRing(app, timeout = 20000) {
  await app.page.waitForFunction(
    () => document.getElementById('display').textContent.trim() === '00:00' &&
          document.getElementById('btnText').textContent.trim() === 'Stop',
    null,
    { timeout }
  );
}

// ---------------------------------------------------------------------------
// A1: every alarm sound is a remote mixkit.co WAV (index.html:573-581) with no
// local source and no onerror path; playSound (631-638) only console.error's.
// With the network blocked both rings go silent while the UI celebrates.
// ---------------------------------------------------------------------------

test('timer finish: the alarm is audible with the network blocked', async () => {
  const app = await openApp({ offline: true, mediaSeconds: 5 });
  try {
    await app.setCountdown(5);
    await app.start();
    await waitForTimerRing(app);

    const first = await app.audioState();
    assert.equal(firstBroken(first), null, 'the ring has no playable source while the timer shows Time\'s Up!: ' + stateLine(first));
    assert.ok(audible(first), 'nothing is playing while the timer shows Time\'s Up!: ' + stateLine(first));

    await app.settle(400);
    const second = await app.audioState();
    assert.ok(furthestPlayback(second) > furthestPlayback(first),
      `the ring is not making progress: currentTime stayed at ${furthestPlayback(first)} -> ${furthestPlayback(second)}`);
  } finally {
    await app.close();
  }
});

test('alarm clock: the alarm is audible with the network blocked', async () => {
  const app = await openApp({ offline: true, mediaSeconds: 5, clock: { time: '2026-03-01T10:00:00' } });
  try {
    await app.click('#tabAlarm');
    await app.page.fill('#alarmTimeInput', '10:01');
    await app.click('#setAlarmBtn');
    assert.match(await app.text('#alarmStatus'), /Alarm set for 10:01/);

    // Page-side timers and Date are faked; the countdown's Blob-Worker ticks are not
    // affected, so this jumps only the alarm clock.
    await app.page.clock.fastForward(61000);
    await app.page.waitForFunction(
      () => document.getElementById('alarmStatus').textContent.trim() === 'ALARM RINGING!',
      null,
      { timeout: 5000 }
    );

    const first = await app.audioState();
    assert.equal(firstBroken(first), null, 'the ringing alarm clock has no playable source: ' + stateLine(first));
    assert.ok(audible(first), 'nothing is playing while the alarm clock says ALARM RINGING!: ' + stateLine(first));

    await app.settle(400);
    const second = await app.audioState();
    assert.ok(furthestPlayback(second) > furthestPlayback(first),
      `the ringing alarm clock is not making progress: currentTime stayed at ${furthestPlayback(first)} -> ${furthestPlayback(second)}`);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// A2: startTimer (index.html:956) calls unlockAudio (649-657), which mutes, plays
// and pauses the shared element on top of a running preview. Only stopAudio
// (640-647) resets isPreviewing / the button glyph, so the preview button keeps
// saying "playing" with nothing playing.
// ---------------------------------------------------------------------------

test('start: the preview button matches what is playing', async () => {
  const app = await openApp({ mediaSeconds: 8 });
  try {
    await app.setCountdown(30);
    await app.click('#previewBtn');
    await app.settle(250);
    const previewing = await app.audioState();
    assert.ok(audible(previewing), 'preview did not start, so this test proves nothing: ' + stateLine(previewing));
    assert.equal(await app.text('#previewBtn'), '■', 'preview button does not indicate the running preview');

    await app.start();
    await app.settle(400);
    const afterStart = await app.audioState();
    const glyph = await app.text('#previewBtn');
    const playing = !!audible(afterStart);
    const honest = playing ? glyph === '■' : glyph === '▶';
    assert.ok(honest,
      `after Start nothing is being previewed any more (${stateLine(afterStart)}) ` +
      `but the preview button still shows '${glyph}'`);
  } finally {
    await app.close();
  }
});

// Kept here so the file reads: rings, preview, NoSleep fallback, wake-lock leak. A denied or
// unsupported native wake lock falls back to NoSleep (index.html:723-731), but that
// fallback used to be reachable only by downloading richtr.github.io at arm time (line 10
// and the dynamic loader inside enableFallback). Offline it never loaded, the app warned
// to the console only, and the alarm still said "Alarm set" — on a phone the screen sleeps
// and the alarm never fires.
//
// Scope note, measured: NoSleep v0.12 itself prefers navigator.wakeLock when the property
// exists (lib/NoSleep.min.js, `enable` -> Q() ? navigator.wakeLock.request : video), so the
// driver's wakeLock:'deny' stub defeats NoSleep's own request too and no keep-awake can be
// produced by either path in this rig. What this test can prove, and what the vendoring
// fixes, is that the fallback library is present without the network.
test('alarm arm offline: the NoSleep fallback is available without the network', async () => {
  const app = await openApp({ offline: true, wakeLock: 'deny', mediaSeconds: 5 });
  try {
    await app.click('#tabAlarm');
    await app.page.fill('#alarmTimeInput', '23:59');
    await app.click('#setAlarmBtn');
    await app.settle(600);
    await app.sync();

    assert.match(await app.text('#alarmStatus'), /Alarm set for 23:59/, 'the alarm was not armed, so this test proves nothing');

    const state = await app.page.evaluate(() => ({
      hasClass: typeof NoSleep !== 'undefined',
      isClass: (() => { try { return typeof NoSleep === 'function'; } catch (e) { return false; } })()
    }));
    const warnings = app.logs.console.filter((c) => /Fallback enable failed/.test(c.text)).map((c) => c.text);
    const remote = app.logs.requests.filter((r) => /richtr\.github\.io/.test(r.url)).map((r) => r.url);

    assert.deepEqual(remote, [], 'the page still reaches out to the NoSleep CDN instead of loading it from disk: ' + JSON.stringify(remote));
    assert.equal(state.hasClass, true,
      'NoSleep is unavailable without the network, so the wake-lock fallback cannot be loaded at all' +
      ' (typeof NoSleep === \'undefined\'; console: ' + JSON.stringify(warnings) + ')');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Wake lock: acquireWakeLock (750-753) is async through requestWakeLock (714-748),
// which only records `sentinel` after the await at 721. The document click
// listener at 1072-1075 fires on the same click, sees `sentinel === null`, and
// requests a second lock. The first sentinel is never reachable again, so
// releaseWakeLock (755-763) can only ever release one of the two.
// User consequence: pressing Pause/Reset leaves the screen wake lock held, so the
// device never sleeps after the timer is stopped.
// ---------------------------------------------------------------------------

test('start/pause: one Start click takes exactly one screen wake lock and Pause releases it', async () => {
  const app = await openApp({ mediaSeconds: 5 });
  try {
    assert.equal(await app.wakeLockSupported(), true, 'this Chromium has no navigator.wakeLock, so the leak cannot be observed');

    await app.setCountdown(30);
    await app.start();
    await app.settle(300);
    await app.sync();

    const requests = app.logs.wakeLock.request.length;
    assert.equal(requests, 1, `one Start click requested ${requests} screen wake locks`);

    await app.start(); // Pause
    await app.settle(300);
    await app.sync();

    const held = app.logs.wakeLock.request.length - app.logs.wakeLock.sentinelRelease.length;
    assert.equal(held, 0, `after Pause the app still holds ${held} screen wake lock(s)` +
      ` (requested ${app.logs.wakeLock.request.length}, released ${app.logs.wakeLock.sentinelRelease.length})`);

    await app.reset();
    await app.settle(300);
    await app.sync();
    const heldAfterReset = app.logs.wakeLock.request.length - app.logs.wakeLock.sentinelRelease.length;
    assert.equal(heldAfterReset, 0, `after Reset the app still holds ${heldAfterReset} screen wake lock(s)`);
  } finally {
    await app.close();
  }
});

test('alarm clock arm then clear: one Set Alarm click takes exactly one screen wake lock and Clear releases it', async () => {
  const app = await openApp({ mediaSeconds: 5 });
  try {
    await app.click('#tabAlarm');
    await app.page.fill('#alarmTimeInput', '23:59');
    await app.click('#setAlarmBtn');
    await app.settle(300);
    await app.sync();

    const requests = app.logs.wakeLock.request.length;
    assert.equal(requests, 1, `arming one alarm requested ${requests} screen wake locks`);

    await app.click('#clearAlarmBtn');
    await app.settle(300);
    await app.sync();

    const held = app.logs.wakeLock.request.length - app.logs.wakeLock.sentinelRelease.length;
    assert.equal(held, 0, `after Clear the app still holds ${held} screen wake lock(s)` +
      ` (requested ${app.logs.wakeLock.request.length}, released ${app.logs.wakeLock.sentinelRelease.length})`);
  } finally {
    await app.close();
  }
});
