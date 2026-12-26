# MyBRIR

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/version-1.2.1-blue.svg" alt="Version 1.2.1">
  <img src="https://img.shields.io/badge/build-none-brightgreen.svg" alt="No build step">
  <img src="https://img.shields.io/badge/core-Rust%20%E2%86%92%20WASM-dea584.svg" alt="Rust/WASM engine core">
  <img src="https://img.shields.io/badge/DSP-briq%20Rust%2FWASM-dea584.svg" alt="briq Rust/WASM DSP">
  <img src="https://img.shields.io/badge/data-ASH%20Toolset-orange.svg" alt="ASH-Toolset data">
</p>

<p align="center"><strong>Measure it. Synthesize it. Blind-test it.</strong><br>
One dependency-free browser page that calibrates your headphones against speaker targets, synthesizes 4ch binaural BRIRs from real room/HRTF data, and runs loudness-matched MUSHRA listening tests — all with a real-time Rust/WASM DSP chain (briq core, golden-verified against EffeTune).<br>
<strong>Powered by a Rust → WebAssembly engine core</strong> (<code>native/ash-core</code>): packed real FFT, planned convolution, diffuse-field calibration, parametric EQ fitting, BS.1770 loudness and analyzer smoothing run as native-speed WASM across a worker pool.</p>

<p align="center">
  <img src="media/readme/graph.png" alt="Analyzer graph: compensated headphone response, EffeTune preset chain and 4ch BRIR paths against the Olive speaker target with ±2.5 dB bounds band, live playback FFT at the bottom" width="100%">
</p>
<p align="center"><em>Live at <a href="https://dsp.kamikami.eu">dsp.kamikami.eu</a> — the analyzer above: headphones + preset + BRIR in one graph, target bounds band shaded, playback FFT running.</em></p>

<p align="center"><strong>1.0.0 — first stable release.</strong> The ASH binaural synthesizer now runs on a Rust/WASM core: BRIR generation is ~2× faster than the previous JavaScript worker engine at identical output, with parallel DF calibration, sharded SOFA uploads and spectrum/parametric/LUFS/analyzer kernels in WASM. See <a href="#performance">Performance</a>.</p>

<h2 id="performance">Performance</h2>

<p align="center">
  <img src="media/readme/perf-vs-ash-toolset.png" alt="Bar chart: BRIR synthesis time of upstream ASH-Toolset (Python) vs MyBRIR (Rust/WASM) with the same SADIE-KEMAR listener and settings across five configurations — 10.4× faster at low resolution, 10.9× at medium, 12.4× at high, 16.3× on the long-room space and 9.4× on the 5-sector studio" width="100%">
</p>

- **9–16× faster than upstream ASH-Toolset itself**: same listener (SADIE-KEMAR), same acoustic spaces and settings, same machine, five configurations (upstream → MyBRIR medians):
  AS-043 low res 2.28 s → 0.22 s (**10.4×**), medium 4.40 s → 0.41 s (**10.9×**), high 5.93 s → 0.48 s (**12.4×**),
  AS-003 long room 4.34 s → 0.27 s (**16.3×**), AS-015 5-sector studio 1.86 s → 0.20 s (**9.4×**).
  Upstream is the single-process Python reference; MyBRIR runs the Rust/WASM core across a worker pool in the browser.

<p align="center">
  <img src="media/readme/perf-dsp-briq-vs-effetune.png" alt="Bar chart: DSP time of upstream EffeTune SIMD WASM vs briq Rust/WASM for full chain, IR-only latency 1024, IR-only latency 0, PEQ only, and node creation — briq is 2.7× faster on the zero-latency IR path, 10.7× faster at node creation, and at parity on full chain and PEQ, with a 0.7 MB wasm binary vs 5.6 MB" width="100%">
</p>

- **DSP efficiency vs upstream EffeTune** (factory preset + reference BRIR, 5 s stereo render, 5-rep medians): briq is at parity on the realtime full chain (60.9 ms vs 57.3 ms) and 15-band PEQ (60.2 ms vs 57.3 ms), **2.7× faster on the zero-latency IR path** (52.3 ms vs 138.9 ms), and **10.7× faster at node creation** (4.4 ms vs 47.0 ms), with a **0.7 MB WASM binary vs 5.6 MB** (compile 0.9 ms vs 5.4 ms). The latency-1024 IR path is ~15% behind EffeTune (28.1 ms vs 24.0 ms).
- **Parallel by design:** elevation-partitioned worker sessions; DF calibration tiled by direction across every worker; SOFA IRs sharded per worker; independent spectrum-shaping tasks round-robin so they overlap.
- **Accuracy is gated, not hand-waved:** the WASM core targets the upstream ASH-Toolset pipeline and is verified against the golden fixtures in `golden/` (−89 … −112 dB rel. RMS across spaces, resolutions and export rates; exact frame counts, crop and peaks).
- **Real-time playback** runs on the briq Rust/WASM core (`native/briq`, SIMD128) in an AudioWorklet, golden-verified against the previous EffeTune reference engine at ≤ −127 dB rel. RMS; load/conversion failures surface explicitly instead of silently falling back.

### Performance contributions

The speedups above are contributions to the project by **tempora** (the 1.0.0 optimization PR: FFT stack, linearity pipeline, memory and sharding), layered on top of the upstream-equivalent pipeline (accuracy stays gated against `golden/`):

- **Rust/WASM engine core** (`native/ash-core`): packed real FFT and planned convolution, per-section SOS/filtfilt, FFT-based reflective Gaussian smoothing, f64 cepstral min-phase design, parametric-EQ Levenberg–Marquardt with analytic Jacobian, BS.1770 loudness and log-grid spectra mapping.
- **High-performance FFT stack**: `rustfft`/`realfft` with SIMD128, a pruned L1-resident 256→65536 real FFT for DF work, and a minimax pow-to-dB approximation for the 118M-call dB sums.
- **Linearity decomposition** of DF calibration, post-peak and capture: per-worker room + LF/EQ bases precomputed once, exact SOS ring-down on 256-sample HRIRs, small-FFT EQ convolution, O(1) suffix-max tail peak scans.
- **Parallel scheduling**: direction-tiled DF calibration and post-peak over a replicated grid, sharded SOFA uploads, room sectors split by azimuth across workers, stateless shaping tasks round-robin.
- **Memory & lifecycle**: zero-copy direct-write WASM buffers, lazy grid allocation, 6-worker cap, 2 min idle pool teardown with active-session refcount, Float32 listener IR storage.
- **Deterministic cold start**: versioned scripts/WASM are served from a disk app-shell cache (service worker precache on install + Cache Storage), catalog listeners/rooms from a parsed-dataset IndexedDB cache, and worker spawning overlaps dataset staging — so the first BRIR generation after a reload is as fast as a warm one regardless of CDN state, with no change to resident memory. The ash-core module also warms (fetch+compile, instance dropped) during listener load, and the prewarm pair spawns immediately instead of on idle.
- **Idle memory**: one-shot parsers and generation data are released instead of held — h5wasm is torn down after each SOFA parse (~30 MiB in heap snapshots), listener/room IRs are dropped to descriptors after synthesis and startup auto-load (reloaded from the parsed cache on demand), surround grid/BRIR-set data builds only on intent and drops on disable, the main-thread ash-core initializes lazily at first synthesis and drops its instance after each session, the CTF reference matrix is unpinned once staged into workers, the EffeTune loader's cached wasm bytes are cleared after live node creation (compiled module retained; ~5 MB), undo history keeps only the newest channel sets resident (older ones reload from their IDB blobs), and room sector data reloads on demand. Progress/meter DOM writes are throttled to ~10 fps so the main thread stays calm during generation and routing.
- **Off the main thread**: spectrum shaping, room-band normalization, sub-BRIR alignment, CTF reference averaging and parametric fitting run in the worker pool; the analyzer's octave smoothing runs in a main-thread WASM instance.

The upmix71 virtual-surround peak estimator (`computeUpmix71PeakDbFromIr`) was ported to the Rust/WASM core by **Shubham Mahajan** ([@imshubhamsocial](https://github.com/imshubhamsocial)), with an independent JS oracle test and the original JS path retained as fallback.

## Quick start

No build step, no bundler, no install:

```sh
python3 -m http.server 8123
# open http://127.0.0.1:8123/index.html
```

Press play — the template track auto-loads. First visit needs internet (Tailwind CDN + ASH datasets, cached in IndexedDB; a built-in catalog snapshot covers offline/catalog failures).

---

## Analyze & calibrate

Everything on one graph: compensated headphone response, EffeTune preset / Equalizer APO overlay, and 4ch true-stereo BRIR paths — played back live through the DSP chain.

- **Speaker targets** — Olive et al. (default), Olive trained/untrained, Floyd Toole, Harman, Toole Fig. 13(a), Raw flat, −1 dB/oct tilt — drawn dashed with a shaded **±2.5 dB bounds band**
- **Draw your EQ** right on the canvas (drag · Shift-drag = shelf · double-click or Delete = remove a node · right-click node = filter type · wheel = Q · right-drag = pan), or let **Auto EQ** steer broad tonal balance into the bounds while preserving narrow detail
- **15-band PEQ workbench** + pipeline utilities (Volume, Tilt, Crossfeed, Stereo Blend, Balance), Summing for BRIR channels
- Four independent slots: compensated headphone FR · `.effetune_preset` · 4ch BRIR `.wav` · Equalizer APO `.txt`
- **briq Rust/WASM worklet engine** (`native/briq`, published to `vendor/briq/`) does realtime playback and MUSHRA renders; the core is golden-verified against the previous EffeTune reference engine at ≤ −127 dB, and load/conversion failures surface explicitly instead of silently falling back
- Export: EffeTune preset, APO `.txt`, synthesized 4ch IR WAV, graph PNG, CSV

## ASH binaural studio

Synthesize your own 4ch BRIR in the browser, following upstream ASH-Toolset's `generate_integrated_brir` pipeline step for step.

<p align="center">
  <img src="media/readme/ash-studio.png" alt="ASH binaural studio: acoustic space and listener selection" width="440">
</p>

- **199 acoustic spaces** + dummy heads / human HRTF listeners from the ASH catalog — or your own `.sofa` / custom room
- Per-speaker azimuth/elevation/gain, direct-sound gain, room target, driver-to-ear interaction, LF extension
- **Generate BRIR** loads the result straight into the analyzer; **Export: BRIR** writes 4ch WAV (24-bit / 32-bit float, up to 192 kHz)
- Verified against upstream fixtures in `golden/` (≤1 PCM24 LSB across spaces, resolutions and export rates)

## MUSHRA studio

ITU-R BS.1534-style blind testing, rendered and loudness-matched (BS.1770) in-page:

<p align="center">
  <img src="media/readme/mushra-deck.png" alt="Blind MUSHRA deck: twelve shuffled stimuli A–L with 0–100 rating sliders" width="100%">
</p>

<p align="center">
  <img src="media/readme/mushra-results.png" alt="MUSHRA reveal: ranked results with LUFS match gains, calibration and anchor checks, one-click apply of the highest rated" width="100%">
</p>

- Three test modes: **EQ variations**, **Room/Listener variations**, and the full **EQ × Room/Listener** factorial
- Hidden reference + ITU anchor in every deck; stimuli are shuffled, loudness-matched, rating-only (0–100)
- **Reveal** ranks your scores, sanity-checks anchor/reference, and applies the winner to the analyzer in one click; export results as JSON

## Live audio routing

**Route any app's audio through the full DSP chain in real time** and monitor the processed result on your DAC or headphones. macOS example: point the source app at **BlackHole 2ch**, pick it as input here, choose your DAC as output.

<p align="center">
  <img src="media/readme/live-tab.png" alt="Live tab: input routing, output device selection, WASM engine readout with latency, details and power settings" width="100%">
</p>

- **Arbitrary input → processed output:** any input device (virtual loopback, interface, mic) through your headphone preset, BRIR and surround stage, out to any output device (Chromium `setSinkId`), with gain, safety limiter and live meters.
- **Runs on the briq Rust/WASM DSP engine** (in an AudioWorklet): engine + total latency readout, **IR latency** override (0–1024 samples), and live `setParam` patching so preset tweaks never rebuild the graph.
- **Self-healing routing:** verified sink-rebind/resume ladder recovers automatically after unplug/replug or device changes, plus a manual **Reset audio output** for wedged OS streams.
- **Power-aware:** meter fps, power saver, keep-awake and idle auto-suspend keep the always-on processing light.

---

## Reference files (`test_suite/`)

| File | Purpose |
|---|---|
| `BRIR_AS-043 … Flat….wav` | Reference 4ch BRIR (AS-043, +3.0 dB, Flat) validating synthesis/playback |
| `RED Olive et al.effetune_preset` | Reference EffeTune preset (Volume −5 dB → IR Reverb → PEQs → Balance) |
| `Truthear Zero_ RED Target - Headphones.com IEM DF.txt` | Example compensated DF measurement (480 pts) |
| `20 - 看花.flac` | Default playback template track (auto-loaded) |

<details>
<summary><strong>Project layout &amp; deeper notes</strong></summary>

```
index.html          All markup + CSS (theme tokens, panels) + script load order
js/                 Classic scripts sharing one global scope (see AGENTS.md)
  targets-and-state.js        Speaker targets, ±2.5 dB bounds, app state
  brir-fft-and-parsers.js     4ch BRIR WAV parser, FFT, EffeTune prepareIr port
  calculation-engine.js       Smoothing + full analyzer chain, target RMSE
  peq-workbench.js            15-band PEQ & APO workbench
  graph-rendering.js          Canvas graph (curves, target, bounds band)
  main-corrections.js         Auto EQ / main-corrections solving
  audio-engine.js             Playback graph, media/live input buses, mirror DSP
  mushra-loudness-and-generation.js  MUSHRA generation + BS.1770 matching
  mushra-audition.js          MUSHRA deck/reveal
  ash-toolset.js / ash-catalog.js  ASH fetchers + built-in catalog snapshot
  ash-synthesis.js            ASH 4ch BRIR synthesis (upstream order) + WAV export
  ash-shared-jobs.js          Grid/room jobs on shared WASM memory
  ash-worker.js / ash-worker-pool.js  Worker synthesis (pooled ash-core WASM)
  ash-webgpu-ahead.js            Renders the settings one change away on the GPU, ahead of the edit
  ash-webgpu.js                  Optional WebGPU calibration (WASM fallback)
  live-routing.js             Live input, output sink recovery, details/power
  briq-worklet.js             briq WASM engine bridge (native/briq, vendor/briq/)
  briq-program.js           Chain document -> briq program compiler
  briq-processor.js         briq AudioWorklet processor (not a page script)
  ui-tabs.js / theme.js    Tabs/popovers · Dark/light theme from the system
tests/              equivalence, worklet-equivalence and live-regression gates
golden/             Upstream ASH golden BRIRs + expectations (see golden/README.md)
```

ASH details worth knowing: datasets are fetched from the pinned upstream commit
`8e36665…` (ASH-Toolset v4.2.2) and cached in IndexedDB; most hosted SOFAs need a
CORS proxy (under Advanced) or a local `.sofa` upload, and generation fails
closed with an explicit message if data can't be fetched. Defaults follow
upstream (direct gain +3.0 dB, ±30° ITU stereo) with local preferences for export
rate (48 kHz), room target (Flat) and spatial resolution (High). One documented
deviation: parametric-EQ calibration uses a Levenberg–Marquardt fit where
upstream's scipy run stops under-converged (≤2.2 dB worst-band — see
`golden/README.md`).

Compatibility: WebAudio required; use headphones for meaningful playback/MUSHRA
results. Number fields show OS-locale decimal separators while stored values
always use `.` — normal browser behaviour.

</details>

## Credits & License

ASH-Toolset synthesis follows upstream by Shanon Pearce; SOFA/HRTF data via
[sofacoustics.org](https://sofacoustics.org) and the ASH catalog labs; DSP
semantics from EffeTune; speaker targets after Olive, Toole/Floyd and Harman.
Performance optimization contributions by **tempora**.
upmix71 peak-estimator WASM port by **Shubham Mahajan** ([@imshubhamsocial](https://github.com/imshubhamsocial)).
UI/theming adapted from [palipeli/pubicStaticBlog](https://github.com/palipeli/pubicStaticBlog).
Link-preview image: `media/social-card.png`.

MyBRIR is free software under the **GNU Affero General Public License v3.0** —
see [`LICENSE`](LICENSE). Third-party components retain their own licenses.
