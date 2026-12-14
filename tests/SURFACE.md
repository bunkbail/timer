# SURFACE ledger

What I check, how, and what is still broken. My area is everything the user sees
and hears: layout, the time editor, tabs, audio, wake lock. File under test is
`index.html` at the tree HEAD; nothing here edits it.

Suite: `tests/surface.test.mjs` (mine). Run `cd tests && npm test`, or alone with
`node --test --test-concurrency=1 surface.test.mjs`.
Screens: `/home/bunkbail/.gemini/antigravity/brain/107990ca-b882-4bcd-9313-29d0f4885dc7/screens/surface-<state>-<WxH>.png`
Machine-readable matrix: `surface-report.json` beside the screens.

Every verdict below is a number read from the live page (getBoundingClientRect,
computed style, `HTMLMediaElement` state, play() call count), not an eyeball
verdict on a PNG.

## How the matrix is driven

Nine states, each reached through the UI only (the one exception is the alarm
target timestamp, moved to ~1.2s ahead so a minute boundary is not waited for;
the state reached is the same one a user reaches):

| state | how |
| --- | --- |
| idle | load, timer tab |
| input-open | click the countdown |
| running | type 8s, Start |
| paused | 15 Min preset, Start, wait 1.2s, Pause |
| ringing | type 2s, Start, wait 4.6s |
| alarm-armed | Alarm tab, pick a time, Set Alarm |
| alarm-ringing | arm, then fire |
| both-ringing | arm + 2s timer, wait until both |
| reloaded | arm + start 15 min, reload |

Viewports: 1280x800, 800x600, 390x844, 10 states (the tenth is U9's mirror:
the timer ringing while the Alarm tab is shown). 30 screenshots, full window, no crops.

## Pass/fail per check

| check | baseline (62008bd) |
| --- | --- |
| every visible control fully on screen and topmost at its centre | FAIL at 390x844 in all 9 states, and in the alarm view at 800x600 |
| no document overflow (body is `overflow:hidden`, so overflow is unreachable, not scrollable) | FAIL: 644x844 at 390x844 (timer), 480x844 (alarm), 800x641 at 800x600 (alarm) |
| readout legible: on screen, inside its ring, contrast >= 3:1 | FAIL at 390x844 (countdown clipped in idle/paused/reloaded) |
| label and icon match the state (Start/play, Pause/pause, Stop/stop, Cancel Alarm, ALARM RINGING) | PASS in every state at 1280x800 and 800x600; at 390x844 the labels are right but some are off screen |
| alarm audible online | PASS, measured, see below |
| alarm audible offline | FAIL: `play()` rejects NotSupportedError, media error 4, UI says "Time's Up!" |
| Stop silences the ring for good (one alarm) | PASS |
| Stop silences the ring for good (both alarms) | FAIL: beeps continue with every control reading stopped |
| a stopped ring never leaves a silent "still ringing" UI | FAIL: Clear on the alarm tab stops the timer's beep and leaves its Stop button |
| a ringing alarm is stoppable from the tab on screen | FAIL: no visible Stop while the other tab is shown |
| reset while the editor is open restores the countdown | FAIL: countdown stays `display:none`, editor keeps the stale value |
| tab switch while the editor is open restores the countdown | FAIL: same, lower impact (values are still editable) |

## Baseline defects, measured

D1 (high) — the app is 644px wide at minimum and the body clips the overflow.
`.app-container` is `max-width:750px` with a fixed 110px sidebar and a fixed
360px ring; min-content is 644. At 390x844 the document scrollWidth is 644 while
`body{overflow:hidden}` (index.html:31) makes it unreachable. What is off screen
changes with the state because the container is centred while overflowing:

- idle/paused/reloaded: `#display` at x 272..452 (right 62px clipped), `#volumeSlider` at 439..519, `#add5Btn` at 562..624, `#resetBtn` at 382..505.
- running/ringing/both-ringing: the sidebar shifts to x = -94..-14, so **both tab buttons are off screen**; `#add5Btn` at 468..530, `#volumeSlider` at 345..425, `#resetBtn` centre at 345 (partly clipped).
- input-open: `#tabTimer`/`#tabAlarm` at x -12..68, `#inS` at 415..495, the editor group spans 205..496.
- alarm view: document 480 wide, `#clearAlarmBtn` 328..453, `#volumeSlider` 357..437.

D2 (med) — the alarm view is 41px taller than an 800x600 window.
`#alarmView` spans y 94..641, `#alarmStatus` sits at y 624..641, entirely below
the viewport, and `body{overflow:hidden}` means it cannot be scrolled to. Arming
an alarm at 800x600 therefore gives no visible "Alarm set for HH:MM" confirmation
(the button's "Cancel Alarm" is the only cue). The timer view fits at 800x600 with
0px to spare (presets bottom at 599). At 1280x800 both views fit.

Screenshot: /home/bunkbail/.gemini/antigravity/brain/107990ca-b882-4bcd-9313-29d0f4885dc7/screens/surface-alarm-armed-800x600.png | alarm armed: status line 41px below the window
Screenshot: /home/bunkbail/.gemini/antigravity/brain/107990ca-b882-4bcd-9313-29d0f4885dc7/screens/surface-running-390x844.png | running at pixel width: tabs off screen left, +5s off right
Screenshot: /home/bunkbail/.gemini/antigravity/brain/107990ca-b882-4bcd-9313-29d0f4885dc7/screens/surface-input-open-390x844.png | editor open: seconds field and tabs clipped
Screenshot: /home/bunkbail/.gemini/antigravity/brain/107990ca-b882-4bcd-9313-29d0f4885dc7/screens/surface-idle-390x844.png | idle at pixel width: countdown and volume slider clipped

D3 (high) — both alarms ringing, both stopped, still beeping. One module-level
`activeAlarmLoop` (588) is overwritten by the second `startAlarmLoop` (675). After
the user presses Stop on the alarm and Stop on the timer, every control reads
stopped, `activeAlarmLoop === null`, and `play()` is still called every 3s
(measured: play count 6 -> 8 over 7s, `paused:false`, `currentTime` 2.16).

D4 (med) — the cross-kill leaves a silent ring the UI still claims. With the timer
ringing, Clear on the alarm tab clears the shared interval: `paused:true`,
`activeAlarmLoop:null`, while `#startBtn` keeps `.alarm-ringing` and the label
"Stop".

D5 (med) — the alarm is silent offline while the UI claims it rings. All seven
sources are remote mixkit WAVs (573-581). Offline: `readyState 0`, media error 4
(MEDIA_ERR_SRC_NOT_SUPPORTED), `play()` rejects NotSupportedError, `paused:true`,
while `#btnText` reads "Stop" and the title says "Time's Up!".

D6 (med) — a ringing alarm cannot be stopped from the view on screen. Alarm rings
while the Timer tab is shown: visible buttons are Timer, Alarm, ▶, -5s, +5s, Start,
Reset, 15 Min, 24 Min, 30 Min, 1 Hour. Nothing silences it; the title carries the
news only in the browser tab strip.

D7 (med) — Reset while the editor is open leaves the countdown invisible. Click the
countdown, type 30s, Reset: `#display` stays `display:none`, `#inputGroup` stays
active with "30" in it, and Start then applies that stale 30s. The reset is not
visible and not effective.

D8 (low) — tab switch while the editor is open returns to the timer view with the
editor still open and the countdown hidden (same root as D7: only a successful
confirm closes the editor).

## Audio: what is measured vs what is implied

Headless Chromium has no audio output device, so nothing here claims a sound was
heard. What is measured online, at 1280x800, timer ring, with
`--autoplay-policy=user-gesture-required`:

- `play()` resolved (0 rejections), `readyState 4`, `duration 3.99s` decoded, `error:null`.
- `paused:false` and `currentTime` advancing (1.5s at 1.6s after the ring).
- the 3s loop re-fires: play count increments while it rings.
- after Stop: `paused:true`, play count frozen for 7s.

That is a real media element decoding and playing, not a UI-only claim. Audibility
on a device with speakers follows from it; it is not itself measured.

Offline, the same state: `play()` rejects twice (NotSupportedError), media error 4,
readyState 0, `paused:true`. Silent.

Wake lock, measured online: `navigator.wakeLock` exists, request resolves,
`sentinel.released === false` while running, armed, and ringing. No network
dependency on that path, so offline the native lock still holds; the NoSleep
fallback (which fetches a CDN script) is only reached when native is denied.

## Fix rounds

### wave 3 layout + input mode + U8/U9 — index.html md5 d523be7c

`node --test --test-concurrency=1 surface.test.mjs` → 12 tests, 12 pass, hash stable
before and after the 151s run. Matrix 30/30 clean.

| viewport | ring | countdown | document | notes |
| --- | --- | --- | --- | --- |
| 390x844 | 210.6px (was 360 fixed) | 88x40 at 35.1px | 390x844 exact | tabs at x0 (were -94 while running), editor 176x51 inside the ring |
| 800x600 | 312px | 180x82 | 800x600 exact | `#alarmStatus` y 564..581, was 624..641, outside the window |
| 1280x800 | 360px | 180x82 at 605,324 | 1280x800 exact | unchanged from the fixed-pixel layout: desktop did not move |

U1/U2 PASS (red at eb7e077), U8 PASS, U9 PASS (red at 14041bd8), U5/U6/U7 PASS
(11 violations on the pre-fluid tree). Offline audible, one wake lock per click and
none held after Pause/Clear all still green on the same hash.

(empty until the first [fix] lands)

## Fix rounds

### wave 3 layout + input mode + U8/U9 — index.html md5 d523be7c

`node --test --test-concurrency=1 surface.test.mjs` → 12 tests, 12 pass, hash stable
before and after the 151s run. Matrix 30/30 clean.

| viewport | ring | countdown | document | notes |
| --- | --- | --- | --- | --- |
| 390x844 | 210.6px (was 360 fixed) | 88x40 at 35.1px | 390x844 exact | tabs at x0 (were -94 while running), editor 176x51 inside the ring |
| 800x600 | 312px | 180x82 | 800x600 exact | `#alarmStatus` y 564..581, was 624..641, outside the window |
| 1280x800 | 360px | 180x82 at 605,324 | 1280x800 exact | unchanged from the fixed-pixel layout: desktop did not move |

U1/U2 PASS (red at eb7e077), U8 PASS, U9 PASS (red at 14041bd8), U5/U6/U7 PASS
(11 violations on the pre-fluid tree). Offline audible, one wake lock per click and
none held after Pause/Clear all still green on the same hash.

### #28 ring ownership (+ #31 title, #32 display effects) — index.html md5 eb7e077

Commands: `node --test --test-concurrency=1 surface.test.mjs`; revert check with
`SURFACE_APP=/tmp/base62008bd/index.html` (`git show HEAD:index.html`, md5 9dfedf2).

| test | base 62008bd | eb7e077 |
| --- | --- | --- |
| both ringing: after both Stops the sound is gone and the UI agrees | FAIL `beep restarted 2 times after both Stops` | PASS |
| silent-but-ringing: Clear on the alarm tab must not leave the timer claiming to ring | FAIL `Stop/red but silent (paused=true, plays=4)` | PASS |
| online: the timer alarm actually plays, and Stop silences it for good | FAIL | PASS |
| switching tabs while the timer runs keeps the countdown | PASS | PASS |
| the tab title never claims idle while a ring is still going | not run | PASS |
| the screen wake lock is held exactly while something needs it | FAIL | FAIL `2 requested, 1 released` after Pause (#21 BUG 4, wave 2) |
| offline: UI must not claim ringing while the alarm is silent | FAIL | FAIL (wave 2) |
| surface matrix (layout) | 11 violations | 11 violations (wave 3) |
| reset / tab switch with the editor open | FAIL | FAIL (wave 3) |

Honest render at 1280x800 after wave 1: running shows `00:28` in `.locked` with
Pause and title `(00:28) Focus`; timer ring shows `00:00` locked, Stop, `Time's Up!`;
both ringing shows two Stop buttons, both `.alarm-ringing`, title `⏰ Alarm Ringing!`.

### #37 vendored audio + #40 wake-lock single flight — md5 60e16b8 / 31d97d3

| test | before | after |
| --- | --- | --- |
| offline: UI must not claim ringing while the alarm is silent | FAIL `play() rejected NotSupportedError, media error 4, readyState 0` | PASS `readyState 4, duration 4.00s, currentTime` advancing, 0 rejections |
| the screen wake lock is held exactly while something needs it | FAIL `2 requested, 1 released` after Pause | PASS 1 request per Start, held 0 after Pause and after Clear |

Online audio still measures a real decode and play (`play()` resolved, readyState 4,
currentTime advancing, 3s loop re-firing), so the local files did not trade an
audible alarm for a silent one.

### wave 3 in progress

Green on the current tree: reset with the editor open, tab switch with the editor
open, and the alarm firing from the Timer tab (its view is shown, the Stop is
topmost at 217x49 and silences it).

Still red: the mirror case — the timer finishing while the Alarm tab is shown leaves
`#timerView.hidden` on, so `#startBtn` is 0x0 and the only on-screen control is the
alarm view's Clear, which no longer touches the timer's ring. Layout numbers were
still moving during that run, so the matrix is not judged.

## Final state x viewport matrix (md5 d523be7c, all 30 cells clean)

| state | 1280x800 | 800x600 | 390x844 |
| --- | --- | --- | --- |
| idle | ok | ok | ok |
| input-open | ok | ok | ok |
| running | ok | ok | ok |
| paused | ok | ok | ok |
| ringing | ok | ok | ok |
| alarm-armed | ok | ok | ok |
| alarm-ringing | ok | ok | ok |
| timer-ringing-alarm-tab (U9) | ok | ok | ok |
| both-ringing | ok | ok | ok |
| reloaded | ok | ok | ok |

"ok" = every visible control fully inside the window and topmost at its centre, no
document overflow, the readout on screen inside its ring with contrast >= 3:1, and
the labels matching the state.

## Rig note: waits are conditions, not sleeps (changed after #52)

Five states were originally reached with fixed sleeps sized for an idle machine.
Under a concurrent full `npm test` those can read a state that has not arrived yet
and report a UI defect for a slow machine. Every state now waits with
`waitForFunction` on the visible label (Pause / Stop / Cancel Alarm / both Stops),
20s ceiling, so a slow run either passes late or fails as `timed out ... waiting for
the timer to ring`. Two consecutive runs on d523be7c with md5 checked before and
after: 12/12 in 109.8s (started 04:35:39 UTC) and 12/12 in 109.6s (started 04:37:52
UTC), the first of them with another full-suite run live on the same file.
