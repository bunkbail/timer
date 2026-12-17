// UI layer repros: time input, presets, tabs, layout.
// Every test drives the real page from file:// and asserts something a user can see.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './lib/driver.mjs';

const DESKTOP = { width: 1280, height: 800 };

// What the user can actually see of an element right now.
const seen = (page, selector) =>
  page.$eval(selector, (el) => {
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    return {
      display: cs.display,
      visibility: cs.visibility,
      boxCount: el.getClientRects().length,
      width: Math.round(box.width),
      height: Math.round(box.height),
      text: el.textContent.trim(),
      editorActive: document.getElementById('inputGroup').classList.contains('active')
    };
  });

// Geometry of a set of controls plus the document's own size.
const geometry = (page, selectors) =>
  page.evaluate((sels) => {
    const win = { w: innerWidth, h: innerHeight };
    const controls = {};
    for (const s of sels) {
      const el = document.querySelector(s);
      if (!el) { controls[s] = null; continue; }
      const b = el.getBoundingClientRect();
      controls[s] = {
        x: Math.round(b.x), y: Math.round(b.y),
        right: Math.round(b.right), bottom: Math.round(b.bottom),
        w: Math.round(b.width), h: Math.round(b.height)
      };
    }
    return {
      win,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
      bodyOverflow: getComputedStyle(document.body).overflow,
      controls
    };
  }, selectors);

const offscreen = (g) =>
  Object.entries(g.controls)
    .filter(([, b]) => b && (b.x < 0 || b.y < 0 || b.right > g.win.w || b.bottom > g.win.h))
    .map(([s, b]) => `${s} x=${b.x}..${b.right} y=${b.y}..${b.bottom} (window ${g.win.w}x${g.win.h})`);

test('Reset while the time editor is open puts the countdown back on screen', async () => {
  const app = await openApp({ viewport: DESKTOP });
  try {
    await app.click('#display');
    assert.equal((await seen(app.page, '#display')).editorActive, true, 'precondition: clicking the time opened the editor');

    await app.reset();

    const d = await seen(app.page, '#display');
    assert.notEqual(
      d.display, 'none',
      `after Reset the countdown is still hidden (display:${d.display}, ${d.boxCount} boxes) while the editor is ` +
        `${d.editorActive ? 'still open' : 'closed'}; the timer reads "${d.text}" nowhere on screen`
    );
    assert.equal(d.text, '00:00', 'after Reset the countdown should read 00:00');
    assert.equal(d.editorActive, false, 'after Reset the time editor should be closed, as it is after a preset click');
  } finally {
    await app.close();
  }
});

test('+5s while the time editor is open is visible in the countdown', async () => {
  const app = await openApp({ viewport: DESKTOP });
  try {
    await app.click('#display');
    await app.click('#add5Btn');

    const d = await seen(app.page, '#display');
    assert.notEqual(
      d.display, 'none',
      `+5s set the timer to "${d.text}" but the countdown is display:${d.display} (${d.boxCount} boxes), ` +
        'so tapping +5s while the editor is open changes nothing on screen'
    );
    assert.equal(d.text, '00:05', '+5s from empty should show 00:05');
  } finally {
    await app.close();
  }
});

test('Returning from the Alarm tab while editing still shows the countdown', async () => {
  const app = await openApp({ viewport: DESKTOP });
  try {
    await app.click('#display');
    await app.click('#tabAlarm');
    await app.settle(150);
    await app.click('#tabTimer');
    await app.settle(150);

    const d = await seen(app.page, '#display');
    assert.notEqual(
      d.display, 'none',
      `after Alarm and back the timer view shows no countdown: #display is display:${d.display} ` +
        `(${d.boxCount} boxes) and the editor is ${d.editorActive ? 'still open' : 'closed'}`
    );
    assert.equal(d.editorActive, false, 'a view switch should not leave the time editor open');
  } finally {
    await app.close();
  }
});

test('A preset clicked while the alarm clock rings does not leave a silent alarm claiming to ring', async () => {
  // Fixed page clock so the alarm can be armed for the next minute and fired without a real 60s wait.
  // The alarm clock's countdown is page-side (setInterval at index.html:898), so the fake clock drives it.
  const app = await openApp({ viewport: DESKTOP, clock: { time: new Date('2026-12-14T10:00:20') } });
  try {
    await app.click('#tabAlarm');
    await app.page.fill('#alarmTimeInput', '10:01');
    await app.click('#setAlarmBtn');
    assert.match(await app.text('#alarmStatus'), /Alarm set for 10:01/, 'precondition: the alarm is armed');

    await app.page.clock.fastForward(41_000); // 10:00:20 -> 10:01:01, alarm fires
    await app.settle(200);

    const ringing = await app.page.evaluate(() => ({
      btn: document.getElementById('setAlarmBtn').textContent.trim(),
      btnClass: document.getElementById('setAlarmBtn').className,
      status: document.getElementById('alarmStatus').textContent.trim(),
      title: document.title
    }));
    assert.equal(ringing.status, 'ALARM RINGING!', 'precondition: the alarm clock is ringing');

    await app.sync();
    const playsWhileRinging = app.logs.audio.play.length;
    await app.page.clock.fastForward(5_400); // proves the ring loop is live before the preset (clip is 5s in this rig)
    await app.sync();
    const playsAfterOneLoop = app.logs.audio.play.length;
    assert.ok(
      playsAfterOneLoop > playsWhileRinging,
      `precondition: a ringing alarm replays its sound (play calls ${playsWhileRinging} -> ${playsAfterOneLoop})`
    );

    // The user goes back to the timer and taps a preset while the alarm is ringing.
    await app.click('#tabTimer');
    await app.click('.preset-btn[data-m="15"]');
    await app.settle(200);

    const afterPreset = await app.page.evaluate(() => ({
      btn: document.getElementById('setAlarmBtn').textContent.trim(),
      btnClass: document.getElementById('setAlarmBtn').className,
      status: document.getElementById('alarmStatus').textContent.trim(),
      title: document.title
    }));
    await app.page.clock.fastForward(10_000);
    await app.sync();
    const playsAfterPreset = app.logs.audio.play.length;

    const saysRinging = /RINGING/i.test(afterPreset.status) || afterPreset.btn === 'Stop' || /Alarm Ringing/i.test(afterPreset.title);
    const beeped = playsAfterPreset > playsAfterOneLoop;
    assert.equal(
      saysRinging, beeped,
      `the preset left the alarm view and the sound disagreeing: setAlarmBtn="${afterPreset.btn}" ` +
        `(class="${afterPreset.btnClass}"), alarmStatus="${afterPreset.status}", document.title="${afterPreset.title}", ` +
        `but no sound has played in the 10 fake seconds since (play calls stayed at ${playsAfterOneLoop}); ` +
        'a ringing alarm must either keep beeping or be cleared back to Set Alarm'
    );
  } finally {
    await app.close();
  }
});

test('An alarm that fires while the Timer tab is showing puts its Stop on screen', async () => {
  // #36: the only visible cue used to be the tab title, with the Stop living on the other view.
  const app = await openApp({ viewport: DESKTOP, clock: { time: new Date('2026-12-14T10:00:20') } });
  try {
    await app.click('#tabAlarm');
    await app.page.fill('#alarmTimeInput', '10:01');
    await app.click('#setAlarmBtn');
    await app.click('#tabTimer'); // the user sits on the timer when the alarm goes off
    await app.page.clock.fastForward(41_000);
    await app.settle(200);

    const onScreen = await app.page.evaluate(() => {
      const btn = document.getElementById('setAlarmBtn');
      const b = btn.getBoundingClientRect();
      const cx = Math.round(b.x + b.width / 2);
      const cy = Math.round(b.y + b.height / 2);
      const box = b.width > 0 && b.height > 0;
      const top = box ? document.elementFromPoint(cx, cy) : null;
      return {
        win: { w: innerWidth, h: innerHeight },
        status: document.getElementById('alarmStatus').textContent.trim(),
        alarmViewHidden: document.getElementById('alarmView').classList.contains('hidden'),
        timerViewHidden: document.getElementById('timerView').classList.contains('hidden'),
        rect: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) },
        topmost: top ? top.id || top.className || top.tagName : null,
        reachable: !!top && (top === btn || btn.contains(top))
      };
    });

    assert.equal(
      onScreen.reachable, true,
      `the alarm fired (${onScreen.status}) but no Stop is on screen: #setAlarmBtn is ` +
        `${onScreen.rect.w}x${onScreen.rect.h} at x=${onScreen.rect.x},y=${onScreen.rect.y}, the topmost element ` +
        `at its centre is ${onScreen.topmost}, alarmView hidden=${onScreen.alarmViewHidden}, ` +
        `timerView hidden=${onScreen.timerViewHidden}`
    );
    assert.equal(onScreen.alarmViewHidden, false, 'a fired alarm should be showing the view that can stop it');
  } finally {
    await app.close();
  }
});

test('The hour field accepts exponent notation but the timer uses a truncated value', async () => {
  const app = await openApp({ viewport: DESKTOP });
  try {
    await app.click('#display');
    await app.page.fill('#inH', '1e3');
    const field = await app.page.$eval('#inH', (el) => ({ value: el.value, valueAsNumber: el.valueAsNumber }));
    assert.equal(field.valueAsNumber, 1000, `precondition: the browser accepts "1e3" as 1000 in a number input (it read ${field.valueAsNumber})`);

    await app.page.press('#inH', 'Enter');
    const d = await seen(app.page, '#display');

    // 1e3 hours = 1000 hours. Either use what the field says, or refuse the value -- do not silently
    // start a timer 1000x shorter than the number on screen.
    assert.notEqual(
      d.text, '1:00:00',
      `the HR field held "1e3" (=1000 hours, valueAsNumber ${field.valueAsNumber}) but the timer was set to ${d.text}`
    );
  } finally {
    await app.close();
  }
});

test('At 390px wide the timer view fits inside the window', async () => {
  const app = await openApp({ viewport: { width: 390, height: 844 } });
  try {
    const g = await geometry(app.page, [
      '#tabTimer', '#tabAlarm',
      '#soundSelect', '#previewBtn', '#volumeSlider',
      '#sub5Btn', '#add5Btn', '#display',
      '#startBtn', '#resetBtn',
      '.preset-btn[data-m="15"]', '.preset-btn[data-m="24"]',
      '.preset-btn[data-m="30"]', '.preset-btn[data-m="60"]'
    ]);

    const off = offscreen(g);
    assert.deepEqual(off, [], `controls outside a ${g.win.w}x${g.win.h} window:\n  ${off.join('\n  ')}`);

    const digits = g.controls['#display'];
    assert.equal(
      digits.right <= g.win.w, true,
      `the countdown digits run to x=${digits.right} in a ${g.win.w}px window, so the time is cut off mid-digit`
    );

    assert.equal(
      g.scrollW <= g.win.w, true,
      `the page is ${g.scrollW}px wide in a ${g.win.w}px window and body overflow is "${g.bodyOverflow}", ` +
        'so nothing past the right edge can be scrolled to'
    );
  } finally {
    await app.close();
  }
});

test('At 390px wide the alarm clock view fits inside the window', async () => {
  const app = await openApp({ viewport: { width: 390, height: 844 } });
  try {
    await app.click('#tabAlarm');
    await app.settle(150);
    const g = await geometry(app.page, [
      '#tabTimer', '#tabAlarm',
      '#clockDisplay', '#alarmTimeInput', '#setAlarmBtn', '#clearAlarmBtn', '#alarmStatus',
      '#volumeSlider'
    ]);
    const off = offscreen(g);
    assert.deepEqual(off, [], `alarm clock controls outside a ${g.win.w}x${g.win.h} window:\n  ${off.join('\n  ')}`);

    const clock = g.controls['#clockDisplay'];
    assert.equal(
      clock.right <= g.win.w, true,
      `the clock digits run to x=${clock.right} in a ${g.win.w}px window, so the time is cut off mid-digit`
    );
  } finally {
    await app.close();
  }
});

test('At 800x600 the alarm status line is inside the window', async () => {
  const app = await openApp({ viewport: { width: 800, height: 600 } });
  try {
    await app.click('#tabAlarm');
    await app.settle(150);
    const g = await geometry(app.page, ['#clockDisplay', '#alarmTimeInput', '#setAlarmBtn', '#clearAlarmBtn', '#alarmStatus']);
    const status = g.controls['#alarmStatus'];
    assert.equal(
      status.bottom <= g.win.h, true,
      `#alarmStatus sits at y=${status.y}..${status.bottom} in a ${g.win.h}px-tall window ` +
        `(document is ${g.scrollH}px tall, body overflow "${g.bodyOverflow}"), so the alarm's ` +
        `"${(await app.text('#alarmStatus'))}" message is below the bottom edge`
    );
  } finally {
    await app.close();
  }
});
