// Boot / offline specs for index.html (harness).
//
// What a file:// app must not need: the network. These tests measure whether it does,
// and what a stalled CDN costs the user before the fix.
//
// boot() values are performance.now(), i.e. milliseconds after navigation start, so they
// compare directly with the paint and navigation entries it also returns.
//
// Run: cd tests && node --test --test-concurrency=1 boot.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';

const SOUNDS = ['flute', 'alert_alarm', 'loud_alarm', 'fire_alarm', 'church_bell', 'emergency_alarm', 'rooster'];

async function open(t, options = {}) {
  // APP_PATH lets the same spec be pointed at an older tree for revert checks, e.g.
  //   APP_PATH=/tmp/head62008bd/index.html node --test --test-concurrency=1 boot.test.mjs
  const app = await openApp({ ...options, appPath: process.env.APP_PATH || null });
  t.after(() => app.close());
  return app;
}

test('a file:// app boots with zero non-local requests', async (t) => {
  const app = await open(t);
  await app.settle(200);
  const boot = await app.boot();

  const external = boot.resources.filter((r) => !/^(file|data|blob):/.test(r.name));
  assert.deepEqual(
    external.map((r) => r.name),
    [],
    `loading the app fetched ${external.length} remote resource(s) (${external
      .map((r) => `${r.name} in ${Math.round(r.duration)}ms`)
      .join(', ')}); a local file must open with no network at all`
  );
});

test('a blackholed CDN does not delay the countdown from appearing', async (t) => {
  // A stalled request, not a fast 404: the head script tag at index.html:10 is parser
  // blocking, so if the browser waits on it nothing after it renders.
  const app = await open(t, { stall: { host: 'richtr.github.io', delayMs: 5000 } });
  const boot = await app.boot();

  assert.ok(
    boot.displayVisibleAt !== null && boot.displayVisibleAt < 1500,
    `the countdown first became visible ${Math.round(boot.displayVisibleAt ?? -1)}ms after navigation start ` +
      `with the CDN host stalled for 5000ms (DOMContentLoaded at ${Math.round(boot.dcl ?? -1)}ms, paint ` +
      `${JSON.stringify(boot.paint)}): the app's own script waited for a third-party host it does not need`
  );
  assert.equal(app.logs.pageErrors.length, 0, 'a stalled third-party script must not throw into the page');
});

test('all seven alarm sounds resolve from disk', async (t) => {
  const app = await open(t);
  const problems = [];

  for (const value of SOUNDS) {
    await app.page.selectOption('#soundSelect', value);
    await app.page.click('#previewBtn');
    await app.settle(350);
    // One player per role (preview, timer ring, clock ring), so never assume element 0.
    const players = await app.audioState();
    const player = players.find((a) => a.src.endsWith(`/sounds/${value}.wav`) || a.src.endsWith(`sounds/${value}.wav`));
    if (!player) {
      problems.push(
        `${value}: no player loaded sounds/${value}.wav (loaded: ${players.map((a) => a.src.split('/').pop() || a.src).join(', ')})`
      );
    } else {
      if (player.error) problems.push(`${value}: media error code ${player.error.code} on ${player.src}`);
      if (player.readyState < 2) problems.push(`${value}: readyState ${player.readyState} on ${player.src}, not decodable`);
    }
    await app.page.click('#previewBtn');
    await app.settle(60);
  }

  assert.deepEqual(problems, [], `alarm sounds are not available without the network: ${problems.join('; ')}`);
});

test('with the network down, the NoSleep fallback is available from disk', async (t) => {
  // offline:true aborts every non-file:// request; wakeLock:'deny' forces the NoSleep path.
  const app = await open(t, { offline: true, wakeLock: 'deny' });
  await app.click('#add5Btn');
  await app.start();
  await app.settle(400);

  // What this can honestly prove: the library is present without the network and the app's
  // fallback path did not error. It cannot prove the screen actually stays awake - NoSleep
  // takes its own native branch when 'wakeLock' is in navigator, and the app logs
  // 'Wake Lock active (NoSleep fallback)' without awaiting enable() (index.html:723-731),
  // so that log line alone is a false green.
  const said = app.logs.console.map((c) => c.text);
  const noSleepLoaded = await app.page.evaluate(() => typeof NoSleep === 'function');
  const refused = said.some((text) => text.includes('Fallback enable failed'));
  const external = app.logs.requests.filter((r) => r.status === 'aborted(offline)');

  assert.ok(
    noSleepLoaded && !refused && external.length === 0,
    `with no network the app could not arm its screen-wake fallback: typeof NoSleep=${noSleepLoaded}, ` +
      `fallback failed=${refused}, external requests attempted=${external.length} ` +
      `(console: ${JSON.stringify(said)})`
  );
});

test('boot to a visible countdown stays under a second', async (t) => {
  const app = await open(t);
  const boot = await app.boot();

  assert.ok(boot.displayVisibleAt !== null, 'the countdown never became visible');
  assert.ok(
    boot.displayVisibleAt < 1000,
    `the countdown took ${Math.round(boot.displayVisibleAt)}ms to become visible`
  );
});
