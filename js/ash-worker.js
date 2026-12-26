/**
 * ASH synthesis worker. All DSP kernels run in the ash-core WASM core
 * (native/ash-core, vendor/ash-core, ABI 2) — there is intentionally NO
 * JS fallback in the worker: if the core cannot load or a task fails, the
 * error propagates and the page session fails (js/ash-worker-pool.js).
 * js/ash-shared-jobs.js is the only page script imported; filters are designed on the main thread
 * except for BS.1770, an ash-core export. The worker only receives plain
 * typed-array data; all DOM/fetch/AudioContext work stays on the main thread.
 */
const _ashWorkerVer = new URLSearchParams(self.location.search).get("v");
const _ashWorkerSfx = _ashWorkerVer ? `?v=${_ashWorkerVer}` : "";
importScripts(`ash-shared-jobs.js${_ashWorkerSfx}`);

function computeItuBs1770KWeightingCoeffs(ex, fs) {
  const ptr = ex.alloc_bytes(10 * 8);
  try {
    ex.bs1770_coeffs(fs, ptr);
    const c = new Float64Array(ex.memory.buffer, ptr, 10);
    return {
      s1: { b0: c[0], b1: c[1], b2: c[2], a1: c[3], a2: c[4] },
      s2: { b0: c[5], b1: c[6], b2: c[7], a1: c[8], a2: c[9] }
    };
  } finally { ex.free_bytes(ptr, 10 * 8); }
}

// State between tasks (the DSP state itself lives in the WASM core).
const ashW = {
  nPairs: 0, // resident measurements (gridPairs)
  channel: null, // input for renderChannel (renderInput)
  ctfRef: null // {nCh} staged by setCtfRef
};

// =========================================================================
// ASH WASM core (native/ash-core, vendor/ash-core, ABI 1) — the only
// engine in this worker. One single-threaded instance per worker
// (parallelism stays in the js/ash-worker-pool.js pool); any load/task failure errors
// the task so js/ash-worker-pool.js fails the session and generation aborts.
// =========================================================================
const ashWasmState = { ex: null, ready: null, failed: false, externalMod: null };

function ashDetectSimd() {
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

function ashInitWasm(precompiledMod) {
  if (precompiledMod && !ashWasmState.externalMod) ashWasmState.externalMod = precompiledMod;
  if (ashWasmState.ex) return Promise.resolve(ashWasmState.ex);
  if (ashWasmState.failed) return Promise.resolve(null);
  if (!ashWasmState.ready) {
    ashWasmState.ready = (async () => {
      try {
        let instance;
        if (ashWasmState.externalMod) {
          instance = await WebAssembly.instantiate(ashWasmState.externalMod, {});
        } else {
          // Fallback path when the shared compiled module has not arrived
          // yet: same disk-backed Cache Storage cache the main thread uses
          // (js/ash-worker-pool.js), so this copy is local after the first visit too.
          // SIMD-only build (scalar variants dropped).
          if (!ashDetectSimd()) throw new Error("ash-core requires WebAssembly SIMD (simd128)");
          const file = "ash-core-simd.wasm";
          const url = new URL(`../vendor/ash-core/${file}${_ashWorkerSfx}`, self.location.href).href;
          let bytes = null;
          try {
            if (typeof caches !== "undefined") {
              const cache = await caches.open("ash-core-v2");
              const hit = await cache.match(url);
              if (hit) bytes = await hit.arrayBuffer();
              else {
                const res = await fetch(url);
                if (!res.ok) throw new Error(`ash-core fetch failed (${res.status})`);
                try { await cache.put(url, res.clone()); } catch (_) {}
                bytes = await res.arrayBuffer();
              }
            }
          } catch (_) { bytes = null; }
          if (!bytes) {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`ash-core fetch failed (${res.status})`);
            bytes = await res.arrayBuffer();
          }
          const inst = await WebAssembly.instantiate(bytes, {});
          instance = inst.instance;
        }
        const ex = instance.exports;
        if (!ex || typeof ex.abi_version !== "function" || ex.abi_version() !== 2) throw new Error("ash-core ABI mismatch (want 2)");
        ex.init();
        ashWasmState.ex = ex;
        return ex;
      } catch (err) {
        ashWasmState.failed = true;
        ashWasmState.ex = null;
        try { console.warn("ash-core WASM unavailable:", err); } catch (_) {}
        return null;
      }
    })();
  }
  return ashWasmState.ready;
}

function awAlloc(ex, Type, arr) {
  const ptr = ex.alloc_bytes(arr.byteLength);
  new Type(ex.memory.buffer, ptr, arr.length).set(arr);
  return { ptr, bytes: arr.byteLength, read: (T = Type, n = arr.length) => new T(ex.memory.buffer, ptr, n) };
}
function awOut(ex, Type, n) {
  const ptr = ex.alloc_bytes(n * Type.BYTES_PER_ELEMENT);
  return { ptr, bytes: n * Type.BYTES_PER_ELEMENT, read: (T = Type) => new T(ex.memory.buffer, ptr, n) };
}
function awFree(ex, a) { if (a) { try { ex.free_bytes(a.ptr, a.bytes); } catch (_) {} } }
function ashFlattenSos(sections) {
  const flat = new Float64Array((sections || []).length * 5);
  (sections || []).forEach((s, i) => { flat[i * 5] = s.b0; flat[i * 5 + 1] = s.b1; flat[i * 5 + 2] = s.b2; flat[i * 5 + 3] = s.a1; flat[i * 5 + 4] = s.a2; });
  return flat;
}
function ashPairs(ex, ptr) {
  const pairs = new Float32Array(ex.memory.buffer, ptr, ashW.nPairs * 512).slice();
  return { pairs, transfer: [pairs.buffer] };
}

async function ashWHandleWasm(m, progress) {
  const ex = ashWasmState.ex;
  const DF_HALF_W = 32769;
  switch (m.type) {
    case "ping": return {};
    case "reset": {
      try { ex.init(); } catch (_) {}
      ashW.ctfRef = ashW.channel = null;
      return {};
    }
    // Peak-align the measurements in `ir`; they stay resident for gridFinish.
    // `weight`: also sum their dB spectra; null: return them right away.
    case "gridPairs": {
      const iA = awAlloc(ex, Float32Array, m.ir), lA = awAlloc(ex, Float64Array, ashFlattenSos(m.lp));
      const { up, down, halfLen, taps } = m.plan;
      const tA = taps ? awAlloc(ex, Float32Array, taps) : null;
      const n = m.ir.length / (m.nRecv * m.irLen);
      const ptr = ex.pairs_load(iA.ptr, m.ir.length, m.nRecv, m.irLen, m.keep, lA.ptr, m.lp.length,
        tA ? tA.ptr : 0, tA ? taps.length : 0, tA ? up : 0, down, halfLen || 0);
      awFree(ex, iA); awFree(ex, lA); awFree(ex, tA);
      ashW.nPairs = n;
      if (!m.weight) return ashPairs(ex, ptr);
      const wA = awAlloc(ex, Int32Array, m.weight), oA = awOut(ex, Float32Array, DF_HALF_W);
      ex.pairs_db_sum(wA.ptr, n, oA.ptr);
      const sumDb = oA.read().slice();
      awFree(ex, wA); awFree(ex, oA);
      return { sumDb, transfer: [sumDb.buffer] };
    }
    case "gridFinish": {
      const fA = awAlloc(ex, Float32Array, m.fir), sA = awAlloc(ex, Float64Array, ashFlattenSos(m.sos));
      const ptr = ex.pairs_finish(fA.ptr, m.fir.length, sA.ptr, m.sos.length, m.zeroPhase ? 1 : 0);
      awFree(ex, fA); awFree(ex, sA);
      return ashPairs(ex, ptr);
    }
    case "renderInput": {
      ashW.channel = m.channel;
      return {};
    }
    case "renderChannel": {
      const channel = ashW.channel, n = channel.length;
      ashW.channel = null;
      const x = awAlloc(ex, Float32Array, channel), h = awAlloc(ex, Float32Array, m.eq);
      const out = awOut(ex, Float32Array, n);
      try {
        ex.convolve_f32(x.ptr, n, h.ptr, m.eq.length, out.ptr, n);
        channel.set(out.read());
        return { channel, peak: ex.engine_channel_peak(out.ptr, n), transfer: [channel.buffer] };
      } finally {
        awFree(ex, x); awFree(ex, h); awFree(ex, out);
      }
    }
    case "roomFilter": {
      const n = m.pair.length / 2;
      const pA = awAlloc(ex, Float32Array, m.pair), fA = awAlloc(ex, Float64Array, m.fade);
      const sA = awAlloc(ex, Float64Array, ashFlattenSos(m.sos)), bA = awOut(ex, Float64Array, 3);
      const oA = m.wantSpectra ? awOut(ex, Float32Array, 4 * DF_HALF_W) : null;
      ex.room_pair(pA.ptr, n, n, fA.ptr, m.fade.length, m.fadeStart, m.delay, sA.ptr, m.sos.length, m.fb ? 1 : 0, oA ? oA.ptr : 0, 0, bA.ptr);
      const [sumDb, count] = bA.read();
      m.pair.set(pA.read());
      const spectra = oA ? oA.read().slice() : null;
      for (const a of [pA, fA, sA, bA, oA]) awFree(ex, a);
      return { pair: m.pair, sumDb, count, spectra, transfer: spectra ? [m.pair.buffer, spectra.buffer] : [m.pair.buffer] };
    }
    case "smoothGaussianOctave": {
      const n = m.halfMag.length;
      const dA = awAlloc(ex, Float64Array, m.halfMag);
      const oA = awOut(ex, Float32Array, n);
      try { ex.smooth_gaussian_octave(dA.ptr, n, m.fraction, oA.ptr); }
      finally { awFree(ex, dA); }
      const smoothed = Float64Array.from(oA.read());
      awFree(ex, oA);
      return { smoothed, transfer: [smoothed.buffer] };
    }
    case "buildParametricEq": {
      const dA = awAlloc(ex, Float64Array, m.halfMagInv);
      const oA = awOut(ex, Float32Array, 8192);
      let cost;
      try { cost = ex.build_parametric_eq(dA.ptr, m.halfMagInv.length, m.lowHz, m.highHz, oA.ptr, 8192); }
      finally { awFree(ex, dA); }
      const impulse = Float64Array.from(oA.read());
      awFree(ex, oA);
      return { impulse, cost, transfer: [impulse.buffer] };
    }
    case "lufs": {
      const { s1, s2 } = computeItuBs1770KWeightingCoeffs(ex, m.fs);
      const cf = new Float64Array([s1.b0, s1.b1, s1.b2, s1.a1, s1.a2, s2.b0, s2.b1, s2.b2, s2.a1, s2.a2]);
      const c0 = m.channels[0];
      const c1 = m.channels[1] || m.channels[0];
      const a0 = awAlloc(ex, Float32Array, c0);
      const a1 = awAlloc(ex, Float32Array, c1);
      const aC = awAlloc(ex, Float64Array, cf);
      let val;
      try { val = ex.lufs(a0.ptr, a1.ptr, c0.length, m.fs, aC.ptr); }
      finally { awFree(ex, a0); awFree(ex, a1); awFree(ex, aC); }
      return { lufs: val };
    }
    case "dfSum": {
      const cA = awAlloc(ex, Float32Array, m.cells);
      const chA = awAlloc(ex, Int32Array, m.channel);
      const bA = awAlloc(ex, Float32Array, m.bases);
      const sA = awAlloc(ex, Float64Array, ashFlattenSos(m.sos));
      const oA = awOut(ex, Float32Array, DF_HALF_W);
      ex.df_sum(cA.ptr, m.cells.length, m.gain, chA.ptr, m.channel.length, bA.ptr, m.bases.length / 65536, sA.ptr, m.sos.length, m.fb ? 1 : 0, oA.ptr);
      const sumDb = oA.read().slice();
      for (const a of [cA, chA, bA, sA, oA]) awFree(ex, a);
      return { sumDb, transfer: [sumDb.buffer] };
    }
    case "setCtfRef": {
      const a = awAlloc(ex, Float32Array, m.values);
      try { ex.set_ctf_ref(a.ptr, m.values.length, m.nCh, m.nSamp); } finally { awFree(ex, a); }
      ashW.ctfRef = { nCh: m.nCh };
      return {};
    }
    case "ctfDbSumDirs": {
      const idxA = awAlloc(ex, Int32Array, m.indices);
      const oA = awOut(ex, Float32Array, DF_HALF_W);
      ex.ctf_db_sum_dirs(idxA.ptr, m.indices.length, oA.ptr);
      const sumDb = oA.read().slice();
      awFree(ex, idxA); awFree(ex, oA);
      return { sumDb, count: m.indices.length * (ashW.ctfRef ? ashW.ctfRef.nCh : 0), transfer: [sumDb.buffer] };
    }
    default:
      throw new Error(`Unknown ASH worker task: ${m.type}`);
  }
}

// Run every batch the page puts into its shared memory.
async function ashServeSharedJobs(memory, ptr) {
  const ex = await ashInitWasm();
  if (!ex) return;
  const ctl = new Int32Array(memory.buffer, ptr, ASH_JOB_CTL_WORDS), own = {};
  for (;;) {
    const batch = Atomics.load(ctl, 0);
    ashRunSharedJobs(ex, own, memory, ctl);
    const wait = Atomics.waitAsync(ctl, 0, batch);
    if (wait.async) await wait.value;
  }
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m && m.type === "sharedJobs") {
    ashServeSharedJobs(m.memory, m.ptr);
    return;
  }
  if (m && m.type === "initWasmModule") {
    if (m.module) ashInitWasm(m.module);
    return;
  }
  const id = m.id;
  const progress = (frac, label) => {
    try { self.postMessage({ id, progress: true, frac, label }); } catch (_) {}
  };
  try {
    const ex = await ashInitWasm();
    if (!ex) throw new Error("ash-core WASM unavailable");
    const res = await ashWHandleWasm(m, progress);
    const { transfer, ...data } = res || {};
    self.postMessage({ id, ok: true, ...data }, transfer || []);
  } catch (err) {
    try { self.postMessage({ id, ok: false, error: String((err && err.stack) || err) }); } catch (_) {}
  }
};
