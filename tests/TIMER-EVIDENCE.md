# Timer-engine evidence (harness)

App: `/home/bunkbail/antigravity-workspace/timer/index.html` @ `62008bd`, 1081 lines.
Spec: `tests/timer.test.mjs` (7 tests). Rig: `tests/lib/driver.mjs`, `tests/lib/wav.mjs`.

Run:

```
cd /home/bunkbail/antigravity-workspace/timer/tests && node --test --test-concurrency=1 timer.test.mjs
```

Result, two consecutive runs, identical: 5 fail (bugs), 2 pass (refutations), ~50s.

```
✖ countdown derives from ticks, so 3s of missing ticks is lost from the real clock (6035.791347ms)
✖ finishing waits for one extra tick, so a 5s countdown rings a second late (6335.607767ms)
✖ a main-thread jam across the end leaves an alarm that Stop cannot silence (11948.041402ms)
✖ the finished timer display is still editable while the alarm rings (6327.429261ms)
✖ +5s during the ring shows time the timer is not counting and wipes the ringing title (6380.29251ms)
✔ no double-speed ticks: pausing holds the time and resuming advances 1s per second (6353.567039ms)
✔ document.title follows idle, running, paused and finished (6565.774414ms)
ℹ tests 7
ℹ pass 2
ℹ fail 5
ℹ duration_ms 50172.832941
```

Verbatim assertion output (run 1):

```
test at timer.test.mjs:33:1
✖ countdown derives from ticks, so 3s of missing ticks is lost from the real clock (6035.791347ms)
  AssertionError [ERR_ASSERTION]: 5.4s of real time passed since Start, so 10s should be down to about 5s, but the display reads 00:08: 3.4s of elapsed time were lost for good because only ticks are counted

test at timer.test.mjs:67:1
✖ finishing waits for one extra tick, so a 5s countdown rings a second late (6335.607767ms)
  AssertionError [ERR_ASSERTION]: a 5s countdown rang 6044ms after Start: the display reaches 00:00 after five ticks but finishTimer() only runs on the sixth, so the last second is never counted and the alarm starts a full tick late

test at timer.test.mjs:84:1
✖ a main-thread jam across the end leaves an alarm that Stop cannot silence (11948.041402ms)
  AssertionError [ERR_ASSERTION]: after pressing Stop the alarm played 2 more time(s) within 3.4s (4 play calls by the time of the stop: one unlock plus one per repeated finishTimer; startAlarmLoop overwrites activeAlarmLoop without clearing the old interval, so Stop clears only the last one)

  2 !== 0

test at timer.test.mjs:112:1
✖ the finished timer display is still editable while the alarm rings (6327.429261ms)
  AssertionError [ERR_ASSERTION]: while the alarm rings the countdown display has class "timer-display editable" (no 'locked'), so it keeps the pointer cursor and the blue hover/scale affordance of an editable timer that can no longer be edited

test at timer.test.mjs:128:1
✖ +5s during the ring shows time the timer is not counting and wipes the ringing title (6380.29251ms)
  AssertionError [ERR_ASSERTION]: with the alarm ringing, +5s made the display read 00:05 while the button still reads "Stop", the alarm kept playing, and document.title became "Focus Timer & Alarm": either the finished timer keeps 00:00, or the countdown is really armed and the ring stops
```

## Confirmed bugs

### T1 - the countdown counts ticks, not elapsed time (index.html:520-531, 1020-1025)

`worker.onmessage` does `remainingSeconds--` once per `'tick'`. Nothing records a deadline, so a tick
that never arrives is never made up: 3s without ticks leaves the timer permanently 3s long.
Measured: 5.4s of real time after Start, display `00:08` (5 ticks' worth of decrements minus the 1 the
sanity check used up), i.e. 3.4s lost.
Root: no wall-clock anchor; `remainingSeconds` is a countdown of messages, not of time.

### T2 - finishing needs a sixth tick for a five second timer (index.html:1022-1023)

`if (remainingSeconds > 0) { remainingSeconds--; updateDisplay(); } else { finishTimer(); }` - the tick
that takes the countdown to 0 only sets it to 0. The ring starts on the next tick.
Measured: 5s countdown rang 6044ms after Start; the display reads 00:00 for that whole extra second
and `document.title` still says `(00:00) Focus`.

### T3 - repeated finishTimer() leaks ring intervals, so Stop cannot silence the alarm (index.html:672-678, 680-688, 939-949)

`startAlarmLoop` does `activeAlarmLoop = setInterval(...)` with no `clearInterval` of the previous id.
Any queued tick that finds the countdown at 0 runs `finishTimer()` again, and `stopAlarmLoop` can only
clear the last id it is holding.
Repro in the test: 8s synchronous jam on the main thread while a 5s countdown runs - the worker keeps
posting ticks, they queue, so three `finishTimer()` calls happen back to back (4 play calls = 1
unlock + 3 rings). Pressing Stop then leaves 2 intervals alive: 2 more `play()` calls in 3.4s.
A single, unjammed ring leaks nothing (measured delta 0), so the defect is exactly the missing guard
in `finishTimer` / `startAlarmLoop`.

### T4 - the finished display keeps its editable affordance while ringing (index.html:942-943)

`finishTimer` calls `updateDisplay()` before `startAlarmLoop()`, so `updateDisplay` still sees
`activeAlarmLoop === null` and applies `editable` instead of `locked`; nothing refreshes it afterwards.
Measured className while ringing: `timer-display editable`. (Clicking it is a no-op thanks to the
guard in `toggleInputMode`, but the pointer cursor and the blue hover/scale stay.)

### T5 - +5s/-5s during the ring fakes a countdown and wipes the ringing title (index.html:924-937, 912-913)

`adjustTime` mutates `remainingSeconds` while the alarm is ringing, and its `updateDisplay()` rewrites
`document.title` to `Focus Timer & Alarm` because `isRunning` is false and `isAlarmClockRinging` is
false for a *timer* ring. Measured after +5s while ringing: display `00:05`, button `Stop`, title
`Focus Timer & Alarm`, audio still playing.

## Refuted

- **Double-speed ticks / tick leak.** The worker overwrites `interval` on a second `'start'`
  (index.html:524) without clearing it, but no UI path posts `'start'` twice: `startTimer` returns
  early while `isRunning` (index.html:954) and every pause/reset posts `'stop'` first.
  `no double-speed ticks ...` passes: 10s -> paused at 00:08 -> frozen for 1.5s -> 00:06 after 2.1s
  of resumed running (2 ticks, not 4). Latent hazard only, no fix justified by evidence.
- **document.title state machine.** Idle/running/paused/ringing/stopped all correct
  (`document.title follows ...` passes). The only title defect is T5's.
- **Pause keeps counting.** Refuted: a paused countdown is frozen for 1.5s (same test).

## Notes on method

- `page.clock()` does **not** drive the app's Blob Worker: `install()` + `fastForward(3000)` +
  `runFor(2000)` produced 0 ticks and no movement (display stayed `00:10`), while 2.2s of real time
  produced exactly 2 ticks. All countdown assertions therefore use real 2-5s durations.
- Headless Chromium cannot be made hidden: `document.visibilityState` stays `visible` with a second
  page + `bringToFront`, and `Page.setWebLifecycleState('frozen')` leaves it `visible`. A frozen page
  also does **not** lose ticks - the queued ticks were delivered on unfreeze (3 ticks, display caught
  up 00:10 -> 00:07) - so background throttling cannot be exercised directly. T1 removes the ticks
  through the app's own worker protocol (`postMessage('stop')` / `'start'`), which is exactly what the
  environment does to a throttled or suspended worker and changes no app state.
- A ringing `#startBtn` pulses via CSS (`animation: pulse 1s infinite`, index.html:367) and therefore
  never becomes "stable" for Playwright: click it with `{ force: true }`.
