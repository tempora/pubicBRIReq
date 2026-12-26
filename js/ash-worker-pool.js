/**
 * Main-thread side of the ASH worker pool (js/ash-worker.js).
 *
 * Workers keep their part of the grid and room resident between stages: grid
 * building is partitioned by elevation; DF calibration, export peak and
 * capture pairs by azimuth range. Each session owns its workers. Any failure
 * (no Worker support, script error, task exception) aborts the generation.
 */
const ASH_WORKER_SCRIPT_VERSION = (() => {
  try {
    const src = (document.currentScript && document.currentScript.src) || "";
    const m = src.match(/[?&]v=([^&]+)/);
    return m ? m[1] : "";
  } catch (_) {
    return "";
  }
})();

const ashWorkerPool = { recs: null, nextId: 1 };
let ashPrewarmed = false;

// Main-thread ash-core instance for the synchronous analyzer path
// (js/calculation-engine.js octave smoothing; recalculateAll is synchronous app-wide, so a
// worker round-trip would dominate the ~1 ms compute). The JS kernel in
// js/calculation-engine.js is retained ONLY as bootstrap until the lazy first-synthesis load
// completes (and if load fails); once ready, applyOctaveSmoothingWasm
// delegates here.
const ashMainCoreState = { ex: null, mod: null, ready: null, failed: false };
function ashDetectMainSimd() {
  try {
    return WebAssembly.validate(new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
      0x03, 0x02, 0x01, 0x00,
      0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x0b
    ]));
  } catch (_) { return false; }
}
// Disk-backed WASM cache (Cache Storage). The deployment serves assets
// with `must-revalidate`, so a plain fetch revalidates on every load and
// its timing varies with CDN/network state; cache entries bypass that and
// survive hard reloads (they are storage, not HTTP cache). Deliberately
// NOT paired with worker retention: on a hit the bytes are streamed from
// the cached Response into WebAssembly.compileStreaming and no ArrayBuffer
// copy is kept in the JS heap. The ?v= cache-buster plus the in-WASM ABI
// check guard against stale entries.
const ASH_CORE_CACHE_NAME = "ash-core-v2";
async function openWasmCache() {
  try {
    if (typeof caches === "undefined") return null;
    return await caches.open(ASH_CORE_CACHE_NAME);
  } catch (_) {
    return null;
  }
}
// Returns a Response (from cache or network), or throws on network failure.
async function fetchWasmResponse(url) {
  const cache = await openWasmCache();
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) return hit;
    } catch (_) {}
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`WASM fetch failed (${res.status})`);
  if (cache) { try { await cache.put(url, res.clone()); } catch (_) {} }
  return res;
}
async function fetchWasmBytes(url) {
  const res = await fetchWasmResponse(url);
  return await res.arrayBuffer();
}

// The module with its memory declared shared, so that workers can read and
// write the main core's buffers. Only the main thread runs code on them.
function ashWithSharedMemory(bytes) {
  const src = new Uint8Array(bytes);
  let at = 8;
  const uleb = () => {
    let v = 0, shift = 0, b;
    do { b = src[at++]; v += (b & 127) * 2 ** shift; shift += 7; } while (b & 128);
    return v;
  };
  const enc = (v) => { const out = []; do { out.push((v & 127) | (v > 127 ? 128 : 0)); v = Math.floor(v / 128); } while (v); return out; };
  while (at < src.length) {
    const start = at, id = src[at++], size = uleb(), end = at + size;
    if (id === 5) {
      at += 2; // one memory, flags
      const section = [1, 3, ...enc(uleb()), ...enc(65536)];
      return new Blob([src.subarray(0, start), Uint8Array.of(5, section.length, ...section), src.subarray(end)], { type: "application/wasm" });
    }
    at = end;
  }
  throw new Error("ash-core has no memory section");
}
const ashCanShare = () => Boolean(globalThis.crossOriginIsolated && typeof SharedArrayBuffer === "function" && Atomics.waitAsync);

function initAshMainCore() {
  if (ashMainCoreState.ex) return Promise.resolve(ashMainCoreState.ex);
  // Re-instantiate after an idle drop (session.release): the compiled
  // Module is kept for worker sharing, only the Instance (linear memory)
  // was released. Instantiation is ~ms and needs no fetch/compile.
  if (ashMainCoreState.mod) {
    try {
      const instance = new WebAssembly.Instance(ashMainCoreState.mod, {});
      instance.exports.init();
      ashMainCoreState.ex = instance.exports;
      ashMainCoreState.scratchIn = null;
      ashMainCoreState.scratchOut = null;
      ashMainCoreState.scratchCap = 0;
      return Promise.resolve(ashMainCoreState.ex);
    } catch (_) { /* fall through to the load path */ }
  }
  if (ashMainCoreState.failed) return Promise.resolve(null);
  if (!ashMainCoreState.ready) {
    ashMainCoreState.ready = (async () => {
      try {
        // SIMD-only build (scalar variants dropped): hard-require simd128.
        if (!ashDetectMainSimd()) throw new Error("ash-core requires WebAssembly SIMD (simd128) — please use a current browser");
        const file = "ash-core-simd.wasm";
        const qs = ASH_WORKER_SCRIPT_VERSION ? `?v=${ASH_WORKER_SCRIPT_VERSION}` : "";
        const url = new URL(`vendor/ash-core/${file}${qs}`, document.baseURI).href;
        let res = await fetchWasmResponse(url);
        if (ashCanShare()) res = new Response(ashWithSharedMemory(await res.arrayBuffer()));
        let mod;
        if (typeof WebAssembly.compileStreaming === "function") {
          try { mod = await WebAssembly.compileStreaming(res.clone()); } catch (_) { mod = null; }
        }
        if (!mod) {
          // Drop the byte buffer immediately after compiling: the module
          // (V8 code space) is all we keep.
          const bytes = await res.arrayBuffer();
          mod = await WebAssembly.compile(bytes);
        }
        const instance = await WebAssembly.instantiate(mod, {});
        const ex = instance.exports;
        if (!ex || typeof ex.abi_version !== "function" || ex.abi_version() !== 2) throw new Error("ash-core ABI mismatch (want 2)");
        ex.init();
        ashMainCoreState.mod = mod;
        ashMainCoreState.ex = ex;
        for (const rec of ashWorkerPool.recs || []) rec.share();
        return ex;
      } catch (err) {
        ashMainCoreState.failed = true;
        try { console.warn("ash-core main-thread unavailable:", err); } catch (_) {}
        try { if (typeof showToast === "function") showToast(`Audio engine core unavailable: ${err?.message || err}`, "error"); } catch (_) {}
        return null;
      }
    })();
  }
  return ashMainCoreState.ready;
}
// The main-thread Instance is RETAINED for the page lifetime once created:
// the synchronous analyzer/IR-prep paths (recalculateAll, prepareBrirEffeTune,
// spectra) have no JS fallbacks (2026-12-24 round 2), so dropping it after a
// synthesis session broke every subsequent recalc/playback until re-init.
// Idle cost is one instance's linear memory (boot gate retains it anyway);
// workers still tear down on release/idle.

// Warm the compiled Module early (listener-load time): fetch+compile overlaps
// the dataset load and workers spawned later receive the shared Module.
function warmAshCoreModule() {
  if (ashMainCoreState.mod || ashMainCoreState.ready) return ashMainCoreState.ready;
  return initAshMainCore();
}
function showToast(message, type = "info", replaceId = null) {
  const container = document.getElementById("toastContainer");
  if (!container) return;
  // Repeated generations update one notification instead of animating a stack.
  const current = replaceId && document.getElementById(replaceId);
  if (current && current.parentNode === container) {
    current.textContent = message;
    current.refresh();
    return;
  }
  const styles = {
    success: "bg-ink/10 border-ink/40 text-ink",
    error: "bg-accent/[0.22] border-accent/45 text-accent",
    warn: "bg-warn/[0.22] border-warn/45 text-warn",
    info: "bg-ink/10 border-ink/40 text-ink"
  };
  const el = document.createElement("div");
  el.className = `pointer-events-auto lg-pill px-4 py-2.5 text-xs font-medium transition-all duration-300 max-w-sm ${styles[type] || styles.info}`;
  el.style.transform = "translateY(10px) scale(0.96)";
  el.style.opacity = "0";
  el.textContent = message;
  container.appendChild(el);
  requestAnimationFrame(() => {
    el.style.opacity = "1";
    el.style.transform = "translateY(0) scale(1)";
  });
  if (replaceId) el.id = replaceId;
  let timer;
  el.refresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (replaceId) el.removeAttribute("id");
      el.style.opacity = "0";
      el.style.transform = "translateY(8px) scale(0.96)";
      setTimeout(() => el.remove(), 260);
    }, 3600);
  };
  el.refresh();
}

// Returns true once per `ms` window — callers await a UI yield when it
// fires, keeping meters/progress responsive during long synchronous loops.
// Scheduling only: does not affect any computed values.
// DSP design/evaluation delegates (formerly js/dsp-utilities.js, deleted
// with the boot gate: ash-core is awaited before first use).
function computeBiquadCoeffs(type, f0, gainDb, q, fs) {
  const t = (type || "pk").toLowerCase();
  if (RBJ_TYPE_CODE_MAP[t] !== undefined) {
    const wc = designBiquadWasm(RBJ_TYPE_CODE_MAP[t], f0, gainDb, q, fs);
    if (wc) return wc;
  }
  throw new Error("ash-core unavailable (biquad design)");
}
function computeFirstOrderShelfCoeffs(fc, gainDb, fs) {
  const wc = firstOrderShelfWasm(fc, gainDb, fs);
  if (wc) return wc;
  throw new Error("ash-core unavailable (first-order shelf design)");
}
function evalFirstOrderIirMagDb(c, f, fs) {
  const w = evalFirstOrderDbWasm(c.b0, c.b1, c.a1, f, fs);
  if (w !== null && w !== undefined) return w;
  throw new Error("ash-core unavailable (first-order evaluation)");
}
function createLogPchipInterpolator(rawPoints) {
  if (!rawPoints || !rawPoints.length) return () => 0.0;
  return function evalAt(freq) {
    const r = evalPchipBatchWasm(rawPoints, [freq]);
    if (r) return r[0];
    throw new Error("ash-core unavailable (PCHIP evaluation)");
  };
}
function evalTiltEqGridDb(f0, sl, fs) {
  const out = new Float64Array(GRID_SIZE);
  if (Math.abs(sl) <= 1e-6) return out;
  const pivot = Math.max(1.0, Number(f0) || 1000.0);
  const shelfFreqs = [28, 79, 224, 632, 1789, 5060, 14310];
  const shelfGainDb = Math.max(-24, Math.min(24, 1.5 * sl));
  const shelves = shelfFreqs.map((fc) => computeFirstOrderShelfCoeffs(fc, shelfGainDb, fs));
  let cascade1kDb = 0.0;
  for (const s of shelves) cascade1kDb += evalFirstOrderIirMagDb(s, 1000.0, fs);
  const target1kDb = sl * Math.log2(1000.0 / pivot);
  const trimDb = Math.max(-36, Math.min(36, target1kDb - cascade1kDb));
  const coeffFlat = new Float64Array(shelves.length * 3);
  shelves.forEach((s, i) => { coeffFlat[i * 3] = s.b0; coeffFlat[i * 3 + 1] = s.b1; coeffFlat[i * 3 + 2] = s.a1; });
  if (evalTiltGridDbWasm(coeffFlat, trimDb, freqGrid, fs, out)) return out;
  throw new Error("ash-core unavailable (tilt grid evaluation)");
}
function evalCrossfeedGridDb(lv, dl, lf, fs) {
  const out = new Float64Array(GRID_SIZE);
  const xGain = Math.pow(10.0, (lv ?? -7.8) / 20.0);
  const fc = Math.max(20, Math.min(fs * 0.48, lf ?? 634));
  const K = Math.tan((Math.PI * fc) / fs);
  const b0 = K / (1.0 + K);
  const a1 = (K - 1.0) / (1.0 + K);
  if (evalCrossfeedGridDbWasm(xGain * xGain, b0, a1, freqGrid, fs, out)) return out;
  throw new Error("ash-core unavailable (crossfeed grid evaluation)");
}
function makeUiYieldTimer(ms = 12) {
  let nextAt = performance.now() + ms;
  return () => {
    const now = performance.now();
    if (now < nextAt) return false;
    nextAt = now + ms;
    return true;
  };
}

function convolveF32MainWasm(a, b, outLen) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.convolve_f32 !== "function") return null;
  const aLen = a.length, bLen = b.length;
  const oLen = outLen != null ? outLen : (aLen + bLen - 1);
  if (!aLen || !bLen || !oLen) return new Float64Array(oLen);
  const aPtr = ex.alloc_bytes(aLen * 4);
  const bPtr = ex.alloc_bytes(bLen * 4);
  const oPtr = ex.alloc_bytes(oLen * 4);
  try {
    new Float32Array(ex.memory.buffer, aPtr, aLen).set(a);
    new Float32Array(ex.memory.buffer, bPtr, bLen).set(b);
    ex.convolve_f32(aPtr, aLen, bPtr, bLen, oPtr, oLen);
    return Float64Array.from(new Float32Array(ex.memory.buffer, oPtr, oLen));
  } finally {
    try { ex.free_bytes(aPtr, aLen * 4); } catch (_) {}
    try { ex.free_bytes(bPtr, bLen * 4); } catch (_) {}
    try { ex.free_bytes(oPtr, oLen * 4); } catch (_) {}
  }
}

function sosFilterMainWasm(arr, sosSections, zeroPhase) {
  const ex = ashMainCoreState.ex;
  if (!ex || !sosSections || !sosSections.length) return null;
  const n = arr.length;
  if (!n) return new Float64Array(0);
  const sFlat = new Float64Array(sosSections.length * 5);
  for (let i = 0; i < sosSections.length; i++) {
    const s = sosSections[i];
    sFlat[i * 5] = s.b0; sFlat[i * 5 + 1] = s.b1; sFlat[i * 5 + 2] = s.b2; sFlat[i * 5 + 3] = s.a1; sFlat[i * 5 + 4] = s.a2;
  }
  const dPtr = ex.alloc_bytes(n * 4);
  const sPtr = ex.alloc_bytes(sFlat.byteLength);
  try {
    new Float32Array(ex.memory.buffer, dPtr, n).set(arr);
    new Float64Array(ex.memory.buffer, sPtr, sFlat.length).set(sFlat);
    if (zeroPhase) ex.sos_filtfilt_inplace(dPtr, n, sPtr, sosSections.length);
    else ex.sos_filter_inplace(dPtr, n, sPtr, sosSections.length);
    return Float64Array.from(new Float32Array(ex.memory.buffer, dPtr, n));
  } finally {
    try { ex.free_bytes(dPtr, n * 4); } catch (_) {}
    try { ex.free_bytes(sPtr, sFlat.byteLength); } catch (_) {}
  }
}

// Run `fn` with scratch space on the main-thread core's heap: `put(array)`
// copies an array in, `out(Type, n)` reserves output; both return pointers.
function withAshMainHeap(fn) {
  const ex = ashMainCoreState.ex;
  const held = [];
  const alloc = (bytes) => {
    const ptr = ex.alloc_bytes(bytes);
    held.push([ptr, bytes]);
    return ptr;
  };
  const heap = {
    put(arr) {
      const ptr = alloc(arr.byteLength);
      new arr.constructor(ex.memory.buffer, ptr, arr.length).set(arr);
      return ptr;
    },
    out: (Type, n) => alloc(n * Type.BYTES_PER_ELEMENT),
    read: (Type, ptr, n) => new Type(ex.memory.buffer, ptr, n).slice(),
  };
  try {
    return fn(ex, heap);
  } finally {
    for (const [ptr, bytes] of held) ex.free_bytes(ptr, bytes);
  }
}
const _ashMainRsTapsCache = new Map();
function gcdAsh(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b !== 0) { const t = a % b; a = b; b = t; }
  return a || 1;
}
// Polyphase plan for a rate change ({ up: 1, down: 1 } = none), or null.
function ashResamplePlan(srcFs, dstFs) {
  let up = Math.round(dstFs), down = Math.round(srcFs);
  const g = gcdAsh(up, down);
  up = Math.trunc(up / g); down = Math.trunc(down / g);
  if (up === 1 && down === 1) return { up, down };
  const maxRate = Math.max(up, down);
  const halfLen = 10 * maxRate;
  const key = `${up}/${down}`;
  let taps = _ashMainRsTapsCache.get(key);
  if (!taps) {
    const h = kaiserLowpassMainWasm(2 * halfLen + 1, 1 / maxRate, 5.0);
    if (!h) return null;
    for (let i = 0; i < h.length; i++) h[i] *= up;
    taps = Float32Array.from(h);
    _ashMainRsTapsCache.set(key, taps);
  }
  return { up, down, halfLen, taps };
}

function resampleExactMainWasm(arr, srcFs, dstFs) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.resample_poly !== "function" || srcFs === dstFs) return null;
  const plan = ashResamplePlan(srcFs, dstFs);
  if (!plan) return null;
  const { up, down, halfLen, taps } = plan;
  if (up === 1 && down === 1) return Float32Array.from(arr);
  const nIn = arr.length;
  const nOut = Math.floor((nIn * up) / down) + ((nIn * up) % down !== 0 ? 1 : 0);
  const targetLen = roundHalfEven((nIn * dstFs) / srcFs);
  const xPtr = ex.alloc_bytes(nIn * 4);
  const tPtr = ex.alloc_bytes(taps.byteLength);
  const oCap = Math.max(nOut, targetLen);
  const oPtr = ex.alloc_bytes(oCap * 4);
  try {
    new Float32Array(ex.memory.buffer, xPtr, nIn).set(arr);
    new Float32Array(ex.memory.buffer, tPtr, taps.length).set(taps);
    ex.resample_poly(xPtr, nIn, tPtr, taps.length, up, down, halfLen, oPtr, nOut);
    const out = new Float32Array(targetLen);
    out.set(new Float32Array(ex.memory.buffer, oPtr, Math.min(nOut, targetLen)));
    return out;
  } finally {
    try { ex.free_bytes(xPtr, nIn * 4); } catch (_) {}
    try { ex.free_bytes(tPtr, taps.byteLength); } catch (_) {}
    try { ex.free_bytes(oPtr, oCap * 4); } catch (_) {}
  }
}

function applyOctaveSmoothingWasm(dbArr, octaves, domain = "power") {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.octave_smoothing !== "function") return null;
  try {
    const n = dbArr.length;
    if (!n || typeof freqGrid === "undefined" || freqGrid.length < 2) return null;
    // Mirror the JS early exits without paying FFI/allocation cost:
    // smoothing effectively off -> let the JS kernel just copy.
    if (!octaves || octaves <= 1e-5) return null;
    const stepOct = Math.log2(freqGrid[1] / freqGrid[0]);
    const sigmaBins = (octaves / (2.0 * Math.sqrt(2.0 * Math.LN2))) / stepOct;
    if (!(sigmaBins >= 0.25)) return null;
    // Reused scratch (main thread is single-threaded; results are copied
    // out before returning, so callers own their arrays).
    const need = n * 8;
    if (!ashMainCoreState.scratchIn || ashMainCoreState.scratchCap < need) {
      if (ashMainCoreState.scratchIn) {
        try { ex.free_bytes(ashMainCoreState.scratchIn, ashMainCoreState.scratchCap); } catch (_) {}
        try { ex.free_bytes(ashMainCoreState.scratchOut, ashMainCoreState.scratchCap); } catch (_) {}
      }
      ashMainCoreState.scratchIn = ex.alloc_bytes(need);
      ashMainCoreState.scratchOut = ex.alloc_bytes(need);
      ashMainCoreState.scratchCap = need;
    }
    const inPtr = ashMainCoreState.scratchIn;
    const outPtr = ashMainCoreState.scratchOut;
    new Float64Array(ex.memory.buffer, inPtr, n).set(dbArr);
    ex.octave_smoothing(inPtr, n, stepOct, octaves, domain === "power" ? 1 : 0, outPtr);
    return Float64Array.from(new Float64Array(ex.memory.buffer, outPtr, n));
  } catch (err) {
    try { console.warn("ash-core octave smoothing failed, JS kernel:", err); } catch (_) {}
    return null;
  }
}

// ---- Analyzer kernels (ash-core additive exports, js/dsp-utilities.js + js/brir-fft-and-parsers.js ports) ----
// Synchronous main-thread wrappers: return false/null only when the instance
// is not live yet (boot compile window, or hard load failure). Callers treat
// a miss as a hard error — the instance is retained for the page lifetime
// once loaded (no JS kernels remain).
// Scratch/trig tables are cached by array identity in grow-only WASM slots.
function ashAnalyzerState(ex) {
  let s = ashMainCoreState.analyzerScratch;
  if (!s || s.ex !== ex) {
    s = ashMainCoreState.analyzerScratch = { ex, slots: {}, trigKey: null, trigPtrs: null, freqKey: null, freqLen: 0, freqPtr: 0 };
  }
  return s;
}
function ashScratchSlot(ex, name, need) {
  const s = ashAnalyzerState(ex);
  let slot = s.slots[name];
  if (!slot || slot.cap < need) {
    if (slot) { try { ex.free_bytes(slot.ptr, slot.cap); } catch (_) {} }
    slot = s.slots[name] = { ptr: ex.alloc_bytes(need), cap: need };
  }
  return slot.ptr;
}
function ashTrigPtrs(ex, cosW, sinW, cos2W, sin2W, n) {
  const s = ashAnalyzerState(ex);
  const key = s.trigKey;
  if (key && key[0] === cosW && key[1] === sinW && key[2] === cos2W && key[3] === sin2W && key[4] === n) return s.trigPtrs;
  if (s.trigPtrs) { for (const p of s.trigPtrs) { try { ex.free_bytes(p.ptr, p.cap); } catch (_) {} } }
  const arrs = [cosW, sinW, cos2W, sin2W];
  s.trigPtrs = arrs.map((a) => {
    const ptr = ex.alloc_bytes(n * 8);
    new Float64Array(ex.memory.buffer, ptr, n).set(a.subarray(0, n));
    return { ptr, cap: n * 8 };
  });
  s.trigKey = [cosW, sinW, cos2W, sin2W, n];
  return s.trigPtrs;
}
function ashFreqPtr(ex, freqs) {
  const s = ashAnalyzerState(ex);
  if (s.freqKey === freqs && s.freqLen === freqs.length) return s.freqPtr;
  if (s.freqPtr) { try { ex.free_bytes(s.freqPtr, s.freqCap); } catch (_) {} }
  const ptr = ex.alloc_bytes(freqs.length * 8);
  new Float64Array(ex.memory.buffer, ptr, freqs.length).set(freqs);
  s.freqKey = freqs; s.freqLen = freqs.length; s.freqPtr = ptr; s.freqCap = freqs.length * 8;
  return ptr;
}
function evalBiquadGridDbWasm(c, cosW, sinW, cos2W, sin2W, out, accumulate) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.eval_biquad_grid_db !== "function") return false;
  try {
    const n = out.length;
    const t = ashTrigPtrs(ex, cosW, sinW, cos2W, sin2W, n);
    const cPtr = ashScratchSlot(ex, "bqCoeff", 40);
    const oPtr = ashScratchSlot(ex, "bqOut", n * 8);
    new Float64Array(ex.memory.buffer, cPtr, 5).set([c.b0, c.b1, c.b2, c.a1, c.a2]);
    if (accumulate) new Float64Array(ex.memory.buffer, oPtr, n).set(out);
    ex.eval_biquad_grid_db(cPtr, t[0].ptr, t[1].ptr, t[2].ptr, t[3].ptr, n, oPtr, accumulate ? 1 : 0);
    out.set(new Float64Array(ex.memory.buffer, oPtr, n));
    return true;
  } catch (_) { return false; }
}
function evalBiquadGridDbFreqsWasm(c, freqs, fs, out, accumulate) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.eval_biquad_grid_db_freqs !== "function") return false;
  try {
    const n = out.length;
    const fPtr = ashFreqPtr(ex, freqs);
    const cPtr = ashScratchSlot(ex, "bqCoeff", 40);
    const oPtr = ashScratchSlot(ex, "bqOut", n * 8);
    new Float64Array(ex.memory.buffer, cPtr, 5).set([c.b0, c.b1, c.b2, c.a1, c.a2]);
    if (accumulate) new Float64Array(ex.memory.buffer, oPtr, n).set(out);
    ex.eval_biquad_grid_db_freqs(cPtr, fPtr, fs, n, oPtr, accumulate ? 1 : 0);
    out.set(new Float64Array(ex.memory.buffer, oPtr, n));
    return true;
  } catch (_) { return false; }
}
function evalTiltGridDbWasm(coeffFlat, trimDb, freqs, fs, out) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.eval_tilt_grid_db !== "function") return false;
  try {
    const n = out.length;
    const fPtr = ashFreqPtr(ex, freqs);
    const cPtr = ashScratchSlot(ex, "tiltCoeff", coeffFlat.length * 8);
    const oPtr = ashScratchSlot(ex, "tiltOut", n * 8);
    new Float64Array(ex.memory.buffer, cPtr, coeffFlat.length).set(coeffFlat);
    ex.eval_tilt_grid_db(cPtr, coeffFlat.length / 3, fPtr, fs, trimDb, n, oPtr);
    out.set(new Float64Array(ex.memory.buffer, oPtr, n));
    return true;
  } catch (_) { return false; }
}
function evalCrossfeedGridDbWasm(xGainSq, b0, a1, freqs, fs, out) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.eval_crossfeed_grid_db !== "function") return false;
  try {
    const n = out.length;
    const fPtr = ashFreqPtr(ex, freqs);
    const oPtr = ashScratchSlot(ex, "xfOut", n * 8);
    ex.eval_crossfeed_grid_db(xGainSq, b0, a1, fPtr, fs, n, oPtr);
    out.set(new Float64Array(ex.memory.buffer, oPtr, n));
    return true;
  } catch (_) { return false; }
}
// Main-corrections optimizer evaluation (js/main-corrections.js
// evaluateBands): one WASM call per candidate replaces the per-band eval
// loop + JS accumulation. Returns {loss, outCount, maxErrIdx,
// maxErrSigned} or null (JS fallback). bandsFlat: [f, g, q, typeCode]*n
// with typeCode 0=pk, 1=ls, 2=hs.
function fitEvalBandsWasm(lockedAvg, bMid, freqWeight, freqsSub, fs, bandsFlat, is1kMask, useAnchor, n1k) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.fit_eval_bands !== "function") return null;
  try {
    const n = lockedAvg.length;
    const stageF64 = (name, arr) => {
      const ptr = ashScratchSlot(ex, name, Math.max(8, arr.length * 8));
      new Float64Array(ex.memory.buffer, ptr, arr.length).set(arr);
      return ptr;
    };
    const lPtr = stageF64("fitLocked", lockedAvg);
    const tPtr = stageF64("fitTarget", bMid);
    const wPtr = stageF64("fitWeight", freqWeight);
    const fPtr = ashFreqPtr(ex, freqsSub);
    const bPtr = stageF64("fitBands", bandsFlat);
    let mPtr = 0;
    if (useAnchor) {
      mPtr = ashScratchSlot(ex, "fitMask", n * 4);
      new Int32Array(ex.memory.buffer, mPtr, n).set(is1kMask);
    }
    const oPtr = ashScratchSlot(ex, "fitOut", 32);
    const ok = ex.fit_eval_bands(lPtr, tPtr, wPtr, fPtr, fs, n, bPtr, bandsFlat.length / 4, mPtr, useAnchor ? 1 : 0, n1k, oPtr);
    if (!ok) return null;
    const out = new Float64Array(ex.memory.buffer, oPtr, 4);
    return { loss: out[0], outCount: out[1], maxErrIdx: out[2], maxErrSigned: out[3] };
  } catch (_) { return null; }
}
// WAV decode (ash-core wav_info/wav_decode; js/brir-fft-and-parsers.js
// parseWavBuffer semantics, identical error messages). Throws on any
// failure (no JS decode fallback — ash-core is mandatory; its module is
// disk-cached after first load). Returns flat planar f32 channels.
async function decodeWavMainWasm(arrayBuffer) {
  const ex = await initAshMainCore();
  if (!ex || typeof ex.wav_info !== "function" || typeof ex.wav_decode !== "function") {
    throw new Error("ash-core unavailable for WAV decode");
  }
  const bytes = new Uint8Array(arrayBuffer);
  let inPtr = 0, metaPtr = 0, outPtr = 0, outBytes = 0;
  const freeAll = () => {
    try { if (inPtr) ex.free_bytes(inPtr, Math.max(8, bytes.byteLength)); } catch (_) {}
    try { if (metaPtr) ex.free_bytes(metaPtr, 64); } catch (_) {}
    try { if (outPtr) ex.free_bytes(outPtr, outBytes); } catch (_) {}
  };
  try {
    inPtr = ex.alloc_bytes(Math.max(8, bytes.byteLength));
    new Uint8Array(ex.memory.buffer, inPtr, bytes.byteLength).set(bytes);
    metaPtr = ex.alloc_bytes(64);
    const rc = ex.wav_info(inPtr, bytes.byteLength, metaPtr);
    const meta = new Float64Array(ex.memory.buffer, metaPtr, 8);
    const [sampleRate, numChannels, numFrames, audioFormat, bitsPerSample, dataOffset, frameBytes, bytesPerSample] = meta;
    if (rc === 1) throw new Error("File is too small to be a valid RIFF WAV.");
    if (rc === 2) throw new Error("Invalid RIFF/WAVE header.");
    if (rc === 3) throw new Error("Missing audio data or fmt chunk in WAV file.");
    if (rc !== 0) throw new Error(`Unsupported WAV encoding: format=${audioFormat}, bits=${bitsPerSample}`);
    const code = ex.wav_format_code(audioFormat, bitsPerSample);
    if (code < 0 && numFrames > 0) throw new Error(`Unsupported WAV encoding: format=${audioFormat}, bits=${bitsPerSample}`);
    outBytes = Math.max(8, numChannels * numFrames * 4);
    outPtr = ex.alloc_bytes(outBytes);
    ex.wav_decode(inPtr, bytes.byteLength, outPtr, numFrames, numChannels, dataOffset, frameBytes, bytesPerSample, code);
    const mem = ex.memory.buffer;
    const channels = [];
    for (let c = 0; c < numChannels; c++) {
      channels.push(Float32Array.from(new Float32Array(mem, outPtr + c * numFrames * 4, numFrames)));
    }
    return { sampleRate, numChannels, numFrames, channels };
  } finally {
    freeAll();
  }
}
// 4ch WAV encode (ash-core wav_encode_4ch; byte-identical to the former
// JS encoder). Returns an ArrayBuffer or null when unavailable.
async function encode4chWavMainWasm(channels, sampleRate, isFloat, clampToUnit) {
  const ex = await initAshMainCore();
  if (!ex || typeof ex.wav_encode_4ch !== "function" || !channels || channels.length < 4 || !channels[0]?.length) return null;
  const frames = channels[0].length;
  const cap = 44 + frames * (isFloat ? 16 : 12);
  let inPtr = 0, outPtr = 0;
  try {
    inPtr = ex.alloc_bytes(16 * frames);
    const flat = new Float32Array(ex.memory.buffer, inPtr, 4 * frames);
    for (let c = 0; c < 4; c++) flat.set(channels[c].subarray(0, frames), c * frames);
    outPtr = ex.alloc_bytes(cap);
    const n = ex.wav_encode_4ch(inPtr, frames, sampleRate, isFloat ? 1 : 0, clampToUnit ? 1 : 0, outPtr, cap);
    if (!(n > 0)) return null;
    return new Uint8Array(ex.memory.buffer, outPtr, n).slice().buffer;
  } catch (_) {
    return null;
  } finally {
    try { if (inPtr) ex.free_bytes(inPtr, 16 * frames); } catch (_) {}
    try { if (outPtr) ex.free_bytes(outPtr, cap); } catch (_) {}
  }
}
// RBJ design (ash-core design_biquad; js/dsp-utilities.js
// computeBiquadCoeffs semantics incl. clamps/defaults). Returns
// {b0,b1,b2,a1,a2} or null (JS fallback).
function designBiquadWasm(typeCode, f0, gainDb, q, fs) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.design_biquad !== "function") return null;
  try {
    const oPtr = ashScratchSlot(ex, "rbjOut", 40);
    if (!ex.design_biquad(typeCode, Number(f0) || 0, Number(gainDb) || 0, Number(q) || 0, fs, oPtr)) return null;
    const o = new Float64Array(ex.memory.buffer, oPtr, 5);
    return { b0: o[0], b1: o[1], b2: o[2], a1: o[3], a2: o[4] };
  } catch (_) { return null; }
}
function firstOrderShelfWasm(fc, gainDb, fs) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.first_order_shelf !== "function") return null;
  try {
    const oPtr = ashScratchSlot(ex, "shelfOut", 24);
    if (!ex.first_order_shelf(Number(fc) || 0, Number(gainDb) || 0, fs, oPtr)) return null;
    const o = new Float64Array(ex.memory.buffer, oPtr, 3);
    return { b0: o[0], b1: o[1], a1: o[2] };
  } catch (_) { return null; }
}
// PCHIP batch eval over query freqs (ash-core pchip_eval_batch mirrors
// createLogPchipInterpolator incl. filter/sort/dedup). Null -> JS fallback.
function evalPchipBatchWasm(points, queries) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.pchip_eval_batch !== "function" || !points || !points.length || !queries?.length) return null;
  try {
    const n = points.length;
    const pf = new Float64Array(n), pdb = new Float64Array(n);
    for (let i = 0; i < n; i++) { pf[i] = points[i].f; pdb[i] = points[i].db; }
    const stage = (name, arr) => {
      const ptr = ashScratchSlot(ex, name, Math.max(8, arr.length * 8));
      new Float64Array(ex.memory.buffer, ptr, arr.length).set(arr);
      return ptr;
    };
    const fPtr = stage("pchipF", pf), dPtr = stage("pchipDb", pdb), qPtr = stage("pchipQ", queries);
    const oPtr = ashScratchSlot(ex, "pchipO", Math.max(8, queries.length * 8));
    if (!ex.pchip_eval_batch(fPtr, dPtr, n, qPtr, queries.length, oPtr)) return null;
    return Float64Array.from(new Float64Array(ex.memory.buffer, oPtr, queries.length));
  } catch (_) { return null; }
}
// Full coordinate descent in ash-core (fit_optimize; identical candidate
// order/acceptance to js/main-corrections.js). bandsFlat [f,g,q,typeCode]*n
// is copied in/out; returns metrics {loss,outCount,maxErrIdx,maxErrSigned}
// or null (JS fallback).
function fitOptimizeWasm(lockedAvg, bMid, freqWeight, freqsSub, fs, bandsFlat, is1kMask, useAnchor, n1k, passes) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.fit_optimize !== "function") return null;
  try {
    const n = lockedAvg.length;
    const stageF64 = (name, arr) => {
      const ptr = ashScratchSlot(ex, name, Math.max(8, arr.length * 8));
      new Float64Array(ex.memory.buffer, ptr, arr.length).set(arr);
      return ptr;
    };
    const lPtr = stageF64("fitLocked", lockedAvg);
    const tPtr = stageF64("fitTarget", bMid);
    const wPtr = stageF64("fitWeight", freqWeight);
    const fPtr = ashFreqPtr(ex, freqsSub);
    const bPtr = stageF64("fitBands", bandsFlat);
    let mPtr = 0;
    if (useAnchor) {
      mPtr = ashScratchSlot(ex, "fitMask", n * 4);
      new Int32Array(ex.memory.buffer, mPtr, n).set(is1kMask);
    }
    const oPtr = ashScratchSlot(ex, "fitOut", 32);
    const ok = ex.fit_optimize(lPtr, tPtr, wPtr, fPtr, fs, n, bPtr, bandsFlat.length / 4, mPtr, useAnchor ? 1 : 0, n1k, passes, oPtr);
    if (!ok) return null;
    bandsFlat.set(new Float64Array(ex.memory.buffer, bPtr, bandsFlat.length));
    const out = new Float64Array(ex.memory.buffer, oPtr, 4);
    return { loss: out[0], outCount: out[1], maxErrIdx: out[2], maxErrSigned: out[3] };
  } catch (_) { return null; }
}
// ---- app-core (native/app-core, ABI 1): undo hashing, live decisions,
// MUSHRA bias math, share-link base64url. Loaded lazily/eagerly at boot
// alongside ash-core; wrappers return null/false when unavailable so
// callers keep their JS implementations as bootstrap fallbacks.
const appCoreState = { ex: null, ready: null, failed: false };
function initAppCore() {
  if (appCoreState.ex) return Promise.resolve(appCoreState.ex);
  if (appCoreState.failed) return Promise.resolve(null);
  if (!appCoreState.ready) {
    appCoreState.ready = (async () => {
      try {
        const qs = ASH_WORKER_SCRIPT_VERSION ? `?v=${ASH_WORKER_SCRIPT_VERSION}` : "";
        const url = new URL(`vendor/app-core/app-core.wasm${qs}`, document.baseURI).href;
        const resp = await fetchWasmResponse(url);
        const bytes = await resp.arrayBuffer();
        const { instance } = await WebAssembly.instantiate(bytes, {});
        const ex = instance.exports;
        if (!ex || typeof ex.abi_version !== "function" || ex.abi_version() !== 1) throw new Error("app-core ABI mismatch (want 1)");
        ex.init?.();
        appCoreState.ex = ex;
        return ex;
      } catch (err) {
        appCoreState.failed = true;
        try { console.warn("app-core unavailable, JS fallbacks:", err); } catch (_) {}
        return null;
      }
    })();
  }
  return appCoreState.ready;
}
function appCoreEx() {
  const ex = appCoreState.ex;
  return ex && typeof ex.hash128 === "function" ? ex : null;
}
function appHash128(str) {
  const ex = appCoreEx();
  if (!ex) return null;
  try {
    const data = new TextEncoder().encode(str);
    const inPtr = ex.alloc_bytes(Math.max(8, data.byteLength));
    const outPtr = ex.alloc_bytes(24);
    try {
      new Uint8Array(ex.memory.buffer, inPtr, data.byteLength).set(data);
      if (!ex.hash128(inPtr, data.byteLength, outPtr)) return null;
      const o = new BigUint64Array(ex.memory.buffer, outPtr, 3);
      return `${o[0].toString(36)}.${o[1].toString(36)}.${o[2].toString(36)}`;
    } finally {
      try { ex.free_bytes(inPtr, Math.max(8, data.byteLength)); } catch (_) {}
      try { ex.free_bytes(outPtr, 24); } catch (_) {}
    }
  } catch (_) { return null; }
}
function appShelfBias(f, fc, gainDb, isHigh) {
  const ex = appCoreEx();
  return ex ? ex.shelf_bias(f, fc, gainDb, isHigh ? 1 : 0) : null;
}
function appBellBias(f, f0, gainDb, q) {
  const ex = appCoreEx();
  return ex ? ex.bell_bias(f, f0, gainDb, q) : null;
}
function appShouldAutoSuspend(ctxRunning, prefOn, liveActive, paused, idleMs) {
  const ex = appCoreEx();
  if (!ex || typeof ex.should_auto_suspend !== "function") return null;
  return ex.should_auto_suspend(ctxRunning ? 1 : 0, prefOn ? 1 : 0, liveActive ? 1 : 0, paused ? 1 : 0, idleMs) !== 0;
}
function appWedgeDecide(gateOpen, stateCode, hasLast, advanced, wallDeltaMs, outTsDelta, stuckCount, recoveryBusy, sinceRecoveryMs) {
  const ex = appCoreEx();
  if (!ex || typeof ex.wedge_decide !== "function") return null;
  return ex.wedge_decide(gateOpen ? 1 : 0, stateCode, hasLast ? 1 : 0, advanced, wallDeltaMs, outTsDelta, stuckCount, recoveryBusy ? 1 : 0, sinceRecoveryMs);
}
function appB64urlEncode(bytes) {
  const ex = appCoreEx();
  if (!ex || typeof ex.b64url_encode !== "function") return null;
  try {
    const inPtr = ex.alloc_bytes(Math.max(8, bytes.byteLength));
    const cap = Math.ceil(bytes.byteLength / 3) * 4 + 4;
    const outPtr = ex.alloc_bytes(cap);
    try {
      new Uint8Array(ex.memory.buffer, inPtr, bytes.byteLength).set(bytes);
      const n = ex.b64url_encode(inPtr, bytes.byteLength, outPtr, cap);
      if (!(n >= 0)) return null;
      return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, outPtr, n).slice());
    } finally {
      try { ex.free_bytes(inPtr, Math.max(8, bytes.byteLength)); } catch (_) {}
      try { ex.free_bytes(outPtr, cap); } catch (_) {}
    }
  } catch (_) { return null; }
}
function appB64urlDecode(str) {
  const ex = appCoreEx();
  if (!ex || typeof ex.b64url_decode !== "function") return null;
  try {
    const data = new TextEncoder().encode(str);
    const inPtr = ex.alloc_bytes(Math.max(8, data.byteLength));
    const cap = Math.ceil(data.byteLength * 3 / 4) + 4;
    const outPtr = ex.alloc_bytes(cap);
    try {
      new Uint8Array(ex.memory.buffer, inPtr, data.byteLength).set(data);
      const n = ex.b64url_decode(inPtr, data.byteLength, outPtr, cap);
      if (!(n >= 0)) return null;
      return new Uint8Array(ex.memory.buffer, outPtr, n).slice();
    } finally {
      try { ex.free_bytes(inPtr, Math.max(8, data.byteLength)); } catch (_) {}
      try { ex.free_bytes(outPtr, cap); } catch (_) {}
    }
  } catch (_) { return null; }
}
function evalFirstOrderDbWasm(b0, b1, a1, f, fs) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.eval_first_order_db !== "function") return null;
  try { return ex.eval_first_order_db(b0, b1, a1, f, fs); } catch (_) { return null; }
}
function evalBiquadComplexWasm(c, freqs, fs, outRe, outIm, outMagSq) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.eval_biquad_complex_freqs !== "function") return false;
  try {
    const n = freqs.length;
    const fPtr = ashFreqPtr(ex, freqs);
    const cPtr = ashScratchSlot(ex, "cxCoeff", 40);
    const rePtr = ashScratchSlot(ex, "cxRe", n * 8);
    const imPtr = ashScratchSlot(ex, "cxIm", n * 8);
    const msPtr = ashScratchSlot(ex, "cxMs", n * 8);
    new Float64Array(ex.memory.buffer, cPtr, 5).set([c.b0, c.b1, c.b2, c.a1, c.a2]);
    if (!ex.eval_biquad_complex_freqs(cPtr, fPtr, fs, n, rePtr, imPtr, msPtr)) return false;
    outRe.set(new Float64Array(ex.memory.buffer, rePtr, n));
    outIm.set(new Float64Array(ex.memory.buffer, imPtr, n));
    outMagSq.set(new Float64Array(ex.memory.buffer, msPtr, n));
    return true;
  } catch (_) { return false; }
}
const RBJ_TYPE_CODE_MAP = {
  pk: 0, peaking: 0, ls: 1, lowshelf: 1, lsc: 1, hs: 2, highshelf: 2, hsc: 2,
  lp: 3, lowpass: 3, hp: 4, highpass: 4, bp: 5, bandpass: 5,
  no: 6, notch: 6, ap: 7, allpass: 7
};
function fitRefitWasm(curvesFlat, targetDb, bandsFlat, indices, passes, fs, cosW, sinW, cos2W, sin2W) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.fit_refit !== "function") return null;
  try {
    const nPts = targetDb.length;
    const nBands = bandsFlat.length / 4;
    const stage = (name, arr, Type = Float64Array) => {
      const ptr = ashScratchSlot(ex, name, Math.max(8, arr.length * Type.BYTES_PER_ELEMENT));
      new Type(ex.memory.buffer, ptr, arr.length).set(arr);
      return ptr;
    };
    const curvesPtr = stage("refitCurves", curvesFlat);
    const targetPtr = stage("refitTarget", targetDb);
    const bandsPtr = stage("refitBands", bandsFlat);
    const cosPtr = stage("refitCos", cosW), sinPtr = stage("refitSin", sinW);
    const cos2Ptr = stage("refitCos2", cos2W), sin2Ptr = stage("refitSin2", sin2W);
    let idxPtr = 0;
    if (indices && indices.length) idxPtr = stage("refitIdx", new Int32Array(indices), Int32Array);
    const oPtr = ashScratchSlot(ex, "refitOut", 16);
    const ok = ex.fit_refit(curvesPtr, targetPtr, bandsPtr, nBands, nPts, idxPtr, indices ? indices.length : 0, passes, fs, cosPtr, sinPtr, cos2Ptr, sin2Ptr, oPtr);
    if (!ok) return null;
    curvesFlat.set(new Float64Array(ex.memory.buffer, curvesPtr, curvesFlat.length));
    bandsFlat.set(new Float64Array(ex.memory.buffer, bandsPtr, bandsFlat.length));
    const o = new Float64Array(ex.memory.buffer, oPtr, 2);
    return { rmse: o[0], maxAbs: o[1] };
  } catch (_) { return null; }
}
// Synthesis tail kernels (ash-core df_average/df_invert/crop_abs_normalize/
// scale_f64_inplace/scale_to_f32/fade_delay_inplace; js/ash-synthesis.js
// loops). Alloc/free per call (one-shot generation sizes); null -> throw
// at call sites (fail-closed, boot gate awaits the core).
function dfAverageWasm(resultsArrays, half) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.df_average !== "function" || !resultsArrays?.length) return null;
  let rPtr = 0, oPtr = 0;
  try {
    const total = resultsArrays.length * half;
    rPtr = ex.alloc_bytes(total * 8);
    const flat = new Float64Array(ex.memory.buffer, rPtr, total);
    resultsArrays.forEach((r, i) => flat.set(r.subarray(0, half), i * half));
    oPtr = ex.alloc_bytes(half * 8);
    const used = ex.df_average(rPtr, resultsArrays.length, half, oPtr);
    const avgMagDf = Float64Array.from(new Float64Array(ex.memory.buffer, oPtr, half));
    return { avgMagDf, used };
  } catch (_) { return null; }
  finally {
    try { if (rPtr) ex.free_bytes(rPtr, resultsArrays.length * half * 8); } catch (_) {}
    try { if (oPtr) ex.free_bytes(oPtr, half * 8); } catch (_) {}
  }
}
function dfInvertWasm(smDf, ctfAdj, retainDb, calibFactorUp) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.df_invert !== "function") return null;
  const half = smDf.length;
  let sPtr = 0, aPtr = 0, rPtr = 0, oPtr = 0;
  try {
    const stage = (arr) => {
      const p = ex.alloc_bytes(Math.max(8, arr.length * 8));
      new Float64Array(ex.memory.buffer, p, arr.length).set(arr);
      return p;
    };
    sPtr = stage(smDf);
    if (ctfAdj) aPtr = stage(ctfAdj.subarray(0, half));
    if (retainDb) rPtr = stage(retainDb.subarray(0, half));
    oPtr = ex.alloc_bytes(half * 8);
    if (!ex.df_invert(sPtr, aPtr, rPtr, half, calibFactorUp, oPtr)) return null;
    return Float64Array.from(new Float64Array(ex.memory.buffer, oPtr, half));
  } catch (_) { return null; }
  finally {
    try { if (sPtr) ex.free_bytes(sPtr, Math.max(8, half * 8)); } catch (_) {}
    try { if (aPtr) ex.free_bytes(aPtr, Math.max(8, half * 8)); } catch (_) {}
    try { if (rPtr) ex.free_bytes(rPtr, Math.max(8, half * 8)); } catch (_) {}
    try { if (oPtr) ex.free_bytes(oPtr, half * 8); } catch (_) {}
  }
}
function cropAbsNormalizeWasm(sig) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.crop_abs_normalize !== "function") return null;
  let sPtr = 0, oPtr = 0, pPtr = 0;
  try {
    sPtr = ex.alloc_bytes(Math.max(8, sig.length * 8));
    new Float64Array(ex.memory.buffer, sPtr, sig.length).set(sig);
    oPtr = ex.alloc_bytes(Math.max(8, sig.length * 8));
    pPtr = ex.alloc_bytes(8);
    if (!ex.crop_abs_normalize(sPtr, sig.length, oPtr, pPtr)) return null;
    return {
      abs: Float64Array.from(new Float64Array(ex.memory.buffer, oPtr, sig.length)),
      peak: new Float64Array(ex.memory.buffer, pPtr, 1)[0],
    };
  } catch (_) { return null; }
  finally {
    try { if (sPtr) ex.free_bytes(sPtr, Math.max(8, sig.length * 8)); } catch (_) {}
    try { if (oPtr) ex.free_bytes(oPtr, Math.max(8, sig.length * 8)); } catch (_) {}
    try { if (pPtr) ex.free_bytes(pPtr, 8); } catch (_) {}
  }
}
function scaleF64InplaceWasm(arr, scale) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.scale_f64_inplace !== "function") return false;
  let p = 0;
  try {
    p = ex.alloc_bytes(Math.max(8, arr.length * 8));
    new Float64Array(ex.memory.buffer, p, arr.length).set(arr);
    if (!ex.scale_f64_inplace(p, arr.length, scale)) return false;
    arr.set(new Float64Array(ex.memory.buffer, p, arr.length));
    return true;
  } catch (_) { return false; }
  finally { try { if (p) ex.free_bytes(p, Math.max(8, arr.length * 8)); } catch (_) {} }
}
function divF64InplaceWasm(arr, divisor) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.div_f64_inplace !== "function") return false;
  let p = 0;
  try {
    p = ex.alloc_bytes(Math.max(8, arr.length * 8));
    new Float64Array(ex.memory.buffer, p, arr.length).set(arr);
    if (!ex.div_f64_inplace(p, arr.length, divisor)) return false;
    arr.set(new Float64Array(ex.memory.buffer, p, arr.length));
    return true;
  } catch (_) { return false; }
  finally { try { if (p) ex.free_bytes(p, Math.max(8, arr.length * 8)); } catch (_) {} }
}
function scaleToF32Wasm(src, scale) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.scale_to_f32 !== "function") return null;
  let sPtr = 0, oPtr = 0;
  try {
    sPtr = ex.alloc_bytes(Math.max(8, src.length * 8));
    new Float64Array(ex.memory.buffer, sPtr, src.length).set(src);
    oPtr = ex.alloc_bytes(Math.max(8, src.length * 4));
    if (!ex.scale_to_f32(sPtr, src.length, scale, oPtr)) return null;
    return Float32Array.from(new Float32Array(ex.memory.buffer, oPtr, src.length));
  } catch (_) { return null; }
  finally {
    try { if (sPtr) ex.free_bytes(sPtr, Math.max(8, src.length * 8)); } catch (_) {}
    try { if (oPtr) ex.free_bytes(oPtr, Math.max(8, src.length * 4)); } catch (_) {}
  }
}
function fadeDelayWasm(ch, fadeWin, delay) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.fade_delay_inplace !== "function") return false;
  let cPtr = 0, fPtr = 0;
  try {
    cPtr = ex.alloc_bytes(Math.max(8, ch.length * 4));
    new Float32Array(ex.memory.buffer, cPtr, ch.length).set(ch);
    fPtr = ex.alloc_bytes(Math.max(8, fadeWin.length * 8));
    new Float64Array(ex.memory.buffer, fPtr, fadeWin.length).set(fadeWin);
    if (!ex.fade_delay_inplace(cPtr, ch.length, fPtr, fadeWin.length, delay)) return false;
    ch.set(new Float32Array(ex.memory.buffer, cPtr, ch.length));
    return true;
  } catch (_) { return false; }
  finally {
    try { if (cPtr) ex.free_bytes(cPtr, Math.max(8, ch.length * 4)); } catch (_) {}
    try { if (fPtr) ex.free_bytes(fPtr, Math.max(8, fadeWin.length * 8)); } catch (_) {}
  }
}
// Kaiser lowpass design on the main instance (ash-core kaiser_lowpass;
// same shim as js/ash-worker.js firwinKaiserLowpassAsh).
function kaiserLowpassMainWasm(numTaps, cutoff, beta) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.kaiser_lowpass !== "function") return null;
  let ptr = 0;
  try {
    ptr = ex.alloc_bytes(numTaps * 8);
    if (!ex.kaiser_lowpass(numTaps, cutoff, beta, ptr)) return null;
    return Float64Array.from(new Float64Array(ex.memory.buffer, ptr, numTaps));
  } catch (_) { return null; }
  finally { try { if (ptr) ex.free_bytes(ptr, numTaps * 8); } catch (_) {} }
}
// Butterworth SOS design on the main instance (ash-core butterworth_sos).
function designButterworthMainWasm(cutoff, fs, order, isHigh) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.butterworth_sos !== "function") return null;
  const maxSec = Math.ceil(Math.max(1, Math.round(order)) / 2) + 1;
  const bytes = maxSec * 5 * 8;
  let ptr = 0;
  try {
    ptr = ex.alloc_bytes(bytes);
    const n = ex.butterworth_sos(cutoff, fs, order, isHigh ? 1 : 0, ptr);
    if (!(n > 0)) return null;
    const flat = new Float64Array(ex.memory.buffer, ptr, n * 5);
    const out = [];
    for (let i = 0; i < n; i++) out.push({ b0: flat[i * 5], b1: flat[i * 5 + 1], b2: flat[i * 5 + 2], a1: flat[i * 5 + 3], a2: flat[i * 5 + 4] });
    return out;
  } catch (_) { return null; }
  finally { try { if (ptr) ex.free_bytes(ptr, bytes); } catch (_) {} }
}
// NPY decode on the main instance (ash-core npy_info/npy_decode; replaces
// js/ash-toolset.js parseNpyArrayBuffer). Async (awaits the core), same
// {descr, shape, values} contract and error messages.
async function parseNpyMainWasm(arrayBuffer) {
  const ex = await initAshMainCore();
  if (!ex || typeof ex.npy_info !== "function" || typeof ex.npy_decode !== "function") {
    throw new Error("ash-core unavailable for NPY decode");
  }
  const bytes = new Uint8Array(arrayBuffer);
  let inPtr = 0, metaPtr = 0, descrPtr = 0, outPtr = 0, outBytes = 0;
  try {
    inPtr = ex.alloc_bytes(Math.max(16, bytes.byteLength));
    new Uint8Array(ex.memory.buffer, inPtr, bytes.byteLength).set(bytes);
    metaPtr = ex.alloc_bytes(16 * 8);
    descrPtr = ex.alloc_bytes(32);
    const rc = ex.npy_info(inPtr, bytes.byteLength, metaPtr, descrPtr, 32);
    const meta = new Float64Array(ex.memory.buffer, metaPtr, 16);
    const descrLen = Math.min(32, meta[5] | 0);
    const descr = new TextDecoder("latin1").decode(new Uint8Array(ex.memory.buffer, descrPtr, descrLen).slice());
    if (rc === 1) throw new Error("Invalid NPY file header.");
    if (rc === 2) throw new Error("Unsupported NPY header format.");
    if (rc === 4) throw new Error("Invalid NPY data length.");
    const [, dataOffset, dtypeCode, nElems, nDims] = meta;
    if (rc !== 0) throw new Error(`Unsupported NPY dtype: ${descr}`);
    const shape = Array.from({ length: nDims | 0 }, (_, i) => meta[6 + i]);
    outBytes = Math.max(8, nElems * (dtypeCode === 1 ? 8 : 4));
    outPtr = ex.alloc_bytes(outBytes);
    if (!ex.npy_decode(inPtr, bytes.byteLength, dataOffset, dtypeCode === 1 ? 8 : 4, outPtr, nElems)) {
      throw new Error("Invalid NPY data length.");
    }
    const values = dtypeCode === 1
      ? Float64Array.from(new Float64Array(ex.memory.buffer, outPtr, nElems))
      : Float32Array.from(new Float32Array(ex.memory.buffer, outPtr, nElems));
    return { descr, shape, values };
  } finally {
    try { if (inPtr) ex.free_bytes(inPtr, Math.max(16, bytes.byteLength)); } catch (_) {}
    try { if (metaPtr) ex.free_bytes(metaPtr, 128); } catch (_) {}
    try { if (descrPtr) ex.free_bytes(descrPtr, 32); } catch (_) {}
    try { if (outPtr) ex.free_bytes(outPtr, outBytes); } catch (_) {}
  }
}
async function parseNpyArrayBuffer(arrayBuffer) {
  return parseNpyMainWasm(arrayBuffer);
}
function prepareIrMainWasm(mappedChs, fs, irParams) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.prepare_ir !== "function" || !mappedChs || !mappedChs.length) return null;
  const nch = mappedChs.length, len = mappedChs[0].length;
  if (!len) return null;
  const totalBytes = nch * len * 4;
  let inPtr = 0, outPtr = 0, metaPtr = 0;
  try {
    inPtr = ex.alloc_bytes(totalBytes);
    outPtr = ex.alloc_bytes(totalBytes);
    metaPtr = ex.alloc_bytes((2 + 2 * nch) * 8);
    for (let c = 0; c < nch; c++) {
      new Float32Array(ex.memory.buffer, inPtr + c * len * 4, len).set(mappedChs[c].subarray(0, len));
    }
    const frames = ex.prepare_ir(
      inPtr, nch, len, fs,
      irParams?.dc ? 1 : 0,
      irParams?.co != null ? Number(irParams.co) : 0,
      irParams?.dt != null ? Number(irParams.dt) : 100,
      irParams?.tr != null ? Number(irParams.tr) : 100,
      outPtr, metaPtr
    );
    if (!(frames > 0)) return null;
    const mem = ex.memory.buffer;
    const channels = [];
    for (let c = 0; c < nch; c++) channels.push(Float32Array.from(new Float32Array(mem, outPtr + c * frames * 4, frames)));
    const meta = new Float64Array(mem, metaPtr, 2 + 2 * nch);
    return {
      channels,
      leadingSilenceFrames: meta[0],
      startFrame: meta[1],
      initialGains: Float64Array.from(meta.subarray(2, 2 + nch)),
      finalGains: Float64Array.from(meta.subarray(2 + nch, 2 + 2 * nch))
    };
  } catch (_) {
    return null;
  } finally {
    if (inPtr) { try { ex.free_bytes(inPtr, totalBytes); } catch (_) {} }
    if (outPtr) { try { ex.free_bytes(outPtr, totalBytes); } catch (_) {} }
    if (metaPtr) { try { ex.free_bytes(metaPtr, (2 + 2 * nch) * 8); } catch (_) {} }
  }
}
function analyzeBrirMainWasm(rawChs, fs, channelOrder, timeWindow, irParams, freqGridArr) {
  const ex = ashMainCoreState.ex;
  if (!ex || typeof ex.analyze_spectra_windowed !== "function" || typeof ex.brir_telemetry !== "function") return null;
  if (!rawChs || rawChs.length < 4 || !freqGridArr || !freqGridArr.length) return null;
  const gn = freqGridArr.length;
  const len = rawChs[0].length;
  const idxLR = channelOrder === "LL_LR_RL_RR" ? 1 : 2;
  const idxRL = channelOrder === "LL_LR_RL_RR" ? 2 : 1;
  const mapIndices = [0, idxLR, idxRL, 3];
  const mappedRaw = mapIndices.map((i) => rawChs[i]);
  let srcChs = mappedRaw;
  if (irParams) {
    const prep = prepareIrMainWasm(mappedRaw, fs, irParams);
    if (!prep) return null;
    srcChs = prep.channels;
  }
  const srcLen = srcChs[0].length;
  let nFft = 65536;
  while (nFft < Math.max(2 * len, 65536)) nFft <<= 1;
  const mode = timeWindow === "full" ? 0 : timeWindow === "20ms" ? 1 : 2;
  const allocs = [];
  const stage = (arr) => {
    const ptr = ex.alloc_bytes(arr.length * 4);
    allocs.push({ ptr, bytes: arr.length * 4 });
    return ptr;
  };
  try {
    const srcPtrs = srcChs.map(stage);
    const rawPtrs = rawChs.map(stage);
    const gridPtr = ex.alloc_bytes(gn * 8); allocs.push({ ptr: gridPtr, bytes: gn * 8 });
    const outPtr = ex.alloc_bytes(12 * gn * 4); allocs.push({ ptr: outPtr, bytes: 12 * gn * 4 });
    const magPtr = ex.alloc_bytes(4 * gn * 4); allocs.push({ ptr: magPtr, bytes: 4 * gn * 4 });
    const telemPtr = ex.alloc_bytes(80); allocs.push({ ptr: telemPtr, bytes: 80 });
    for (let c = 0; c < 4; c++) new Float32Array(ex.memory.buffer, srcPtrs[c], srcChs[c].length).set(srcChs[c]);
    for (let c = 0; c < 4; c++) new Float32Array(ex.memory.buffer, rawPtrs[c], rawChs[c].length).set(rawChs[c]);
    new Float64Array(ex.memory.buffer, gridPtr, gn).set(freqGridArr);
    ex.analyze_spectra_windowed(srcPtrs[0], srcPtrs[1], srcPtrs[2], srcPtrs[3], srcLen, nFft, fs, gridPtr, gn, mode, outPtr);
    for (let c = 0; c < 4; c++) {
      new Float32Array(ex.memory.buffer, magPtr + c * gn * 4, gn).set(
        new Float32Array(ex.memory.buffer, outPtr + (c * 3 + 2) * gn * 4, gn));
    }
    ex.brir_telemetry(rawPtrs[0], rawPtrs[1], rawPtrs[2], rawPtrs[3], len, fs, 0, 3, magPtr, gridPtr, gn, telemPtr);
    const mem = ex.memory.buffer;
    const spectraList = [];
    for (let c = 0; c < 4; c++) {
      const base = outPtr + c * 3 * gn * 4;
      spectraList.push({
        re: Float64Array.from(new Float32Array(mem, base, gn)),
        im: Float64Array.from(new Float32Array(mem, base + gn * 4, gn)),
        magSq: Float64Array.from(new Float32Array(mem, base + 2 * gn * 4, gn))
      });
    }
    const t = new Float64Array(mem, telemPtr, 10);
    const e = [t[6], t[7], t[8], t[9]];
    return {
      spectraByKey: { LL: spectraList[0], LR: spectraList[1], RL: spectraList[2], RR: spectraList[3] },
      spectraList,
      telemetry: {
        itdMs: t[0], ild1kDb: t[1], c50L: t[2], c50R: t[3], gain1kDb: t[4],
        binRes: fs / nFft, rt60Ms: t[5]
      },
      nFft,
      preparedFromPreset: Boolean(irParams),
      outerGreater: (e[0] + e[3]) >= (e[1] + e[2])
    };
  } catch (_) {
    return null;
  } finally {
    for (const a of allocs) { try { ex.free_bytes(a.ptr, a.bytes); } catch (_) {} }
  }
}

// One core stays free for the main thread. The calibration scales up to about
// 16 workers; prewarm spawns 2 and sessions add the rest on demand.
function ashWorkerTargetCount() {
  return Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 2) - 1));
}
let ashPoolIdleTimer = null;
function cancelAshPoolTeardown() {
  if (ashPoolIdleTimer) { clearTimeout(ashPoolIdleTimer); ashPoolIdleTimer = null; }
}
function terminateAshWorkerPool() {
  cancelAshPoolTeardown();
  ashPrewarmed = false;
  const recs = ashWorkerPool.recs;
  ashWorkerPool.recs = null;
  if (!recs) return;
  for (const rec of recs) {
    rec.failed = true;
    for (const p of rec.pending.values()) { try { p.reject(new Error("ASH worker pool terminated (idle)")); } catch (_) {} }
    rec.pending.clear();
    try { rec.w.terminate(); } catch (_) {}
  }
}
function scheduleAshPoolTeardown() {
  cancelAshPoolTeardown();
  // As long as the reuse caches (scheduleAshReuseRelease): a generation
  // that has to start the workers takes several times as long.
  ashPoolIdleTimer = setTimeout(() => {
    ashPoolIdleTimer = null;
    // A live session owns the pool — retry later instead of killing it.
    if ((ashWorkerPool.activeSessions || 0) > 0) { scheduleAshPoolTeardown(); return; }
    terminateAshWorkerPool();
  }, 120000);
}
function spawnAshWorker() {
  const url = `js/ash-worker.js${ASH_WORKER_SCRIPT_VERSION ? `?v=${ASH_WORKER_SCRIPT_VERSION}` : ""}`;
  const w = new Worker(url);
  const rec = { w, failed: false, pending: new Map() };
  const rejectAll = (err) => {
    rec.failed = true;
    for (const p of rec.pending.values()) p.reject(err);
    rec.pending.clear();
    try { w.terminate(); } catch (_) {}
  };
  w.onmessage = (e) => {
    const d = e.data || {};
    const p = rec.pending.get(d.id);
    if (d.progress) {
      // Coalesce progress DOM writes on the main thread (max ~20/s/worker).
      const now = performance.now();
      if (d.frac < 1 && now - (rec.lastProgressAt || 0) < 50) return;
      rec.lastProgressAt = now;
      if (p && p.onProgress) { try { p.onProgress(d.frac, d.label); } catch (_) {} }
      return;
    }
    if (!p) return;
    rec.pending.delete(d.id);
    if (d.ok) p.resolve(d);
    else p.reject(new Error(d.error || "ASH worker task failed"));
  };
  w.onerror = (e) => rejectAll(new Error((e && e.message) || "ASH worker error"));
  w.onmessageerror = () => rejectAll(new Error("ASH worker message error"));
  const share = () => {
    if (rec.failed || !ashMainCoreState.mod) return;
    try {
      w.postMessage({ type: "initWasmModule", module: ashMainCoreState.mod });
      const ptr = ashSharedControl();
      if (ptr) w.postMessage({ type: "sharedJobs", memory: ashMainCoreState.ex.memory, ptr });
    } catch (_) {}
  };
  rec.share = share;
  if (ashMainCoreState.ex) share();
  return rec;
}
function ensureAshWorkerRecords(limit) {
  cancelAshPoolTeardown();
  const target = Math.min(limit || ashWorkerTargetCount(), ashWorkerTargetCount());
  if (ashWorkerPool.recs) {
    const alive = ashWorkerPool.recs.filter((r) => !r.failed);
    if (alive.length) {
      ashWorkerPool.recs = alive;
      while (ashWorkerPool.recs.length < target) ashWorkerPool.recs.push(spawnAshWorker());
      return ashWorkerPool.recs;
    }
    ashWorkerPool.recs = null;
  }
  const recs = [];
  for (let i = 0; i < target; i++) recs.push(spawnAshWorker());
  ashWorkerPool.recs = recs;
  return recs;
}

function ashWorkerCall(rec, msg, onProgress, transfer) {
  return new Promise((resolve, reject) => {
    if (rec.failed) {
      reject(new Error("ASH worker unavailable"));
      return;
    }
    const id = ashWorkerPool.nextId++;
    // Safety net only (legit tasks are far shorter): a silently-dead worker
    // must reject so the caller falls back to the main thread instead of
    // hanging generation forever.
    const timer = setTimeout(() => {
      if (rec.pending.delete(id)) reject(new Error("ASH worker task timed out"));
    }, 600000);
    rec.pending.set(id, {
      onProgress,
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); }
    });
    try {
      rec.w.postMessage({ id, ...msg }, transfer || []);
    } catch (err) {
      rec.pending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

// ---- Shared-memory grid and room jobs (js/ash-shared-jobs.js). `sources`:
// copies of the loaded datasets in the main core's memory, `buffers`: reused
// between batches.
const ashShared = { ctl: 0, sources: {}, buffers: {}, broken: false };

// Address of the control block, 0 if the page cannot share memory.
function ashSharedControl() {
  const ex = ashMainCoreState.ex;
  if (!ex || ashShared.broken || !ashCanShare() || !(ex.memory.buffer instanceof SharedArrayBuffer)) return 0;
  if (!ashShared.ctl) {
    ashShared.ctl = ex.alloc_bytes(ASH_JOB_CTL_WORDS * 4);
    const ctl = new Int32Array(ex.memory.buffer, ashShared.ctl, ASH_JOB_CTL_WORDS);
    for (const slot of Object.values(ASH_JOB_SLOTS)) ctl[slot] = ASH_JOB_CLOSED;
  }
  return ashShared.ctl;
}

// `chunks` back to back in the main core's memory, kept for as long as `ref`
// (the dataset) stays the same.
function ashSharedSource(name, ref, chunks) {
  const ex = ashMainCoreState.ex, held = ashShared.sources[name];
  if (held && held.ref === ref) return held.ptr;
  if (held) ex.free_bytes(held.ptr, held.bytes);
  const bytes = 4 * chunks.reduce((n, c) => n + c.length, 0), ptr = ex.alloc_bytes(bytes);
  let at = ptr;
  for (const c of chunks) {
    new Float32Array(ex.memory.buffer, at, c.length).set(c);
    at += 4 * c.length;
  }
  ashShared.sources[name] = { ref, ptr, bytes };
  return ptr;
}
function ashSharedRoomSource(room) {
  const s = room && room.sectors;
  if (!s || !s.length || s.length > 64 || (room.fs && room.fs !== 44100)) return 0;
  const len = s[0][0].length;
  return s.every((pair) => pair.length === 2 && pair.every((c) => c.length === len)) && ashSharedSource("room", s, s.flat());
}
function ashSharedGridSource(sofa) {
  return sofa.irFlat instanceof Float32Array && ashSharedSource("grid", sofa.irFlat, [sofa.irFlat]);
}
// Copy freshly loaded datasets ahead of the next generation.
function stageAshSharedSources() {
  if (!ashSharedControl()) return;
  ashSharedRoomSource(ashState.loadedRoomIr);
  if (ashState.loadedListenerSofa?.ashPreprocessed) ashSharedGridSource(ashState.loadedListenerSofa);
  scheduleAshReuseRelease();
}
function releaseAshSharedSources() {
  const ex = ashMainCoreState.ex, own = ashShared.buffers;
  for (const s of Object.values(ashShared.sources)) ex.free_bytes(s.ptr, s.bytes);
  for (const name of Object.keys(own)) { ex.free_bytes(own[name].ptr, own[name].bytes); delete own[name]; }
  ashShared.sources = {};
}

// `size` bytes of the main core's memory kept until `key` changes (compared by
// element) or the caches are released; `fill(ptr)` writes the zeroed memory
// (`dirty`: whatever the last key left there, if the size is the same).
const ashKept = {};
function ashKeep(name, key, size, fill, dirty) {
  const ex = ashMainCoreState.ex, held = ashKept[name];
  if (held && key.every((k, i) => k === held.key[i])) return held.ptr;
  const reuse = dirty && held && held.size === size;
  if (held && !reuse) ex.free_bytes(held.ptr, held.size);
  const ptr = reuse ? held.ptr : ex.alloc_bytes(size);
  ashKept[name] = { key, ptr, size };
  fill(ptr);
  return ptr;
}
function releaseAshKept() {
  for (const name of Object.keys(ashKept)) {
    ashMainCoreState.ex.free_bytes(ashKept[name].ptr, ashKept[name].size);
    delete ashKept[name];
  }
}

// Hand out `count` jobs of a slot, to at most `workers` of them;
// runAshSharedJobs() completes them.
function postAshSharedJobs(slot, names, args, count, workers) {
  const ex = ashMainCoreState.ex;
  const ctl = new Int32Array(ex.memory.buffer, ashShared.ctl, ASH_JOB_CTL_WORDS);
  names.forEach((k, i) => { ctl[slot + 4 + i] = args[k]; });
  ctl[1] = ex.memory.buffer.byteLength / 65536;
  ctl[slot + 3] = 0;
  ctl.fill(0, ASH_JOB_FLAGS[slot], ASH_JOB_FLAGS[slot] + count);
  Atomics.store(ctl, slot + 2, 0);
  Atomics.store(ctl, slot + 1, count);
  Atomics.store(ctl, slot, 0); // open for claims from here on
  Atomics.add(ctl, 0, 1);
  Atomics.notify(ctl, 0, workers);
}
// The main thread works through the open slots too and then waits for the
// workers without returning to the event loop: at most one job's length.
// `onDone(slot, i)` is called here for every finished job, as early as possible.
function runAshSharedJobs(onDone) {
  const ex = ashMainCoreState.ex;
  const ctl = new Int32Array(ex.memory.buffer, ashShared.ctl, ASH_JOB_CTL_WORDS);
  const waiting = onDone ? Object.values(ASH_JOB_SLOTS).flatMap((slot) => Array.from({ length: ctl[slot + 1] }, (_, i) => [slot, i])) : [];
  const collect = () => {
    for (let k = waiting.length - 1; k >= 0; k--) {
      const [slot, i] = waiting[k];
      if (!Atomics.load(ctl, ASH_JOB_FLAGS[slot] + i)) continue;
      waiting[k] = waiting[waiting.length - 1];
      waiting.pop();
      onDone(slot, i);
    }
  };
  ashRunSharedJobs(ex, ashShared.buffers, ex.memory, ctl, onDone && collect);
  const limit = performance.now() + 2000;
  for (const slot of Object.values(ASH_JOB_SLOTS)) {
    if (!ctl[slot + 1]) continue;
    while (Atomics.load(ctl, slot + 2) < ctl[slot + 1]) {
      collect();
      if (performance.now() > limit) { ashShared.broken = true; throw new Error("ASH shared jobs timed out"); }
    }
    Atomics.store(ctl, slot, ASH_JOB_CLOSED);
    ctl[slot + 1] = 0;
    if (ctl[slot + 3]) { ashShared.broken = true; throw new Error("ASH shared job failed"); }
  }
  collect();
}

// Room jobs for stageAshRoom, straight into the engine. Returns a function to
// call after runAshSharedJobs(), or null if the room needs the message path.
function postAshSharedRoom(room, p, hp, wantSpectra) {
  const src = ashSharedControl() && ashSharedRoomSource(room);
  if (!src) return null;
  const ex = ashMainCoreState.ex, groups = room.sectors.length, half = 4 * 32769;
  const put = (name, arr) => {
    const ptr = ashJobBuffer(ex, ashShared.buffers, name, Math.max(8, arr.byteLength));
    new arr.constructor(ex.memory.buffer, ptr, arr.length).set(arr);
    return ptr;
  };
  const groupOfAz = Uint8Array.from(ASH_GRID_AZIMS, (az) => ashRoomSectorIdx(az, groups));
  const { fade, fadeStart } = ashFadeTransition(p.fadeWin);
  const sos = Float64Array.from((hp ? hp.sos : []).flatMap((s) => [s.b0, s.b1, s.b2, s.a1, s.a2]));
  const dst = ex.engine_room_alloc(groups, p.nFft, put("roomGroups", groupOfAz));
  const sums = put("roomSums", new Float64Array(2 * groups));
  const spec = wantSpectra ? ashJobBuffer(ex, ashShared.buffers, "roomSpectra", groups * 4 * half) : 0;
  postAshSharedJobs(ASH_JOB_SLOTS.room, ASH_ROOM_ARGS, {
    src, srcLen: room.sectors[0][0].length, nFft: p.nFft, dst, spec, sample: ex.engine_sample_ptr(), sampleGroup: groupOfAz[6], sums,
    fade: put("roomFade", fade), fadeLen: fade.length, fadeStart, delay: p.erDelaySmp, sos: put("roomSos", sos), nSec: sos.length / 5, fb: hp && hp.fb ? 1 : 0
  }, groups);
  const finish = () => {
    const mem = ex.memory.buffer, s = new Float64Array(mem, sums, 2 * groups);
    const gain = ashRoomGain(Array.from({ length: groups }, (_, g) => ({ sumDb: s[2 * g], count: s[2 * g + 1] })));
    ex.engine_room_gain(gain);
    return { groupOfAz, groups, gain, spectra: spec ? Array.from({ length: groups }, (_, g) => new Float32Array(mem, spec + g * 4 * half, half)) : null };
  };
  return Object.assign(finish, { ptr: spec, bytes: spec ? groups * 4 * half : 0, jobBytes: 4 * half });
}

// The same for a precompiled grid: its result is a view of the engine's grid.
// The workers also run the LF high-pass `hp`, unless `mirrored` cells are heard.
function postAshSharedGrid(sofa, opts, hp, mirrored) {
  if (!ashSharedControl() || sofa.fs !== 44100 || !ashIsStandardGrid(sofa, opts)) return null;
  const src = ashSharedGridSource(sofa), lp = designButterworthMainWasm(10000, 44100, 8, false);
  if (!src || !lp) return null;
  const ex = ashMainCoreState.ex, dirs = sofa.nMeasurements, perJob = 24;
  const lpPtr = ashJobBuffer(ex, ashShared.buffers, "gridLp", lp.length * 40);
  new Float64Array(ex.memory.buffer, lpPtr, lp.length * 5).set(lp.flatMap((s) => [s.b0, s.b1, s.b2, s.a1, s.a2]));
  const dst = ex.engine_grid_ptr(), hpSec = hp ? hp.sos.length : 0, fb = hp && hp.fb ? 1 : 0;
  const hpPtr = ashJobBuffer(ex, ashShared.buffers, "gridHp", Math.max(8, hpSec * 40));
  if (hpSec) new Float64Array(ex.memory.buffer, hpPtr, hpSec * 5).set(hp.sos.flatMap((s) => [s.b0, s.b1, s.b2, s.a1, s.a2]));
  const cells = mirrored ? 0 : ex.engine_cells_alloc(hpPtr, hpSec, fb), stride = 256 + ex.engine_modes(0);
  postAshSharedJobs(ASH_JOB_SLOTS.grid, ASH_GRID_ARGS, {
    src, dirs, perJob, nRecv: sofa.nReceivers, irLen: sofa.irLen, keep: Math.min(ASH_TOTAL_SAMPLES_HRIR, sofa.irLen), lp: lpPtr, nSec: lp.length, dst,
    cells, stride, stats: cells ? ex.engine_stats_ptr() : 0, hp: hpPtr, hpSec, fb
  }, Math.ceil(dirs / perJob));
  const finish = () => {
    if (cells) ex.engine_cells_ready();
    return { flat: new Float32Array(ex.memory.buffer, dst, dirs * 2 * ASH_TOTAL_SAMPLES_HRIR), ctf: null };
  };
  return Object.assign(finish, { ptr: cells, bytes: cells ? dirs * 8 * stride : 0, jobBytes: perJob * 8 * stride });
}

// Transform the render inputs for an EQ of `taps` on the workers. Returns null,
// or a function that waits for them; no other batch may open before it is called.
function postAshSharedInputs(directions, crop, taps) {
  if (!ashWorkerPool.recs?.length || !ashSharedControl() || !directions.every(([ei]) => ei >= 0)) return null;
  const ex = ashMainCoreState.ex;
  const [n, hop, blocks, len, src, dst] = withAshMainHeap((_, heap) => {
    const ptr = heap.out(Int32Array, 6);
    ex.engine_inputs_begin(heap.put(Int32Array.from(directions.flat())), crop, taps, ptr);
    return heap.read(Int32Array, ptr, 6);
  });
  if (4 * blocks > 64) { ex.engine_inputs_end(0); return null; }
  scheduleAshPoolTeardown();
  postAshSharedJobs(ASH_JOB_SLOTS.inputs, ASH_INPUT_ARGS, { src, len, n, hop, blocks, dst }, 4 * blocks, 4 * blocks);
  return () => {
    let ok = 0;
    try { runAshSharedJobs(); ok = 1; } catch (err) { console.warn("Shared-memory transform failed, using one thread:", err); }
    // After a timeout a worker may still write to the buffers: leave them staged.
    if (ok) ex.engine_inputs_end(1);
  };
}

// Output channels of an edit while the workers are still up: null, or a
// function to call after runAshSharedJobs() that returns their peak.
function postAshSharedRender(directions, crop, dst) {
  if (!ashWorkerPool.recs?.length || !ashSharedControl() || !directions.every(([ei]) => ei >= 0)) return null;
  const [n, lead, hop, blocks] = withAshMainHeap((ex, heap) => {
    const ptr = heap.out(Int32Array, 4);
    ex.engine_render_begin(heap.put(Int32Array.from(directions.flat())), crop, ptr);
    return heap.read(Int32Array, ptr, 4);
  });
  const jobs = 4 * blocks;
  if (jobs > 64) return null;
  scheduleAshPoolTeardown();
  const ex = ashMainCoreState.ex, peaks = ashJobBuffer(ex, ashShared.buffers, "renderPeaks", 4 * jobs);
  postAshSharedJobs(ASH_JOB_SLOTS.render, ASH_RENDER_ARGS,
    { inputs: ex.engine_inputs_ptr(), eq: ex.engine_eq_spectrum_ptr(), n, lead, hop, blocks, dst, crop, peaks }, jobs, jobs);
  return () => new Float32Array(ex.memory.buffer, peaks, jobs).reduce((a, b) => Math.max(a, b));
}

// Workers hold one session's grid/room/EQ state, so concurrent sessions (a
// synthesis and js/upmix71.js's background HRTF grid build) must never share one:
// take idle workers and spawn the rest.
function claimAshWorkers(maxWorkers) {
  const count = Math.min(maxWorkers || ashWorkerTargetCount(), ashWorkerTargetCount());
  const pool = ensureAshWorkerRecords(count);
  const recs = pool.filter((r) => !r.claimed).slice(0, count);
  while (recs.length < count) {
    const rec = spawnAshWorker();
    pool.push(rec);
    recs.push(rec);
  }
  for (const rec of recs) rec.claimed = true;
  return recs;
}
function releaseAshWorkers(recs) {
  for (const rec of recs) {
    rec.claimed = false;
    const pool = ashWorkerPool.recs;
    if (!pool || pool.length <= ashWorkerTargetCount()) continue;
    // Spawned on top of the pool for an overlapping session.
    ashWorkerPool.recs = pool.filter((r) => r !== rec);
    rec.failed = true;
    try { rec.w.terminate(); } catch (_) {}
  }
}

function createAshWorkerSession(maxWorkers) {
  try {
    if (typeof Worker === "undefined") return null;
    // Main-thread ash-core initializes here (first synthesis; the boot gate
    // usually beat it to it) and is then retained for the page lifetime:
    // synchronous analyzer paths require a live instance.
    initAshMainCore();
    const recs = claimAshWorkers(maxWorkers);
    if (!recs.length) return null;
    ashWorkerPool.activeSessions = (ashWorkerPool.activeSessions || 0) + 1;
    const session = {
      recs,
      failed: false,
      released: false,
      rr: 0,
      // Stateless tasks (spectrum shaping, magnitudes, parametric fit)
      // round-robin across workers so concurrent independent calls
      // actually overlap; each worker instance is independent.
      statelessCall(msg, transfer) {
        const wi = (session.rr++) % session.recs.length;
        return ashWorkerCall(session.recs[wi], msg, undefined, transfer);
      },
      fail(err) {
        session.failed = true;
        session.release();
        if (err) console.warn("ASH worker session failed, using main thread:", err);
      },
      release() {
        if (session.released) return;
        session.released = true;
        ashWorkerPool.activeSessions = Math.max(0, (ashWorkerPool.activeSessions || 0) - 1);
        for (const rec of session.recs) {
          try { rec.w.postMessage({ id: 0, type: "reset" }); } catch (_) {}
        }
        releaseAshWorkers(session.recs);
        // The main-thread Instance is retained (see warmAshCoreModule):
        // synchronous analyzer/IR-prep paths require it live.
        // Return worker JS heaps + WASM linear memory after a short idle
        // window instead of holding the whole pool resident forever.
        scheduleAshPoolTeardown();
      },
      broadcast(type, payload = {}, onProgress) {
        return Promise.all(session.recs.map((rec, wi) =>
          ashWorkerCall(rec, { type, ...payload }, onProgress ? (frac, label) => onProgress(wi, frac, label) : undefined)
        ));
      },
      // Whole js/ash-toolset.js spectrum-shaping stages in the ash-core (prepare +
      // reflective Gaussian + finish in one worker task — no main-thread
      // halves). Stateless: dispatched round-robin is unnecessary here
      // because callers sequence dependent stages; independent shaping
      // calls should be issued concurrently by the caller.
      async smoothGaussianOctave(halfMag, fraction) {
        const n = halfMag.length;
        if (n <= 1) return Float64Array.from(halfMag);
        const ex = ashMainCoreState.ex;
        if (ex && typeof ex.smooth_gaussian_octave === "function") {
          const dPtr = ex.alloc_bytes(n * 8);
          const oPtr = ex.alloc_bytes(n * 4);
          try {
            new Float64Array(ex.memory.buffer, dPtr, n).set(halfMag);
            ex.smooth_gaussian_octave(dPtr, n, fraction, oPtr);
            return Float64Array.from(new Float32Array(ex.memory.buffer, oPtr, n));
          } finally {
            try { ex.free_bytes(dPtr, n * 8); } catch (_) {}
            try { ex.free_bytes(oPtr, n * 4); } catch (_) {}
          }
        }
        const copy = Float64Array.from(halfMag);
        const res = await session.statelessCall({ type: "smoothGaussianOctave", fraction, halfMag: copy }, [copy.buffer]);
        if (!res || !res.smoothed || res.smoothed.length !== n) throw new Error("smoothGaussianOctave: bad result");
        return res.smoothed;
      },
      async buildParametricEq(halfMagInv, lowHz, highHz) {
        const copy = Float64Array.from(halfMagInv);
        const res = await session.statelessCall({ type: "buildParametricEq", lowHz, highHz, halfMagInv: copy }, [copy.buffer]);
        if (!res || !res.impulse || res.impulse.length !== 8192 || !isFinite(res.cost)) throw new Error("buildParametricEq: bad result");
        return res.impulse;
      },
      // Sparse-CTF reference sums (js/ash-toolset.js adjustCtf): stage the reference
      // matrix once per worker, then partial dB sums over dir subsets in
      // parallel (combined in index order by the caller).
      setCtfRef(values, nCh, nSamp) {
        return session.broadcast("setCtfRef", { values, nCh, nSamp });
      },
      async ctfDbSumDirs(indices) {
        const all = Int32Array.from(indices);
        const W = session.recs.length;
        const chunk = Math.max(1, Math.ceil(all.length / W));
        const parts = [];
        for (let s = 0; s < all.length; s += chunk) parts.push(all.subarray(s, Math.min(all.length, s + chunk)));
        const results = await Promise.all(parts.map((part, pi) =>
          ashWorkerCall(session.recs[pi % W], { type: "ctfDbSumDirs", indices: part })
        ));
        const sumDb = new Float64Array(32769);
        let count = 0;
        for (const res of results) {
          if (!res || !res.sumDb || res.sumDb.length !== 32769) throw new Error("ctfDbSumDirs: bad partial");
          for (let b = 0; b < 32769; b++) sumDb[b] += res.sumDb[b];
          count += res.count || 0;
        }
        return { sumDb, count };
      },
      // Room pairs `[2][nFft]` through fade, delay and LF high-pass (see
      // stageAshRoom). Returns [{ pair, sumDb, count, spectra }]: the level
      // sums of normalize_brir_band before the fade, and the pair's interleaved
      // 65536-point half spectra if wanted. Takes over the pairs' buffers.
      filterRooms(pairs, p, hp, wantSpectra) {
        const { fade, fadeStart } = ashFadeTransition(p.fadeWin);
        return Promise.all(pairs.map((pair, g) => ashWorkerCall(session.recs[g % session.recs.length], {
          type: "roomFilter", pair, fade, fadeStart, delay: p.erDelaySmp, sos: hp ? hp.sos : [], fb: Boolean(hp && hp.fb), wantSpectra
        }, undefined, [pair.buffer])));
      },
      // DF average (dB per bin) over the main-thread engine's cells at
      // elevation indices `eis`. Cells are dealt out in azimuth order, so that
      // each worker needs the spectra of few rooms.
      async dfCalibMean(eis, room, hp, nFft) {
        const ex = ashMainCoreState.ex;
        const mem = ex.memory.buffer;
        const cells = new Float32Array(mem, ex.engine_ptr(0), ex.engine_len(0) / 4);
        const bases = new Float32Array(mem, ex.engine_ptr(1), ex.engine_len(1) / 4);
        const nAz = ASH_GRID_AZIMS.length, W = session.recs.length;
        const stride = cells.length / (ASH_GRID_ELEVS.length * nAz * 2);
        const count = eis.length * nAz; // ear pairs
        const parts = await Promise.all(session.recs.map((rec, wi) => {
          const from = Math.floor((wi * count) / W), n = Math.floor(((wi + 1) * count) / W) - from;
          const part = new Float32Array(n * 2 * stride);
          const channel = new Int32Array(n * 2).fill(-1);
          const groups = [];
          for (let i = 0; i < n; i++) {
            const az = Math.floor((from + i) / eis.length), ei = eis[(from + i) % eis.length];
            const at = (ei * nAz + az) * 2 * stride;
            part.set(cells.subarray(at, at + 2 * stride), i * 2 * stride);
            if (!bases.length) continue;
            const g = room.groupOfAz[az];
            if (!groups.includes(g)) groups.push(g);
            channel[i * 2] = groups.indexOf(g) * 2;
            channel[i * 2 + 1] = channel[i * 2] + 1;
          }
          const base = new Float32Array(groups.length * 2 * 65536);
          groups.forEach((g, i) => {
            for (let ear = 0; ear < 2; ear++) {
              const at = (g * 2 + ear) * nFft;
              base.set(bases.subarray(at, at + 65536), (i * 2 + ear) * 65536);
            }
          });
          return ashWorkerCall(rec, { type: "dfSum", cells: part, gain: ex.engine_scale(), channel, bases: base, sos: hp ? hp.sos : [], fb: Boolean(hp && hp.fb) },
            undefined, [part.buffer, channel.buffer, base.buffer]);
        }));
        const avg = new Float64Array(32769);
        for (const { sumDb } of parts) for (let b = 0; b < avg.length; b++) avg[b] += sumDb[b];
        for (let b = 0; b < avg.length; b++) avg[b] /= count * 2;
        return avg;
      }
    };
    return session;
  } catch (_) {
    return null;
  }
}

// BS.1770 integrated LUFS in a worker (ash-core kernel; coefficients from
// the js/mushra-loudness-and-generation.js helper). Channel slices are transferred zero-copy after
// slicing. Throws on any failure (no synchronous fallback).
async function computeIntegratedLufsInWorker(channels, fs) {
  if (typeof Worker === "undefined") throw new Error("Web Worker unavailable for LUFS measurement");
  const recs = ensureAshWorkerRecords(1);
  if (!recs || !recs.length) throw new Error("ASH worker pool unavailable for LUFS measurement");
  const slices = channels.map((ch) => ch.slice());
  try {
    const res = await ashWorkerCall(recs[0], { type: "lufs", fs, channels: slices }, undefined, slices.map((a) => a.buffer));
    if (!res || typeof res.lufs !== "number") throw new Error("LUFS measurement failed in worker");
    return res.lufs;
  } finally {
    scheduleAshPoolTeardown();
  }
}

// [elev][azim] {L,R} views over one flat buffer.
function ashGridFromFlat(flat) {
  const n = ASH_TOTAL_SAMPLES_HRIR;
  const grid = ASH_GRID_ELEVS.map((_, ei) => ASH_GRID_AZIMS.map((__, a) => {
    const base = (ei * ASH_GRID_AZIMS.length + a) * 2 * n;
    return { L: flat.subarray(base, base + n), R: flat.subarray(base + n, base + 2 * n) };
  }));
  return grid;
}

// The part of a fade window between its leading ones and trailing zeros, as a
// copy: cloning a subarray would send the whole window.
function ashFadeTransition(win) {
  let fadeStart = 0, end = win.length;
  while (fadeStart < end && win[fadeStart] === 1) fadeStart++;
  while (end > fadeStart && win[end - 1] === 0) end--;
  return { fadeStart, fade: win.slice(fadeStart, end) };
}

// Precompiled grid whose measurements already are the elevation/azimuth order.
function ashIsStandardGrid(src, opts) {
  const nAz = ASH_GRID_AZIMS.length, p = src.sourcePositions;
  return Boolean(opts.preprocessed) && !ashFixKindOf(ashDirFixFromUi(opts.dirFixUi))[0] &&
    src.irFlat instanceof Float32Array && src.nMeasurements === ASH_GRID_ELEVS.length * nAz &&
    ASH_GRID_ELEVS.every((el, e) => ASH_GRID_AZIMS.every((az, a) => {
      const i = (e * nAz + a) * 3;
      return p[i] === az && p[i + 1] === el;
    }));
}

// SOFA direction fix -> [kind, azimuth offset, elevation offset] of
// native/ash-core/src/grid.rs nearest_grid.
function ashFixKindOf(fix) {
  if (fix == null) return [0, 0, 0];
  if (typeof fix === "string") {
    const map = { flip_azimuth: 1, front_back: 2, left_start: 3, right_start: 4, invert_elevation: 5, back_cw_start: 6 };
    return [map[fix] || 0, 0, 0];
  }
  if (fix.kind === "offset") return [7, fix.az || 0, 0];
  if (fix.kind === "elevation_offset") return [8, 0, fix.el || 0];
  return [0, 0, 0];
}

// Measurements per worker above which WebGPU averages their spectra faster.
const ASH_GPU_GRID_MIN = 80;

// Worker-backed grid build (js/ash-toolset.js ashHrirGridFlat). Many grid
// directions can share a measurement, so the workers process each distinct
// measurement once and the grid is put together here.
async function buildAshHrirGridDatasetWorker(src, opts, session) {
  const nDirs = ASH_GRID_ELEVS.length * ASH_GRID_AZIMS.length, pairLen = 2 * ASH_TOTAL_SAMPLES_HRIR;
  if (opts.onProgress) await opts.onProgress(0, "Stage 1/6: Building HRIR grid (nearest-direction mapping)...");
  const positions = src.sourcePositions, nRecv = src.nReceivers, irLen = src.irLen;
  const lp = designButterworthMainWasm(10000, 44100, 8, false);
  const plan = src.fs !== 44100 ? ashResamplePlan(src.fs, 44100) : { up: 1, down: 1 };
  if (!lp || !plan) throw new Error("ash-core unavailable (grid filters)");
  let keep = Math.min(ASH_TOTAL_SAMPLES_HRIR, irLen);
  if (src.fs !== 44100) keep = roundHalfEven((keep * 44100) / src.fs);
  const fix = ashFixKindOf(ashDirFixFromUi(opts.dirFixUi));
  if (ashIsStandardGrid(src, opts)) {
    const flat = new Float32Array(nDirs * pairLen);
    const recs = session.recs;
    const per = nRecv * irLen, count = recs.length;
    await Promise.all(recs.map(async (rec, wi) => {
      const from = Math.floor(wi * nDirs / count), to = Math.floor((wi + 1) * nDirs / count);
      const ir = src.irFlat.slice(from * per, to * per);
      const { pairs } = await ashWorkerCall(rec, {
        type: "gridPairs", ir, nRecv, irLen, keep, lp, plan, weight: null
      }, undefined, [ir.buffer]);
      flat.set(pairs, from * pairLen);
    }));
    return { flat, ctf: null };
  }

  const nearest = withAshMainHeap((ex, heap) => {
    const outPtr = heap.out(Int32Array, nDirs);
    ex.nearest_grid(heap.put(Float32Array.from(positions)), src.nMeasurements, ...fix, outPtr);
    return heap.read(Int32Array, outPtr, nDirs);
  });
  const used = [...new Set(nearest)];
  const slot = new Int32Array(src.nMeasurements);
  used.forEach((m, i) => { slot[m] = i; });
  const weight = new Int32Array(used.length);
  for (const m of nearest) weight[slot[m]]++;

  const W = session.recs.length, n = used.length;
  const shards = session.recs.map((rec, wi) => ({ rec, from: Math.floor((wi * n) / W), to: Math.floor(((wi + 1) * n) / W) }))
    .filter((s) => s.to > s.from);
  // Aligned measurements of each shard, or their weighted dB sums; either way
  // they stay in the workers for the EQ.
  const load = (sums) => Promise.all(shards.map(({ rec, from, to }) => {
    const per = nRecv * irLen;
    const ir = new Float32Array((to - from) * per);
    for (let i = from; i < to; i++) ir.set(src.irFlat.subarray(used[i] * per, (used[i] + 1) * per), (i - from) * per);
    return ashWorkerCall(rec, {
      type: "gridPairs", ir, nRecv, irLen, keep, lp, plan, weight: sums ? weight.slice(from, to) : null
    }, undefined, [ir.buffer]);
  }));
  const assemble = (parts) => {
    const flat = new Float32Array(nDirs * pairLen);
    const pairs = parts.flatMap(({ pairs: p }) => Array.from({ length: p.length / pairLen }, (_, i) => p.subarray(i * pairLen, (i + 1) * pairLen)));
    nearest.forEach((m, i) => flat.set(pairs[slot[m]], i * pairLen));
    return flat;
  };
  if (opts.preprocessed) return { flat: assemble(await load(false)), ctf: null };

  if (opts.onProgress) await opts.onProgress(0.55, "Stage 2/6: HRIR diffuse-field EQ (raw SOFA workflow)...");
  let avgDb = null;
  if (typeof ashWebGpu !== "undefined" && ashWebGpu.ready() && n / W > ASH_GPU_GRID_MIN) {
    const parts = await load(false);
    try {
      avgDb = await ashWebGpu.averageGrid(assemble(parts));
    } catch (err) {
      console.warn("WebGPU grid average failed, using WASM:", err);
    }
  }
  if (!avgDb) {
    avgDb = new Float64Array(32769);
    for (const { sumDb } of await load(true)) for (let b = 0; b < avgDb.length; b++) avgDb[b] += sumDb[b];
    for (let b = 0; b < avgDb.length; b++) avgDb[b] /= nDirs * 2;
  }

  const roundedDirs = roundedDirectionsFromIndicesAsh(used, positions);
  const uniqueRounded = new Set(roundedDirs.map(([az, el]) => az * 1000 + el));
  const uniqueElevations = new Set();
  for (let m = 0; m < src.nMeasurements; m++) uniqueElevations.add(Math.round((Number(positions[m * 3 + 1]) || 0) * 1000) / 1000);
  let adj = null;
  if (uniqueRounded.size < 16 || uniqueElevations.size === 1) {
    if (opts.onProgress) await opts.onProgress(0.78, "Stage 2/6: Sparse-direction CTF adjustment filter...");
    adj = await adjustCtfBasedOnDirectionsAsh(roundedDirs, opts.onProgress, session);
  }
  const { fir, plain, leveled } = withAshMainHeap((ex, heap) => {
    const firPtr = heap.out(Float32Array, ASH_TOTAL_SAMPLES_HRIR), curves = heap.out(Float64Array, 2 * 32769);
    ex.grid_eq(heap.put(avgDb), adj ? heap.put(adj) : 0, firPtr, curves);
    return {
      fir: heap.read(Float32Array, firPtr, ASH_TOTAL_SAMPLES_HRIR),
      plain: heap.read(Float64Array, curves, 32769),
      leveled: heap.read(Float64Array, curves + 32769 * 8, 32769)
    };
  });
  let sos = [];
  if (opts.lfSuppression && opts.suppCutoffHz >= 8) {
    sos = designButterworthMainWasm(opts.suppCutoffHz, 44100, opts.suppZeroPhase ? 4 : 9, true);
    if (!sos) throw new Error("ash-core unavailable (LF suppression design)");
  }
  const done = await Promise.all(shards.map(({ rec }) =>
    ashWorkerCall(rec, { type: "gridFinish", fir, sos, zeroPhase: Boolean(opts.suppZeroPhase) })));
  return {
    flat: assemble(done),
    ctf: { curves: { plain, leveled, adj: adj && adj.map((v) => 20 * Math.log10(Math.max(v, 1e-12))) }, db: {} }
  };
}

// dB curve of a dataset's common transfer function: "plain", "leveled" or
// "adj" (null unless the dataset is sparse).
function ashCtfDb(ctf, kind) {
  if (!ctf || !ctf.curves[kind]) return null;
  if (!ctf.db[kind]) {
    ctf.db[kind] = withAshMainHeap((ex, heap) => {
      const outPtr = heap.out(Float64Array, 32769);
      ex.min_phase_db(heap.put(ctf.curves[kind]), kind === "plain" ? 6 : 0, kind === "adj" ? 1024 : 4096, outPtr);
      return heap.read(Float64Array, outPtr, 32769);
    });
  }
  return ctf.db[kind];
}

// Prefetch the EQ-FIR / LF-sub / CTF-reference assets for the CURRENT
// selections into the IndexedDB/HTTP caches while the user is still
// choosing settings. Generation itself then stays pure compute: with the
// WASM stages finishing in tens of ms, an uncached fetch would otherwise
// leave every worker idle at the EQ/LF stage barrier.
function prefetchAshEqSub() {
  try {
    const gv = (id) => { const el = document.getElementById(id); return el ? el.value : undefined; };
    const on = (id) => { const el = document.getElementById(id); return !!(el && el.checked); };
    if (typeof fetchAshEqFir === "function") {
      if (gv("ashRoomTargetSelect") != null) fetchAshEqFir("room", gv("ashRoomTargetSelect")).catch(() => {});
      if (gv("ashDriverEarSelect") != null) fetchAshEqFir("pinna", gv("ashDriverEarSelect")).catch(() => {});
      if (gv("ashLoudnessSelect") != null) fetchAshEqFir("elf", gv("ashLoudnessSelect")).catch(() => {});
      fetchAshHpRolloffFir(on("ashHpRolloffCheck")).catch(() => {});
    }
    const xo = parseFloat(gv("ashLfXoverSlider")) || 0;
    if (typeof fetchAshLfBrir === "function" && xo >= 8 && gv("ashLfExtSelect") && gv("ashLfExtSelect") !== "none") {
      fetchAshLfBrir(gv("ashLfExtSelect")).catch(() => {});
    }
    // Warm only the raw bytes (IDB-cached): fetchAshNpyMatrix would pin the
    // parsed 3.5 MB matrix in ashState.npyCache for the page lifetime.
    // Synthesis parses on demand (overlapped with worker stages).
    if (typeof fetchAshArrayBuffer === "function" && typeof ASH_GITHUB_RAW_BASE !== "undefined") {
      fetchAshArrayBuffer(`${ASH_GITHUB_RAW_BASE}data/interim/hrir/intrp/hrir_averaged_reference.npy`).catch(() => {});
    }
  } catch (_) {}
}

// Pre-warm on idle after load: spawn only TWO workers and round-trip a
// ping so importScripts + JIT + WASM compile happen before the first
// synthesis, without holding the full pool resident for users who may
// never generate. Sessions top the pool up to the full target on demand.
// Also triggered by Generate-button intent (pointerdown/focus) so a click
// that lands before the idle callback still overlaps the spawn. The pool
// ends two minutes after its last use: speed after a hard reload
// comes from the disk caches (Cache Storage / service worker / IDB), not
// from retaining workers.
function prewarmAshWorkers() {
  if (ashPrewarmed && ashWorkerPool.recs && ashWorkerPool.recs.some((r) => !r.failed)) return;
  ashPrewarmed = true;
  prefetchAshEqSub();
  // Deliberately no initAshMainCore() here: the main-thread instance stays
  // unloaded at idle (workers compile their own from Cache Storage for the
  // ping); createAshWorkerSession performs the lazy init at first synthesis.
  try {
    if (typeof Worker === "undefined") return;
    const recs = ensureAshWorkerRecords(2);
    for (const rec of recs) ashWorkerCall(rec, { type: "ping" }).catch(() => {});
    scheduleAshPoolTeardown(); // don't hold even the warm pair indefinitely
  } catch (_) {}
}
try {
  const synBtnPre = document.getElementById("ashSynthesizeBtn");
  if (synBtnPre) {
    synBtnPre.addEventListener("pointerdown", () => prewarmAshWorkers(), { passive: true });
    synBtnPre.addEventListener("focus", () => prewarmAshWorkers(), { passive: true });
  }
} catch (_) {}
// No workers spawn and no EQ/LF prefetch runs at load (idle memory first):
// the pointerdown/focus intent above triggers prewarmAshWorkers (which also
// prefetches) so the spawn overlaps the Generate click; sessions spawn on
// demand regardless. Disk caches keep that first spawn cheap.
// The main-thread Instance is retained once created (boot gate at load):
// synchronous recalculateAll/IR-prep/spectra paths are mandatory-WASM with
// no JS kernels, so the instance must stay live (see warmAshCoreModule).
// Release all worker memory when the page goes away.
try { document.addEventListener("pagehide", () => terminateAshWorkerPool()); } catch (_) {}
