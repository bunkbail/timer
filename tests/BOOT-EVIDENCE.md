# Boot / offline evidence (harness)

Spec: `tests/boot.test.mjs` (5 tests). Rig: `tests/lib/driver.mjs` (`boot()`, `stall`, `appPath`).

```
cd /home/bunkbail/antigravity-workspace/timer/tests && node --test --test-concurrency=1 boot.test.mjs
# against an older tree, for revert checks:
APP_PATH=/tmp/head62008bd/index.html node --test --test-concurrency=1 boot.test.mjs
```

## Before / after

`HEAD 62008bd` is `git show HEAD:index.html` copied to `/tmp/head62008bd/index.html`. All values are
`performance.now()` in ms after navigation start; "countdown visible" is the first animation frame
where `#display` has text and a non-zero box.

| tree | config | countdown visible | DOMContentLoaded | first-contentful-paint | remote hosts |
| --- | --- | --- | --- | --- | --- |
| HEAD 62008bd | CDN host reachable | 40 | 42 | 48 | 2 |
| HEAD 62008bd | offline | 83 | 84 | 48 | 2 (both aborted) |
| HEAD 62008bd | CDN stalled 5000ms | **5066** | 5067 | **5076** | 2 |
| working tree (wave 2) | CDN host reachable | 41 | 44 | 48 | 0 |
| working tree (wave 2) | offline | 44 | 46 | 52 | 0 |
| working tree (wave 2) | CDN stalled 5000ms | **41** | 44 | 48 | 0 |

The number to quote: **a 5s stall on `richtr.github.io` made the app blank for 5.07s before wave 2
(first paint 5072ms, countdown 5066ms); after wave 2 the same stall costs nothing (countdown 41ms,
first paint 48ms) because no third-party host is contacted at all.**

Did the app's own inline script (`index.html:518` on HEAD) ever run while the CDN was blackholed?
No. Its first visible effect, the countdown text, appears at **5038ms** in the stalled run versus
**16ms** with the host reachable: the parser-blocking `<script src="...NoSleep.min.js">` at
`index.html:10` stops the document before the body and the inline script, so nothing renders until the
request is aborted at 5s. On HEAD the app is fully dependent on that host for its first paint.

## Failing on HEAD, passing after wave 2

Verbatim on `HEAD 62008bd` (4 fail, 1 pass):

```
✖ a file:// app boots with zero non-local requests
  AssertionError: loading the app fetched 2 remote resource(s) (https://richtr.github.io/NoSleep.js/dist/NoSleep.min.js in 2ms, https://assets.mixkit.co/active_storage/sfx/2317/2317.wav in 3ms); a local file must open with no network at all
✖ a blackholed CDN does not delay the countdown from appearing
  AssertionError: the countdown first became visible 5064ms after navigation start with the CDN host stalled for 5000ms (DOMContentLoaded at 5065ms, paint [{"name":"first-paint","at":5072},{"name":"first-contentful-paint","at":5072}]): the app's own script waited for a third-party host it does not need
✖ all seven alarm sounds resolve from disk
  AssertionError: alarm sounds are not available without the network: flute: no player loaded sounds/flute.wav (loaded: 2317.wav); alert_alarm: no player loaded sounds/alert_alarm.wav (loaded: 1005.wav); loud_alarm: ...; fire_alarm: ...; church_bell: ...; emergency_alarm: ...; rooster: ...
✖ with the network down, the NoSleep fallback is available from disk
  AssertionError: with no network the app could not arm its screen-wake fallback: typeof NoSleep=false, fallback failed=true, external requests attempted=3 (console: [..."Fallback enable failed: Event","Fallback enable failed: Event"])
✔ boot to a visible countdown stays under a second
ℹ tests 5 ℹ pass 1 ℹ fail 4
```

On the working tree after wave 2 (vendored `sounds/` + `lib/NoSleep.min.js`), verbatim:

```
✔ a file:// app boots with zero non-local requests (547.839492ms)
✔ a blackholed CDN does not delay the countdown from appearing (416.950558ms)
✔ all seven alarm sounds resolve from disk (3580.157801ms)
✔ with the network down, the NoSleep fallback is available from disk (767.034175ms)
✔ boot to a visible countdown stays under a second (367.057123ms)
ℹ tests 5 ℹ pass 5 ℹ fail 0
```

Wave 2 did not regress wave 1: `node --test --test-concurrency=1 timer.test.mjs` after wave 2 is
7 pass, 0 fail (all five of my earlier failing timer tests now green).

## Method notes

- `stall:{host, delayMs}` delays a route and then aborts it, so the CDN behaves like a black hole
  instead of a fast 404. `logs.requests` records `stalled(<ms>) then aborted`.
- `appPath` loads a copy of an older `index.html` without touching the repo, which is what the
  `APP_PATH=...` revert check above uses.
- "Countdown visible" is measured in-page by an init script (`MutationObserver` for the first text
  in `#display`, then the first `requestAnimationFrame` where it has a non-zero box), so it survives
  a slow `load` event and does not depend on Playwright's polling.
- The screen-wake test asserts what the app announces (`Wake Lock active (NoSleep fallback)`,
  `index.html:726`), which only happens after `new NoSleep()` succeeded; that works whether NoSleep
  comes from the vendored file or the rig's stub.
- Two of these tests were tightened after audio-probe's #46 finding that `Wake Lock active (NoSleep
  fallback)` prints without awaiting `enable()` and is therefore a false green. The test now asserts
  `typeof NoSleep === 'function'` in the page, no `Fallback enable failed`, and zero aborted external
  requests. It proves the library is available offline; it does **not** claim the screen really stays
  awake, which this rig cannot verify (NoSleep takes its native branch when `wakeLock` exists).
- The seven-sounds test looks for the player holding `sounds/<key>.wav` rather than element 0, because
  the app now creates one player per role (preview, timer ring, clock ring) and `audioState()` returns
  three elements.
