# VERIFICATION LEDGER — timer engine & alarm clock

Independent verifier. I did not write the app or the probe tests. Every claim below
came from driving the real page, and each entry names the run that produced it.

Two rigs, deliberately separate:

- **V-rig** (mine, dependency-free): `~/.gemini/antigravity/brain/ed1e5833-.../scratch/cdp.mjs`.
  Chrome for Testing headless over raw CDP (Node's built-in WebSocket), Fetch-domain stubs
  for `assets.mixkit.co` (0.5s wav) and `richtr.github.io` (NoSleep class), plus a
  record-only init script that hooks `Audio.prototype.play/pause`, `Worker.prototype.postMessage`
  and `navigator.wakeLock.request`. No playwright, no `tests/lib`, so a bug in the shared rig
  cannot hide a bug in the app.
- **Suite rig**: `cd tests && npm test` (playwright-core, `tests/lib/driver.mjs`, harness-owned).

## Tree under test

`git status --porcelain` empty at first audit → working tree == `HEAD` (62008bd).
Every bug below was reproduced on the **unfixed** tree before any `[fix]` post landed.

---

## B1. Offline: both alarms are silent, UI claims ringing — CONFIRMED (pre-existing)

`index.html:573-581` every sound is a remote mixkit.co wav; `index.html:631-638` `playSound`
only `console.error`s a rejected `play()`. No `onerror` path, no local fallback.

Run (V-rig, `offline: true`, 2s timer, sample at t+3.8s):

    ringState  {"label":"Stop","title":"Time's Up!","disp":"00:00","status":"Alarm not set"}
    audio      {"plays":2,"pauses":0,"wakeLock":3,"sounding":false,"time":0,"lastSrc":"https://assets.mixkit.co/active_storage/sfx/2317/2317.wav"}
    rejected   ["NotSupportedError","NotSupportedError"]
    errors     [{"type":"log:error","text":"Failed to load resource: net::ERR_INTERNET_DISCONNECTED"},
                {"type":"error","text":"Playback failed NotSupportedError: The element has no supported sources."}]

Verdict surface: present (button says Stop, title says Time's Up!) but nothing audible and
the ring loop keeps retrying a source that cannot load. Observable assertion:
*with every external request aborted, a finished timer still produces sound.*

## B2. Reset / +5s / tab switch while the time editor is open strands the countdown — CONFIRMED (pre-existing)

`resetTimer` (981-989) and `adjustTime` (924-937) never restore `display.style.display`
(`'none'` set at 996) and never clear `isInputMode`; `switchTab` (766-781) ignores both.

Run (V-rig):

    S4.inputOpen   {"shown":"none","group":"input-group active"}
    S4.afterReset  {"shown":"none","group":"input-group active","display":"00:00"}
    S4.presetAfter {"shown":"block","group":"input-group","display":"15:00"}   <- preset recovers
    S4.tabBack     {"shown":"none","group":"input-group active"}               <- survives a tab round-trip

Observable assertion: *after clicking Reset the countdown reads 00:00 and is visible.*

## B3. +5s/-5s while the timer is ringing edits a dead countdown and drops the ring from `document.title` — CONFIRMED (pre-existing)

`adjustTime` (924-937) runs in every state; `updateDisplay` (912-913) sets the idle title
whenever `!isRunning`, even while `activeAlarmLoop` is live.

Run (V-rig, 4s timer, `+5s` pressed after the ring started):

    S6.ringing      {"label":"Stop","disp":"00:00","title":"Time's Up!","plays":2}
    S6.add5AtRing   {"label":"Stop","disp":"00:05","title":"Focus Timer & Alarm","sounding":true}
    S6.afterRingWait{"label":"Stop","disp":"00:05","sounding":true}      <- still ringing, title says idle

Observable assertion: *while the timer is ringing the display stays 00:00 and the title keeps
announcing the ring, whatever the ±5s buttons are asked to do.*

## B4. A 3-second timer rings at t≈4.0s — CONFIRMED (pre-existing, minor)

`worker.onmessage` (1020-1025) decrements and only calls `finishTimer()` on the **next** tick
after hitting 0, so the app sits on `00:00` with the title `(00:00) Focus` for one full second.

Run (V-rig, 3s timer, 400ms sampling):

    0.4s:00:03/Pause  1.2s:00:02/Pause  2.0s:00:01/Pause  2.8s:00:01/Pause
    3.2s:00:00/Pause  3.6s:00:00/Pause  4.0s:00:00/Stop title=Time's Up!

Observable assertion: *a 3s timer is ringing by t+3.5s.* (Bound with slack, because the tick is a
real 1000ms worker interval: assert `title === "Time's Up!"` within a 3.9s window.)

## B5. Start-button colour is a 200ms CSS transition — NOT A BUG (and a trap for tests)

`.btn-primary.alarm-ringing` (364) is `background-color:#ef4444 !important` and `button` (71) has
`transition: all 0.2s`. Immediately after Reset, `getComputedStyle(#startBtn).backgroundColor`
still reads `rgb(239, 68, 68)` and 100ms later `rgb(94, 118, 211)` mid-transition.

Run (V-rig, immediate read after Reset):

    afterStop  {cls:'btn-primary', inline:'var(--primary-blue)', computed:'rgb(239, 68, 68)', label:'Start'}
    stop+100ms {cls:'btn-primary', inline:'var(--primary-blue)', computed:'rgb(94, 118, 211)', label:'Start'}

So any test that asserts the ring colour, or its absence, must read after ≥300ms or assert the
class. An instant colour assertion is flaky by construction.

## B6. Two ringing sources: one interval is orphaned and cannot be stopped — CONFIRMED (pre-existing)

`startAlarmLoop` (672-678) assigns the single `activeAlarmLoop`; `stopAlarmLoop` (680-688) clears only
the last id. Timer ring then alarm-clock ring = two live intervals, one unreachable.

Run (V-rig `audit2b.mjs`, timer ringing + alarm armed for the next minute):

    04:09:00.569 A.fired      {"armed":"12:09","ms":4552,"plays":17,"sounding":true,"title":"⏰ Alarm Ringing!"}
    04:09:00.824 A.stopClock  {"status":"Alarm not set","setBtn":"Set Alarm","startLabel":"Stop","title":"Focus Timer & Alarm","plays":17}
    04:09:04.142 A.clockStop+3.3 {"plays":18}     <- timer still ringing, correct
    04:09:04.396 A.stopTimer  {"plays":18,"startLabel":"Start"}
    04:09:07.714 A.final      {"plays":19,"sounding":false}   <- one more play AFTER both Stops

Both controls read stopped; an interval still fires. Repeated sampling (alarm-probe #17) shows
play() 52 -> 55 -> 75 with every control idle: a phone beeping with no way out but closing the tab.

Observable assertion: *after Stop on both ringing sources, no further sound starts.*

## B7. A preset silences a ringing alarm clock for good — CONFIRMED (pre-existing)

Preset handler (1044) `if (activeAlarmLoop) resetTimer()` → `stopAlarmLoop` (983) stops the audio;
nothing clears `isAlarmClockRinging` except 870, so the alarm view keeps its red `ALARM RINGING!`,
its Stop button and its title, permanently silent.

Run (V-rig):

    04:10:00.792 B.fired  {"ms":4566,"plays":1,"sounding":true}
    04:10:01.097 B.preset {"status":"ALARM RINGING!","setBtn":"Stop","setCls":"btn-primary alarm-ringing","title":"⏰ Alarm Ringing!","plays":1,"sounding":false}
    04:10:04.406 B.preset+3.3 {"plays":1,"sounding":false}      <- never rings again

Observable assertion: *if the alarm view says ALARM RINGING!, something is audible.*

## B8. A running timer's tick overwrites the ringing alarm's tab title — CONFIRMED (pre-existing)

`triggerAlarmClock` (826) writes `⏰ Alarm Ringing!` once; `updateDisplay` (912) rewrites the title
every tick. Four places write `document.title`; nothing arbitrates.

Run (V-rig, 5-min timer running, alarm fires):

    04:11:00.548 C.atFire    {"ms":4394,"title":"⏰ Alarm Ringing!"}
    04:11:02.057 C.afterTick {"title":"(04:03) Focus","display":"04:03"}

Observable assertion: *while the alarm rings, the tab title keeps saying so.*

## B9. Empty "Set Alarm" is a dead button — CONFIRMED (pre-existing, low)

`setAlarmClock` (840) returns silently when `alarmTimeInput.value` is empty.

    D.noTime {"before":{"s":"Alarm not set","b":"Set Alarm"},"after":{"s":"Alarm not set","b":"Set Alarm"}}

## Refuted by my own runs (do not "fix" these)

- **Clock display stuck at 00:00 after a fired alarm is stopped** — refuted. `E.afterStop {"clock":"12:12:01","s":"Alarm not set","title":"Focus Timer & Alarm"}`: it returns to live time.
- **Start button stuck red after Reset** — refuted, see B5: 200ms transition.
- **A single timer ring leaks an interval** — refuted on HEAD: sweep step 21 `plays 4 -> 4`,
  `soundingLater:false`. The orphan needs a second source or a repeated `finishTimer`.

---

## Baseline: my spec vs HEAD

Command: `cd tests && node --test --test-concurrency=1 verify.test.mjs` on 62008bd (index.html
md5 9dfedf20a1485458f6bec8ba03204a1e, also frozen at scratch/head/index.html).

    ✖ offline: a finished timer is audible
        AssertionError: ringing must not log a failed play()
        + [{"source":"console","text":"Playback failed NotSupportedError: The element has no supported sources."}]
    ✖ reset while editing brings the countdown back
        AssertionError: countdown must be visible after Reset   'none' !== 'block'
    ✖ tab round-trip while editing brings the countdown back
        AssertionError: countdown must be visible when returning to the timer view   'none' !== 'block'
    ✖ +5s during the ring does not silence the ring announcement
        AssertionError: a button that says Stop must not sit under the idle title
    ✖ both alarms at once: after both Stops nothing rings again
        AssertionError: a ring survived both Stop buttons: play count kept rising 4 -> 5   5 !== 4
    ✖ preset while the alarm clock rings leaves no silent ringing claim
        AssertionError: the alarm says ALARM RINGING! while it is silent
    ✔ alarm for the next minute arms with a countdown and a live progress ring
    ℹ tests 7  pass 1  fail 6  duration_ms 30832

Six reds, each for its stated cause; the one green is the control that must already hold.

## Neighbouring-flow baseline: `scratch/sweep.mjs` on the frozen HEAD copy

24 steps: idle, preset, +5s/-5s, run, pause, resume, reset, editor open, reset-in-editor,
preset-recover, tab round-trip, arm/cancel/clear an alarm, timer ring, +5s at ring, Stop, reload,
preset-at-ring, reset-while-running. Full table: `scratch/sweep-head.txt`. Two facts to keep:

- **`ERRORS []`** — the whole sweep produced no console error and no pageerror on HEAD. Any error
  after a fix is a regression, full stop.
- Step 21 `{"plays":4,...,"playsLater":4,"soundingLater":false}` — a single ring stops cleanly on HEAD.
- Step 12-13 `{"shown":"none","editor":true}` — the editor survives a tab round-trip (B2).

## Rig facts that make verdicts honest

- `page.click()` on a ringing button always times out (`element is not stable`: `animation: pulse 1s
  infinite`, index.html:368). Use `{ force: true }`. A TimeoutError there is the rig, not the app.
  Posted as #20.
- Button background is a 200ms transition (index.html:71): read it after ≥350ms or not at all.
- `page.clock` drives the alarm clock's `setInterval(updateRealTimeClock)` but not the Blob Worker,
  so the timer's ring needs a real 5s countdown while the alarm can be fast-forwarded.
- My V-rig's wav is 0.5s and `paused` reads true once it ends, so "is it sounding right now" is
  only meaningful on the suite rig (5s clip). Play counts are reliable in both. After wave 2 the
  vendored 4-6s wavs are real files, so "sounding" is meaningful on the V-rig too.

---

# WAVE VERDICTS

Each wave is judged on a **pinned** copy of index.html (md5 recorded), never on the moving file:
`scratch/snaptree.sh <dst> <index.html> <spec>...` builds a tree from one hash plus the live rig.

## Wave 1 — #28 (ring ownership), #31 (derived title), #32 (deadline countdown): FIXED

Pin `eb7e0771e27963feac10ca447504ddb5`. Commands: the spec below on the HEAD tree and on the pin.

    HEAD  ℹ tests 8  pass 1  fail 7      (all 7 for their stated cause; the 8th is the control)
    PIN   ℹ tests 8  pass 5  fail 3
      ✔ +5s during the ring does not silence the ring announcement
      ✔ both alarms at once: after both Stops nothing rings again
      ✔ preset while the alarm clock rings leaves no silent ringing claim
      ✔ countdown follows the wall clock when worker ticks go missing
      ✔ alarm for the next minute arms with a countdown and a live progress ring

The 3 reds on the pin were the then-unfixed offline audio and the stranded editor (waves 2/3), each
still failing for its pre-existing reason — wave 1 neither fixed nor broke them.

Probes' own specs, cross-run by me (`scratch/cross.sh`): `alarm.test.mjs` HEAD 0/4 → live 4/4;
`timer.test.mjs` HEAD 5 fail / 2 pass → pin 7/7. So every T1-T5 and B1-B4 claim is revert-proven.

Ring cluster on the pin (`scratch/rings.mjs`, real time, both stop orders, reload mid-ring):

    S1 stop CLOCK first: both {title "⏰ Alarm Ringing!", both Stop, sounding true}
       → clock Stop {title "Time's Up!", status "Alarm not set", timer still Stop, sounding true}
       → timer Stop {plays 16 -> 16 over 6.5s, sounding false, Start, idle title, 1 lock released}
    S2 stop TIMER first: after timer Stop {label Start, title still "⏰ Alarm Ringing!", sounding true}
       → clock Stop {plays 18 -> 18 over 6.5s, sounding false, status "Alarm not set"}
    S3 reload both ringing: {plays 0, title idle, status "Alarm not set", locks 0}
    S4 pause holds 00:09 -> 00:09 over 1.6s; resume 00:08 after 1.2s; +5s mid-run 00:08 -> 00:13 and
       the ring lands 13.5s later, i.e. the deadline moved with it
    S5 5s timer: trail 5 4 3 2 1 0 then ring at 5137ms, no skipped second, no 00:01 stall

Neighbouring flows (`scratch/sweep.mjs`, 25 steps) on the pin vs HEAD differed in 4 lines only:
`20 add5AtRing` 00:05/idle-title → 00:00/"Time's Up!", `25 tenSecondRing` 11069ms → 10069ms, and
the wall-clock minute in two rows. `ERRORS []` both sides.

## Wave 2 — #37/#38 (vendored audio, player per role), #40 (wake lock): FIXED

Pin `31d97d3c4c65dbe60353b0781727fb24`. My spec on the pin: **8 pass / 0 fail** (offline audible and
the editor fixes went green here too, because the pin is newer than the posts).

    ✔ offline: a finished timer is audible
    ✔ reset while editing brings the countdown back
    ✔ tab round-trip while editing brings the countdown back
    ✔ +5s during the ring does not silence the ring announcement
    ✔ both alarms at once: after both Stops nothing rings again
    ✔ preset while the alarm clock rings leaves no silent ringing claim
    ✔ countdown follows the wall clock when worker ticks go missing
    ✔ alarm for the next minute arms with a countdown and a live progress ring
    ℹ tests 8  ℹ pass 8  ℹ fail 0

`grep -c 'mixkit\|richtr' index.html` = 0, and my CDP Fetch interception saw **0 http(s) requests**
while booting and driving the whole app (`requests {total:0, fulfilled:0, failed:[]}`).

Audio, my own adversarial run (`scratch/audio2.mjs`), real time, ERRORS [] throughout:

- boot: 3 Audio elements, each `sounds/flute.wav`, readyState 4, error null.
- preview then Start: glyph back to ▶ and nothing playing (the old ■-while-silent is gone).
- ▶ while the timer rings: two sounds at once (preview t=0.34 and ring t=1.24, both unpaused).
  Distinct sources, so this is a choice, not a defect; the alternative is an inert preview.
- select changed mid-ring: ring player switches to rooster and keeps playing (t=1.88, unpaused); no
  silence gap, no abort.
- volume slider to 0 and back mid-ring: all three players follow it; the ring keeps playing.
- Stop the ring with a preview running: preview survives (player 0 t=0.83 unpaused), ring player
  paused, title and label reset. Reverse of the old cross-kill.
- Reset with a preview running: preview survives and the ■ still matches it (HEAD killed the sound
  and left the ■).

Wake lock, measured through the real `navigator.wakeLock` (`scratch/wake.mjs`):

    boot        {req 0, rel 0, wanted false}
    afterStart  {req 1, rel 0, wanted true}      <- HEAD was req 2 for one click
    afterPause  {req 1, rel 1, wanted false}
    afterReset  {req 2, rel 2, wanted false}
    alarmArmed  {req 3, rel 2, wanted true}
    alarmCleared{req 3, rel 3, wanted false}

Every acquire has a matching release; no lock outlives the state that wanted it.

Sweep pin2 vs HEAD, judged line by line: `plays` counts rise (2 ring players are primed by
`unlockAudio`, so 1 -> 2 per Start) — instrumentation, not behaviour; `10 resetInEditor` and
`12/13 tab*` go from `{shown none, editor true}` to `{shown block, editor false}` (U1/U2 landed on
this pin); `19 ringPlay` `sounding` false -> true because the vendored flute.wav is 4.0s instead of
the rig's 0.5s stub, i.e. the ring is now continuously audible; `20` and `25` as in wave 1.
Nothing else moved, and `21 stopped` still shows `plays 7 -> 7` after Stop: no orphan.

## Regressions found across waves 1-2

None in any flow I drive. Two things worth recording:

1. **Transient, already gone.** At md5 `b19dfb35` (a mid-edit write, never posted as a fix) the ring
   objects had no `player` while `startRing` used `ring.player`: every timer finish threw
   `TypeError: Cannot read properties of undefined (reading 'getAttribute')` at `setSource`
   (index.html:629 <- 647 <- 702 <- 970), display stuck at 00:00 with the button still on "Pause",
   no sound. Resolved at `60e16b8b`. My probe caught it in 10s; the lesson is that the ring path
   fails loudly if a ring is ever built without a player, so the pageerror check in
   `verify.test.mjs` (`assertNoPageErrors`) is now part of every test there.
2. **Pre-existing, fixed in wave 2.** The wake lock leaked on the ring path as well as Start
   (2 requests, 1 release after both rings stopped on the wave-1 pin). Now 1 request per acquire
   and a balanced release count.

## Assertion-quality notes (tests are other workers'; these are for the record)
- `alarm.test.mjs` counts `play()` calls under a fake clock and asserts UI/audio agreement: sound.
- `alarm.test.mjs` test 3 asserts the alarm *keeps sounding* after an unrelated preset. That is the
  direction #18 chose; it would fail on a fix that dismisses the alarm instead, so it is a decision
  test, not an invariant test.
- Anything asserting button colour is flaky by construction (200ms transition, index.html:71).
  Assert `.alarm-ringing` instead.
- `+5s`/`-5s` during a ring are inert but still look enabled (no `disabled` attribute). No user-visible
  loss was claimed and I did not test it; if it matters, the observable is the button's disabled state.

---

## Wave 3 (U1, U2, U4, U5-U7 layout, U8, U9) and the shipping pin: PASS

Pin `d523be7c59fcfe70982035da3880abad`, 1120 lines. Hash checked before and after every run below.
Nothing in this file came from reading the diff: every number is a run.

### The suite, as arbiter (I do not edit index.html)

    cd tests && npm test        # one invocation, whole glob, nothing skipped
    ℹ tests 51   ℹ pass 51   ℹ fail 0   ℹ duration_ms 225958.822404   EXIT 0
    (grep -c '^✖' = 0; md5 identical before and after)

Every ✔ line was matched to the `test('…')` names in the specs, so the per-file split is measured:

alarm 4/4 · audio 6/6 · boot 5/5 · surface 12/12 · timer 7/7 · ui 9/9 · verify 8/8 = 51 matched,
51 ✔ lines, none unmatched. This supersedes the earlier 49/51 claim on the same bytes (#50), which I did not reproduce.

### My own pieces on the same hash

- `verify.test.mjs` 8/8 on the pin, and the same 8 are **7 fail / 1 pass** against
  `git show HEAD:index.html`, so the greens are still discriminating.
- 26-step sweep: `ERRORS []`, 10s timer rings at 10066ms, `21 stopped plays 7 -> 7` (no orphan), and
  the new step 26 for U9:

      HEAD     {"label":"Stop","timerViewHidden":true,"alarmViewHidden":false,"startBox":[0,0,0,0],"stopOnScreen":false}
      d523be7c {"label":"Stop","timerViewHidden":false,"alarmViewHidden":true,"startBox":[556,439,140,47],"stopOnScreen":true}

- Also ran the owning spec at this pin: `SURFACE_APP=/tmp/pin3/index.html node --test
  --test-name-pattern="shows its Stop on screen" surface.test.mjs` → 2 pass 0 fail, which is what
  settled that U9 was already fixed before another edit was spent on it.

### Timer-view layout deltas, HEAD → d523be7c (my measure, idle/running/ringing)

| viewport | what moved | inside the window |
|---|---|---|
| 1280x800 | `#display` 180x82 at (605,324) both sides, font 72px; ring 360 both; ±5s 62x45 → 45x45; controls row up 6px | yes / yes |
| 800x600 | `#display` 180x82 at (365,224) both sides; doc 800x600 both sides; controls block up 45px | yes / yes |
| 390x844 | doc `scrollWidth` 644 → 390; `#display` 180x82 @72px at x272..452 (OUTSIDE) → 88x40 @35.1px at x186..274; `#resetBtn`, `#add5Btn`, `#volumeSlider` no longer OUTSIDE | no → yes |

The countdown text does not overflow its own box in any state at any size, and `stopOnScreen` is
true while ringing at all three, so nothing in the ring or countdown flow depends on the shrink.

### Verdict

Every bug in this file is fixed at the shipping pin, with the probe specs and my own spec both
revert-proven against `git show HEAD:index.html`. No regression found in the 26 flows or the three
viewports. Caveats that stay open and are not mine to close: NoSleep keep-awake efficacy is not
verifiable in this rig (no screen to keep on), and `enableFallback` logs success without awaiting
`noSleep.enable()`.


