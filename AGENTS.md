# AGENTS.md — working on this project

Browser app: EQ and BRIR analyzer with an EffeTune preset import and export,
ASH-Toolset binaural synthesizer, and a MUSHRA studio. See `README.md` for the
user-facing description. This file is for coding agents/humans editing code.

## Standing rule from the owner

**Do not assume — research, reiterate, measure, validate.** For any claim
about upstream behaviour (ASH-Toolset synthesis, EffeTune playback kernels,
published target curves), look at the reference implementation/data first and
verify numerically or headlessly before changing code. Correct the user
respectfully if a request rests on a wrong premise.

## Architecture — read this before editing

- **No build step, no bundler, no modules.** `index.html` loads classic
  `<script src="js/*.js">` tags in a fixed order (targets-and-state first, with
  `ash-catalog.js` loaded *before* `ash-toolset.js`). All files share
  one global lexical scope: top-level `const`/`let`/`function` in one file are
  visible in later files. Renaming a global or reordering scripts can break
  everything silently — check the load-order comment at the bottom of
  `index.html`.
- **Preserve every element ID and handler binding** when restructuring HTML.
  JS reads controls almost exclusively by `getElementById`. Presentation-only
  relocations (which panel a node lives in) happen in `js/ui-tabs.js` by
  *moving* existing nodes — don't recreate duplicates.
- **Cache-busting:** script tags carry `?v=YYYYMMDD-N`. Bump the version on
  all script tags whenever you change JS behaviour, otherwise browsers may run
  a stale mix (this has bitten us: dead buttons, missing graph band).
- Tailwind is a **static build** (`css/tailwind.css`, built by
  `css/build.sh` from `css/input.css` + `tailwind.config.js`, which scans
  `index.html` and `js/*.js` text). There is no runtime generation: a class
  constructed at runtime that never appears literally in a scanned file
  gets no CSS. Re-run `css/build.sh` after changing class strings, and run
  `tests/tailwind-coverage.py` (exercises the main flows and fails on any
  DOM class token that is neither generated nor inline-custom). The WASM
  cores ship **SIMD128-only** variants (scalar binaries dropped
  2026-12-24); loaders hard-require the simd128 probe.

## Where to change what

| Task | File(s) |
|---|---|
| Speaker targets, `TARGET_BOUNDS_DB`, default target (`olive_all`), `state` | `js/targets-and-state.js` (+ option list in `index.html`) |
| Analyzer chain math, target RMSE/adherence | `js/calculation-engine.js` |
| Graph drawing incl. ±2.5 dB bounds band (gated on `speakerTarget && targetBounds !== false`) | `js/graph-rendering.js` |
| Legend toggles, zoom/pan/hover | `js/graph-interaction.js` |
| Bounds button handler (dedicated, `aria-pressed`) + speaker-target select handler | `js/mushra-audition.js` |
| Playback DSP (EffeTune chain application, BRIR convolver) | `js/audio-engine.js`, IR prep in `js/brir-fft-and-parsers.js` |
| Realtime WASM engine (briq program compiler + worklet bridge) | `js/briq-worklet.js`, `js/briq-program.js`, processor `js/briq-processor.js`; Rust core `native/briq/`, built to `vendor/briq/` |
| ASH catalog/SOFA/EQ-FIR fetching, sinc resampling | `js/ash-toolset.js` |
| ASH synthesis pipeline (must follow upstream order — see its header comment) | `js/ash-synthesis.js` |
| Shared-memory grid/room/render jobs (page and workers claim them from one batch and write into the main core; needs cross-origin isolation, which `sw.js` provides from the second load on, else the worker messages are used) | `js/ash-shared-jobs.js`, posted from `js/ash-worker-pool.js` |
| ASH worker pool/session (elev-partitioned, order-preserving) + worker grid build | `js/ash-worker-pool.js` (loaded after `ash-synthesis.js`; `ash-worker.js` is the worker script, **not** a page `<script>`) |
| App-shell disk cache (service worker: cache-first for `?v=`-versioned scripts/WASM, SWR for unversioned vendor assets; `APP_ASSET_V` must stay in sync with the `index.html` cache-buster, bump both together) | `sw.js` (repo root, registered inline in `index.html`) |
| ASH worker glue — instantiates the ash-core WASM core (mandatory; no JS DSP kernels in the worker); imports no page scripts (design shims call ash-core exports) | `js/ash-worker.js` |
| ASH WASM core (Rust, ABI 2: packed rFFT/convolution, DF stages, SOS/filtfilt, Gaussian + octave spectrum shaping, min-phase/parametric EQ design, room-band normalization, sub-BRIR alignment, spectra mapping, LUFS, analyzer octave smoothing; rebuild via `native/ash-core/build.sh` → `vendor/ash-core/`) | `native/ash-core/src/`, glue in `js/ash-worker.js`, session + main-thread instance in `js/ash-worker-pool.js` |
| Advanced-settings controls (`adv*` IDs read in `ash-synthesis.js`) | markup in `index.html`, in the Advanced drawer |
| Tabs (`analyze`/`live`/`mushra`), drawers (`data-drawer` buttons in `#rail` open `data-drawer-panel` content in the side or bottom dock, one per dock, remembered per tab), Display/Summing/Effects popovers (portaled to `<body>`, fixed positioning in `wireDropdown`) | `js/ui-tabs.js` |
| Room drawer: home view, pickers, room list, speaker map (views of the `ash*` selects) | `js/room-drawer.js` |
| Rendering ahead on the GPU: every setting one EQ or direct gain change away (`js/ash-synthesis.js` `scheduleAshAhead` lists them and looks them up; proofs in `tests/ash-warm.lean`) | `js/ash-webgpu-ahead.js` |
| Theme logic | `js/theme.js` **and** the inline resolver in `index.html` `<head>` — keep both in sync |
| MUSHRA generation/LUFS | `js/mushra-loudness-and-generation.js` |
| MUSHRA deck/reveal | `js/mushra-audition.js` |

## Invariants — do not break

1. **ASH synthesis stays 1:1 with upstream** `generate_integrated_brir`:
   pseudo-BRIR direction-grid DF average (elevation-band reweighted), LF
   division/sub-BRIR chain, upstream crop, and export scaling
   `reduction_gain/max_amp`. Do not reintroduce invented LF warmth, band
   flattening, or arbitrary peak normalizations. Helpers in `16` were
   validated against upstream/SciPy — change them only with a numeric check.
   The worker pool (`23`/`22`) partitions work by elevation to preserve
   reduction order; the JS worker path must stay bit-identical to the
   main-thread path (golden-verified), and any worker failure falls back
   to that path unchanged. Performance changes must remain bit-identical
   (hash-gated) unless the owner explicitly relaxes to the ≤1 PCM24 LSB
   golden tolerance. **Ash-core exception (owner decision 2026-12-21):**
   the Rust WASM kernels in `js/ash-worker.js` (f32 storage, f64 accumulators) are
   gated at ≤ −80 dB rel. RMS vs golden (`tests/ash-core.mjs`,
   `tests/ash-wasm.py`) instead of bit-identical; G10 parametric LM is
   trajectory-sensitive and reported against golden only (Rust LM cost
   must track the JS LM cost; gate in `tests/ash-core.mjs`). **No JS
   fallback (2026-12-21):** ash-core is mandatory in workers and for
   grid/DF/post/capture/spectra/LUFS generation stages — the duplicate
   JS kernels and main-thread fallback loops were removed; load/task
   failure aborts generation with an error. (Main-thread JS remains only
   as primary orchestration/design, for non-generation spectra refreshes
   via `analyzeBrirSpectraAndTelemetry`, and as bootstrap for the
   synchronous analyzer octave smoothing in `js/calculation-engine.js` until the async
   main-thread ash-core instance is ready.)
2. **Playback semantics (briq mandatory, owner decision 2026-12-24):** IR preparation
   (`prepareBrirEffeTune`, `js/brir-fft-and-parsers.js`) mirrors upstream `prepareIr`
   (leading-silence slice, energy normalization, preset `dw/de/dl/pd/dc/co/dt/tr`).
   Realtime playback/live runs the briq Rust/WASM core (`js/briq-worklet.js`, built from
   `native/briq/` into `vendor/briq/`) via `pipelineToBriqChain` + the f32 IR
   channels from that same preparation; the WebAudio mirror branch
   (`buildDspBranch`/`prepareBrirConvolverBuffers`) was deleted — load/conversion
   failures throw, rebuilds keep the previous branch playing and surface
   `engineInfo.kind === "error"` (no silent fallback, no audio cut). The JS
   analyzer math in `js/calculation-engine.js` is unaffected (graph math, not
   audio nodes) and remains the analyzer engine until/unless ported behind
   its oracle. The Equalizer APO overlay is compiled into the briq chain
   (end position) except in upmix71 surround mode, where the upmix71
   post-correction WebAudio chain owns it (that chain and the upmix71 JS
   mirror remain; `window.__forceWebAudioEngine` now selects only the
   upmix71 JS mirror). MUSHRA renders/audition use `renderBriqOffline`
   (js/briq-worklet.js) exclusively. Param-only preset
   edits patch the live node via `setParam` (no recreation); structural/IR/
   latency changes rebuild. The Live tab Details shows the
   active engine + latency (`liveDetailEngine`).
   `tests/equivalence.py` gates briq offline vs the frozen mirror baseline
   (≤ −100 dB rel RMS; do not `--save-baseline`).
   `tests/briq.mjs` gates the briq core against the frozen reference-engine
   goldens (`tests/effetune-golden.json`, captured by `tests/effetune-probe.py`
   before the vendor engine was removed); `tests/engine-benchmark.py` measures
   render/create/size against a baseline tree. The reference chain in
   `test_suite/` is the ground truth.
3. **Theme:** follows `prefers-color-scheme`; there is no toggle or saved
   preference. `<html data-theme>` is always `dark` or `light`.
4. **Removed features stay removed** unless explicitly re-requested: Dry/Wet
   slider/buttons, the ISO frequency matrix table, and the MUSHRA
   speaker-target-finder (per-stimulus tag questions + predicted-target
   synthesis). MUSHRA stimuli are rating-only (0–100 score slider).
5. **Popovers must stay portaled** to `<body>`; in-flow popovers lose to the
   graph section's stacking context/canvas.
6. **`test_suite/` fixtures are reference data — treat as read-only.** The
   AS-043 reference BRIR and RED Olive preset define correctness targets.
7. `js/ash-catalog.js` is a generated snapshot (see its header). Prefer
   regenerating over hand-editing; if you must touch it, keep the format.

## Validation (always run before declaring done)

```sh
for f in js/*.js; do node --check "$f" || echo "FAIL $f"; done   # syntax
python3 -m http.server 8123                                     # serve repo root
```

Then exercise the change in a real browser engine (headless Chromium via
Playwright has been used throughout: serve on 8123, abort
other external requests unless testing the ASH
fetch paths, assert zero `pageerror`s, and screenshot-verify visual changes).
Notes from experience:

- The template track (`test_suite/20 - 看花.flac`) auto-loads, so playback
  tests need no file upload; reference preset/BRIR/headphone files can be fed via
  the real file inputs.
- Canvas assertions are most reliable via `getImageData` sampling (recompute
  plot geometry from `state.fMin/fMax/yMin/yMax`) plus a screenshot you
  actually view.
- Earlier ad-hoc Playwright scripts (`e2e*.py`) lived in the session temp
  dir, not the repo, and some reference long-removed UI — check before reuse.
- Number inputs render decimal separators per OS locale (`0,5` vs `0.5`);
  always read/write `.value` with `.`-decimal strings.

## Performance iteration (DSP/live path)

DSP changes follow a measure → single change → re-measure loop; no change
lands on listening impressions alone.

- **Harnesses live in `tests/`** (not session temp dirs):
  `tests/equivalence.py` renders the factory preset + reference BRIR
  offline through briq and diffs against the frozen mirror baseline in
  `tests/equivalence-baseline.json` (gate ≤ −100 dB rel RMS; never
  `--save-baseline` — that would refreeze from briq itself).
  `tests/live-regression.py` is the consolidated
  live/tab/library/autostart/replug/suspend suite. `tests/perf-audit.js`
  is a paste-in-console inventory snippet (nodes by type, IR tail stats,
  heap, ctx latency).
- **Conditions card:** every CPU A/B uses the same preset, BRIR, devices,
  context rate/latencyHint, tab, and meter fps; record them with the
  numbers. CPU = browser Task Manager, 3 × 60 s median, live input running.
- **One optimization per iteration.** Gates in order: `node --check` →
  node-inventory delta is exactly the expected one → equivalence within
  tolerance → full live regression → CPU A/B. Keep if CPU improves ≥1 pt
  (or nodes drop with 0 audio diff and CPU neutral); revert the single
  change otherwise.
- **Stop rule:** target met, or two consecutive kept changes each yield
  <0.5 pt — then report the measured floor (convolver share from the
  no-IR A/B) instead of degrading quality to chase the number. The
  bit-identical constraint stands unless the owner explicitly relaxes it
  (cf. invariant 1).
- Headless Chromium cannot measure real-device CPU; owner Task Manager
  numbers are the authority for CPU, headless for correctness/equivalence.

## Misc

- Repo: `github.com/palipeli/pubicBRIReq`; `.gitignore` contains only
  `.DS_Store`. Do not commit unless the user asks.
- Keep changes minimal and consistent with surrounding style/naming; comments
  concise (no chain-of-thought in code comments).
- Dark/light styling lives in CSS custom properties at the top of
  `index.html` plus `[data-theme="light"]` overrides — check both themes for
  contrast/border changes.
