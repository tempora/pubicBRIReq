    /**
     * ============================================================================
     * 28. EXPERIMENTAL VIRTUAL-7.1 UPMIX (post-DSP binaural fold)
     * ============================================================================
     * Stereo chain output is upmixed to virtual speakers (upstream ASH E-APO
     * defaults: L/R ∓30, C 0, sides ∓90, rears ∓135, all el 0), each convolved
     * with its ASH BRIR/HRTF pair and summed to ears. Runs in the custom WASM
     * worklet (js/upmix71-worklet.js + vendor/upmix71/) with a WebAudio mirror fallback.
     * While enabled the loaded BRIR wet path is bypassed (js/audio-engine.js hooks).
     * Matrix factors replicate upstream e_apo_config_creation.py (Method B
     * gain_adjust 0.6237: front 0.62, side 0.44, rear 0.31, center 0.44;
     * sides/rears are pure difference signals; SUB row silent).
     * ============================================================================ */
    const UPMIX71_ASSET_V = "20261224-19";
    const UPMIX71_SPEAKERS = ["FL", "FR", "C", "LFE", "SL", "SR", "RL", "RR"];
    const UPMIX71_DEFAULTS = {
      FL:  { gainDb: 0.0, muted: false, azimuthDeg: -30, elevationDeg: 0 },
      FR:  { gainDb: 0.0, muted: false, azimuthDeg: 30, elevationDeg: 0 },
      C:   { gainDb: 0.0, muted: false, azimuthDeg: 0, elevationDeg: 0 },
      LFE: { gainDb: 0.0, muted: true, azimuthDeg: 0, elevationDeg: 0 },
      SL:  { gainDb: 0.0, muted: false, azimuthDeg: -90, elevationDeg: 0 },
      SR:  { gainDb: 0.0, muted: false, azimuthDeg: 90, elevationDeg: 0 },
      RL:  { gainDb: 0.0, muted: false, azimuthDeg: -135, elevationDeg: 0 },
      RR:  { gainDb: 0.0, muted: false, azimuthDeg: 135, elevationDeg: 0 }
    };
    let upmix71Stage = null;
    let upmix71Wired = false;
    let upmix71EnsurePromise = null; // in-flight guard for ensureUpmix71StageAndWire
    let upmix71EnsureLastFailAt = 0; // throttle: failed activation attempts (expensive IR prep) retry at most every 30 s
    let upmix71WasmFailed = false;
    let upmix71ProcessorOkCtx = null;
    let upmix71TestHrirs = null; // Float32Array(16*256) @44100, tests only
    let upmix71GridCache = null; // { key, grid }
    let upmix71GridWanted = false; // background grid only on surround intent (idle memory)
    let upmix71FloatCache = null; // { key, floats }
    let upmix71HrirSeq = 0;
    let upmix71HrirTimer = null;
    let upmix71CollapsedRebuildTimer = null;
    let upmix71IrCache = null; // { key, floats (16*taps contiguous), taps }
    let upmix71GridBuildPromise = null;
    let upmix71GridFailKey = null;
    let upmix71GridFailCount = 0;
    let upmix71GridNextRetryAt = 0;
    let upmix71PrepBlocked = false; // test hook: toggle must never build
    let upmix71PathSpectra = null; // { key, spectra[16] } log-grid spectra of the BRIR set
    let upmix71AggCache = null; // { key, magSqL, magSqR, normSq } DF aggregate for the graph

    const upmix71Db2Lin = (db) => Math.pow(10.0, db / 20.0);
    const upmix71ClampNum = (v, lo, hi, dflt) => (isFinite(v) ? Math.max(lo, Math.min(hi, v)) : dflt);

    // Signed GUI azimuth (negative = left, upstream TOOLTIP_AZIMUTH) ->
    // ASH internal grid azimuth 0..355 (upstream: dezired_az = -az mod 360).
    function upmix71SignedToAshAzimuth(azDeg) {
      const a = Number(azDeg) || 0;
      return ((-a) % 360 + 360) % 360;
    }

    // Upstream audio-channel modes (constants.AUDIO_CHANNELS) + upmix51
    // enhancement. Input slots are physical stream channels:
    // 0 FL, 1 FR, 2 C, 3 LFE, 4 SL, 5 SR, 6 RL, 7 RR (true51 WAV slots
    // 4/5 are BL/BR and route to RL/RR rows). Matrix is 8 speakers x 8 slots.
    const UPMIX71_MODES = ["2.0", "upmix71", "upmix51", "true51", "true71", "downmix71"];
    let upmix71PostSpec = null; // { stages, apo } built by js/audio-engine.js in surround mode
    let upmix71McBuffer = null; // decoded multichannel file buffer (Phase 5)
    let upmix71McSourceNode = null;

    function upmix71ModeOf(cfg) {
      if (cfg && UPMIX71_MODES.includes(cfg.mode)) return cfg.mode;
      const l = cfg?.layout;
      if (l === "2.0") return "2.0";
      if (l === "5.1") return "upmix51";
      return "upmix71";
    }
    function upmix71LayoutOfMode(mode) {
      if (mode === "2.0") return "2.0";
      if (mode === "upmix51" || mode === "true51") return "5.1";
      return "7.1";
    }
    function upmix71IsMultichannelMode(cfg) {
      const m = upmix71ModeOf(cfg || state.upmix71);
      return m === "true51" || m === "true71" || m === "downmix71";
    }
    function upmix71Round1Db(v) {
      const r = typeof roundHalfEven === "function" ? roundHalfEven(v * 10) / 10 : Math.round(v * 10) / 10;
      return Math.max(-100, Math.min(20, r));
    }
    // One-time migration of legacy persisted state (layout/autoPreamp fields).
    function migrateUpmix71State() {
      const cfg = state.upmix71;
      if (!cfg) return;
      const firstMigration = !cfg._migratedV2;
      if (!UPMIX71_MODES.includes(cfg.mode)) cfg.mode = upmix71ModeOf(cfg);
      cfg.layout = upmix71LayoutOfMode(cfg.mode);
      if (cfg.profile !== "exact" && cfg.profile !== "enhanced") cfg.profile = "enhanced";
      if (typeof cfg.centerSymmetrize !== "boolean") cfg.centerSymmetrize = cfg.profile === "enhanced";
      if (!["all", "low", "mid", "off"].includes(cfg.autoPreampMode)) {
        cfg.autoPreampMode = cfg.autoPreamp === false ? "off" : "all";
        // Legacy preampDb held the previous AUTO result, not a manual offset.
        if (firstMigration && cfg.autoPreamp !== false) cfg.preampDb = 0;
      }
      cfg.autoPreamp = cfg.autoPreampMode !== "off";
      if (!isFinite(Number(cfg.frontDirectDb))) cfg.frontDirectDb = 0;
      cfg.frontDirectDb = Math.max(-12, Math.min(0, Number(cfg.frontDirectDb) || 0));
      if (!isFinite(Number(cfg.centerDirectDb))) cfg.centerDirectDb = 0;
      cfg.centerDirectDb = Math.max(-18, Math.min(0, Number(cfg.centerDirectDb) || 0));
      if (typeof cfg.decorrelateTail !== "boolean") cfg.decorrelateTail = true;
      if (typeof cfg.efficientCore !== "boolean") cfg.efficientCore = false;
      if (typeof cfg.collapsePaths !== "boolean") cfg.collapsePaths = true;
      if (!Array.isArray(cfg.calibDelays) || cfg.calibDelays.length !== 8 || cfg.calibDelays.some((v) => !isFinite(Number(v)))) {
        cfg.calibDelays = [0, 0, 0, 0, 0, 0, 0, 0];
      } else {
        cfg.calibDelays = cfg.calibDelays.map((v) => Math.max(0, Math.min(512, Number(v) || 0)));
      }
      cfg._migratedV2 = true;
    }

    // Upstream e_apo_config_creation.py routing for the selected mode
    // (factors rounded 2dp half-even as Python round()). Method B
    // sides/rears are pure difference signals; SUB=0 in upmix modes;
    // true modes feed C+SUB into the center BRIR pair (gain_c), no LP.
    // Enhanced-only deviation: an LFE speaker row (120 Hz LP, center pair):
    // upmix modes feed it 0.5*(L+R); true modes reroute SUB to it while it
    // is unmuted (muted falls back to upstream C+SUB). Exact = upstream.
    const UPMIX71_MODE_CODES = { "2.0": 0, upmix71: 1, upmix51: 2, true51: 3, true71: 4, downmix71: 5 };
    function computeUpmix71Routing(cfgIn) {
      const cfg = cfgIn || state.upmix71;
      const mode = upmix71ModeOf(cfg);
      // WASM routing (native/upmix71 `routing` export; byte-exact vs the
      // JS body below, which remains the bootstrap fallback).
      {
        const ex = upmix71PrepEx("routing");
        const modeCode = UPMIX71_MODE_CODES[mode];
        if (ex && modeCode !== undefined && cfg) {
          let calibP = 0, gdbP = 0, chP = 0, mP = 0, gP = 0, dP = 0;
          try {
            const calib = new Float64Array(8);
            for (let s = 0; s < 8; s++) calib[s] = Number(cfg.calibDelays?.[s]) || 0;
            calibP = upmix71AllocF64(ex, calib);
            const gdb = new Float64Array(8);
            const flags = new Uint8Array(8);
            UPMIX71_SPEAKERS.forEach((id, s) => {
              const ch = cfg.channels?.[id];
              gdb[s] = Number(ch?.gainDb) || 0;
              flags[s] = (ch ? 1 : 0) | (ch?.muted ? 2 : 0);
            });
            gdbP = upmix71AllocF64(ex, gdb);
            chP = ex.alloc_bytes(8);
            new Uint8Array(ex.memory.buffer, chP, 8).set(flags);
            mP = ex.alloc_bytes(64 * 4); gP = ex.alloc_bytes(8 * 4); dP = ex.alloc_bytes(8 * 4);
            const enhanced = cfg.profile !== "exact";
            const lfeUnmuted = enhanced && cfg.channels?.LFE && !cfg.channels.LFE.muted;
            const rc = ex.routing(modeCode, cfg.method !== "A" ? 1 : 0, enhanced ? 1 : 0, lfeUnmuted ? 1 : 0,
              Number(cfg.sideDelaySamples) || 0, Number(cfg.rearDelaySamples) || 0,
              calibP, gdbP, chP, mP, gP, dP);
            if (rc === 1) {
              return {
                mode,
                matrix: Float32Array.from(new Float32Array(ex.memory.buffer, mP, 64)),
                gains: Float32Array.from(new Float32Array(ex.memory.buffer, gP, 8)),
                delays: Float32Array.from(new Float32Array(ex.memory.buffer, dP, 8)),
              };
            }
          } catch (_) {}
          finally {
            try { if (calibP) ex.free_bytes(calibP, 64); } catch (_) {}
            try { if (gdbP) ex.free_bytes(gdbP, 64); } catch (_) {}
            try { if (chP) ex.free_bytes(chP, 8); } catch (_) {}
            try { if (mP) ex.free_bytes(mP, 256); } catch (_) {}
            try { if (gP) ex.free_bytes(gP, 32); } catch (_) {}
            try { if (dP) ex.free_bytes(dP, 32); } catch (_) {}
          }
        }
      }
      const m = new Float32Array(64);
      const set = (s, slot, v) => { m[s * 8 + slot] = v; };
      const delays = new Float32Array(8);
      const isB = !cfg || cfg.method !== "A";
      const enhanced = !cfg || cfg.profile !== "exact";
      const lfeUnmuted = enhanced && cfg.channels?.LFE && !cfg.channels.LFE.muted;
      if (mode === "2.0") {
        set(0, 0, 1); set(1, 1, 1);
      } else if (mode === "upmix71" || mode === "upmix51") {
        const adj = isB ? 0.6237 : 0.8128;
        const r2 = (v) => (typeof roundHalfEven === "function" ? roundHalfEven(v * 100) : Math.round(v * 100)) / 100;
        const front = r2((isB ? 1.0 : 0.5) * adj);
        const side = r2((isB ? 0.7 : 0.3) * adj);
        const rear = r2((isB ? 0.5 : 0.3) * adj);
        const center = r2((isB ? 0.7 : 0.2) * adj);
        set(0, 0, front); set(1, 1, front);
        set(2, 0, center); set(2, 1, center);
        if (enhanced) { set(3, 0, 0.5); set(3, 1, 0.5); } // Enhanced LFE: LP120 mono
        if (isB) {
          set(4, 0, side); set(4, 1, -side); set(5, 0, -side); set(5, 1, side);
          set(6, 0, rear); set(6, 1, -rear); set(7, 0, -rear); set(7, 1, rear);
        } else {
          set(4, 0, side); set(5, 1, side);
          set(6, 0, rear); set(7, 1, rear);
        }
        if (mode === "upmix51") { m.fill(0, 6 * 8, 8 * 8); }
        delays[4] = delays[5] = upmix71ClampNum(Number(cfg.sideDelaySamples) || 0, 0, 512, 0);
        delays[6] = delays[7] = upmix71ClampNum(Number(cfg.rearDelaySamples) || 0, 0, 512, 0);
        if (mode === "upmix51") { delays[6] = delays[7] = 0; }
      } else if (mode === "true71") {
        set(0, 0, 1); set(1, 1, 1);
        set(2, 2, 1);
        if (lfeUnmuted) set(3, 3, 1); else set(2, 3, 1); // Enhanced SUB->LFE row, else C+SUB
        set(4, 4, 1); set(5, 5, 1); set(6, 6, 1); set(7, 7, 1);
      } else if (mode === "true51") {
        set(0, 0, 1); set(1, 1, 1);
        set(2, 2, 1);
        if (lfeUnmuted) set(3, 3, 1); else set(2, 3, 1); // Enhanced SUB->LFE row, else C+SUB
        set(6, 4, 1); set(7, 5, 1); // WAV BL/BR -> RL/RR speakers
      } else if (mode === "downmix71") {
        const d = 0.707;
        set(0, 0, 1); set(0, 2, d); set(0, 3, d); set(0, 4, d); set(0, 6, d);
        set(1, 1, 1); set(1, 2, d); set(1, 3, d); set(1, 5, d); set(1, 7, d);
      }
      for (let s = 0; s < 8; s++) {
        delays[s] = Math.max(0, delays[s] + (Number(cfg.calibDelays?.[s]) || 0));
      }
      const gains = new Float32Array(8);
      for (let s = 0; s < 8; s++) gains[s] = upmix71SpeakerGainLin(cfg, s, mode);
      return { mode, matrix: m, gains, delays };
    }

    // Legacy stereo-coeff view (16 floats [spk][L,R]) for older callers/tests.
    function computeUpmix71Matrix(cfg) {
      const r = computeUpmix71Routing(cfg);
      const m = new Float32Array(16);
      for (let s = 0; s < 8; s++) { m[s * 2] = r.matrix[s * 8]; m[s * 2 + 1] = r.matrix[s * 8 + 1]; }
      return m;
    }

    function upmix71SpeakerActiveForMode(s, mode, cfgIn) {
      if (s === 3) {
        // LFE speaker only in Enhanced (upstream: SUB=0 / C+SUB, no LFE row).
        const enhanced = !cfgIn || cfgIn.profile !== "exact";
        return enhanced && (mode === "upmix71" || mode === "upmix51" || mode === "true51" || mode === "true71");
      }
      if (mode === "2.0" || mode === "downmix71") return s < 2;
      if (mode === "upmix51") return s < 6;
      if (mode === "true51") return s === 0 || s === 1 || s === 2 || s === 6 || s === 7;
      return true;
    }
    function upmix71SpeakerGainLin(cfg, spkIdx, modeOrLayout) {
      const id = UPMIX71_SPEAKERS[spkIdx];
      const ch = cfg.channels[id];
      if (!ch || ch.muted) return 0;
      const mode = UPMIX71_MODES.includes(modeOrLayout) ? modeOrLayout
        : modeOrLayout === "2.0" ? "2.0"
        : modeOrLayout === "5.1" ? "true51"
        : modeOrLayout === "7.1" ? "upmix71"
        : upmix71ModeOf(cfg);
      {
        const ex = upmix71PrepEx("speaker_gain_lin");
        const modeCode = UPMIX71_MODE_CODES[mode];
        if (ex && modeCode !== undefined) {
          try {
            return ex.speaker_gain_lin(modeCode, spkIdx, Number(ch.gainDb) || 0, 1, cfg.profile !== "exact" ? 1 : 0);
          } catch (_) {}
        }
      }
      if (!upmix71SpeakerActiveForMode(spkIdx, mode, cfg)) return 0;
      return upmix71Db2Lin(Number(ch.gainDb) || 0);
    }

    // Upstream est_peak_gain_from_dir semantics: channel-gain-weighted IRs
    // summed per ear (no upmix coeffs), rFFT magnitude leveled at the band
    // ends (level_spectrum_ends, smooth 0), peak rounded 1dp (half-even).
    // freqMode: "all" 10-19000 Hz | "low" 10-120 | "mid" 800-1200 (upstream
    // AUTO_GAIN_METHODS). Display layouts "2.0"/"5.1"/"7.1" gate speakers
    // upstream-style (5.1 display keeps RL/RR, zeroes SL/SR).
    let upmix71PeakCache = null;
    // Main-thread upmix71 core for one-shot estimators (peak). One instance,
    // fetched+instantiated once at boot; the worklet keeps its own copy.
    let upmix71CoreEx = null;
    let upmix71CorePromise = null;
    function ensureUpmix71Core() {
      if (upmix71CoreEx) return Promise.resolve(upmix71CoreEx);
      if (!upmix71CorePromise) {
        upmix71CorePromise = (async () => {
          try {
            const bytes = await upmix71FetchWasmBytes("128");
            const { instance } = await WebAssembly.instantiate(bytes, {});
            const ex = instance.exports;
            if (!ex || typeof ex.peak_ir_reserve !== "function" || typeof ex.peak_db_from_ir !== "function") return null;
            upmix71CoreEx = ex;
            return ex;
          } catch (_) {
            return null;
          }
        })();
      }
      return upmix71CorePromise;
    }
    // Non-realtime prep exports on the main-thread core (collapsed render,
    // direct-attenuation, tail decorrelation, symmetrize, blend, calib).
    // Each call site keeps its JS implementation as fallback.
    function upmix71PrepEx(feature) {
      const ex = upmix71CoreEx;
      if (!ex || typeof ex.alloc_bytes !== "function" || typeof ex.free_bytes !== "function") return null;
      if (feature && typeof ex[feature] !== "function") return null;
      return ex;
    }
    function upmix71AllocF32(ex, arr) {
      const ptr = ex.alloc_bytes(arr.byteLength);
      new Float32Array(ex.memory.buffer, ptr, arr.length).set(arr);
      return ptr;
    }
    function upmix71AllocF64(ex, arr) {
      const ptr = ex.alloc_bytes(arr.byteLength);
      new Float64Array(ex.memory.buffer, ptr, arr.length).set(arr);
      return ptr;
    }
    function computeUpmix71PeakDbFromIr(layout, freqMode = "all") {
      const ir = upmix71IrCache;
      if (!ir || !ir.floats || !ir.taps) return null;
      if (!String(ir.key || "").startsWith("brir:")) return null; // estimator is BRIR-set based (upstream)
      const cfg = state.upmix71;
      const forcePath = typeof window !== "undefined" ? window.__forceUpmix71PeakPath : null;
      const gainsKey = UPMIX71_SPEAKERS.map((id) => `${id}:${cfg.channels[id].gainDb}:${cfg.channels[id].muted ? 1 : 0}`).join(",") + `|${layout}|${freqMode}`;
      const key = `${ir.key}|${gainsKey}${forcePath ? `|force:${forcePath}` : ""}`;
      if (upmix71PeakCache && upmix71PeakCache.key === key) return upmix71PeakCache.db;
      const range = freqMode === "low" ? [10, 120] : freqMode === "mid" ? [800, 1200] : [10, 19000];
      const taps = ir.taps, rate = ir.rate || 48000;
      const ex = forcePath === "js" ? null : upmix71CoreEx;
      if (ex) {
        try {
          const ptr = ex.peak_ir_reserve(16 * taps);
          const heap = new Float32Array(ex.memory.buffer);
          heap.set(ir.floats.subarray(0, 16 * taps), ptr >> 2);
          const weights = new Float32Array(16);
          for (let s = 0; s < 8; s++) {
            const w = upmix71SpeakerGainLin(cfg, s, layout);
            weights[s * 2] = w;
            weights[s * 2 + 1] = w;
          }
          heap.set(weights, ex.staging_ptr() >> 2);
          const db = ex.peak_db_from_ir(taps, rate, range[0], range[1]);
          if (isFinite(db)) {
            upmix71PeakCache = { key, db };
            return db;
          }
        } catch (_) {}
      }
      // WASM core is mandatory: warm it and let the caller use the
      // conservative worst-case estimate until the instance is live.
      try { ensureUpmix71Core(); } catch (_) {}
      return null;
    }


    function computeUpmix71PeakDb(layout, freqMode) {
      try {
        const db = computeUpmix71PeakDbFromIr(layout, freqMode);
        if (db !== null && isFinite(db)) return db;
      } catch (_) {}
      return computeUpmix71WorstCaseDb(layout);
    }

    // Upstream auto-gain (callbacks.e_apo_config_write): new overall gain =
    // manual gain_oa − estimated 2.0 peak (band per AUTO_GAIN_METHODS),
    // clamped −100…+20, written rounded 1dp. HpCF spectrum term of the
    // upstream estimator is omitted (post-correction magnitude is not part
    // of the local estimator; documented deviation, peak displays unaffected
    // in the common flat-post case).
    function computeUpmix71AutoPreampDb() {
      const cfg = state.upmix71;
      const mode = ["all", "low", "mid", "off"].includes(cfg.autoPreampMode)
        ? cfg.autoPreampMode : cfg.autoPreamp === false ? "off" : "all";
      if (mode === "off") return upmix71Round1Db(Number(cfg.preampDb) || 0);
      const est = computeUpmix71PeakDb("2.0", mode);
      return upmix71Round1Db((Number(cfg.preampDb) || 0) - est);
    }

    // Worst-case coherent per-slot summation (fallback when no IR set).
    function computeUpmix71WorstCaseDb(layout) {
      const cfg = state.upmix71;
      const routing = computeUpmix71Routing(cfg);
      let worst = 0;
      for (let slot = 0; slot < 8; slot++) {
        let sum = 0;
        for (let s = 0; s < 8; s++) {
          const g = upmix71SpeakerGainLin(cfg, s, layout);
          if (!g) continue;
          sum += Math.abs(routing.matrix[s * 8 + slot]) * g;
        }
        if (sum > worst) worst = sum;
      }
      return worst > 0 ? 20.0 * Math.log10(worst) : 0;
    }

    // 128-word parameter block (ABI 5) shared by the WASM core and mirror:
    // 0..63 routing matrix [spk][slot], 64..71 gains, 72..79 delays,
    // 80 preamp lin, 81 exact-profile flag, 82 taps, 83..90 fractional
    // delays, 91..95 LFE lowpass (RBJ LP 120 Hz) coefficients.
    function computeUpmix71Params(rate, taps = 256) {
      const cfg = state.upmix71;
      migrateUpmix71State();
      const routing = computeUpmix71Routing(cfg);
      const p = new Float32Array(128);
      p.set(routing.matrix, 0);
      for (let s = 0; s < 8; s++) {
        p[64 + s] = routing.gains[s];
        const dTot = Math.max(0, routing.delays[s]);
        const dInt = Math.floor(dTot);
        p[72 + s] = dInt;
        p[83 + s] = Math.max(0, Math.min(0.999, dTot - dInt));
      }
      p[80] = upmix71Db2Lin(computeUpmix71AutoPreampDb());
      p[81] = cfg.profile === "exact" ? 1 : 0;
      p[82] = taps;
      const lp = computeBiquadCoeffs("lp", 120, 0, 0.7071, rate);
      p[91] = lp.b0; p[92] = lp.b1; p[93] = lp.b2; p[94] = lp.a1; p[95] = lp.a2;
      return p;
    }

    // Neighbor-direction blend for interpolation (js/upmix71-synth.js capture): aligns the
    // neighbor pair's direct peak to the main pair's per ear (integer shift,
    // comb-free), blends w, then restores each ear's original energy. Used
    // only when the nearest *measured* SOFA direction is >=1.5 deg off the
    // requested grid direction (weight = |offset|/5deg, capped 0.5); exact
    // measured directions (the common case) are untouched.
    function blendNeighborPair(mainSegs, neighSegs, w, fs) {
      const len = mainSegs[0].length;
      const searchN = Math.max(32, Math.min(len, Math.round(0.010 * (fs || 48000))));
      return mainSegs.map((main, ear) => {
        const neigh = neighSegs[ear];
        {
          const ex = upmix71PrepEx("blend_neighbor_pair");
          if (ex) {
            let mPtr = 0, nPtr = 0, oPtr = 0;
            try {
              mPtr = upmix71AllocF32(ex, main); nPtr = upmix71AllocF32(ex, neigh);
              oPtr = ex.alloc_bytes(len * 4);
              if (ex.blend_neighbor_pair(mPtr, nPtr, len, searchN, w, oPtr)) {
                return Float32Array.from(new Float32Array(ex.memory.buffer, oPtr, len));
              }
            } catch (_) {}
            finally {
              try { if (mPtr) ex.free_bytes(mPtr, len * 4); } catch (_) {}
              try { if (nPtr) ex.free_bytes(nPtr, len * 4); } catch (_) {}
              try { if (oPtr) ex.free_bytes(oPtr, len * 4); } catch (_) {}
            }
          }
        }
        const pkM = measureDirectWindow(Float64Array.from(main, (v) => Math.abs(v)), searchN).peak;
        const pkN = measureDirectWindow(Float64Array.from(neigh, (v) => Math.abs(v)), searchN).peak;
        const shift = pkM - pkN;
        const out = new Float32Array(len);
        let eMain = 0, eOut = 0;
        for (let i = 0; i < len; i++) {
          const j = i - shift;
          const nv = (j >= 0 && j < len) ? neigh[j] : 0;
          const v = (1 - w) * main[i] + w * nv;
          out[i] = v;
          eMain += main[i] * main[i];
          eOut += v * v;
        }
        if (eOut > 0 && eMain > 0) {
          const s = Math.sqrt(eMain / eOut);
          for (let i = 0; i < len; i++) out[i] *= s;
        }
        return out;
      });
    }

    // --- Late-tail decorrelation (Enhanced profile only) ---
    // Measured early/late boundary per path: 5 ms block-RMS envelope after
    // the direct peak; boundary = first block 20 dB below the early peak
    // envelope (next 3 blocks also below -15 dB), clamped to
    // [peak+5 ms, peak+120 ms]. Late tail is diffused with two seeded
    // first-order allpass sections (|H|=1: magnitude/energy preserving,
    // phase decorrelating between ears/speakers — the direct/early cues and
    // the measured D/R ratio are untouched). Allpass runs from a pre-roll
    // window before the boundary and is crossfaded in over 5 ms; the
    // processed tail is energy-normalized to the original tail per path.
    function measureTailBoundary(seg, fs) {
      const len = seg.length;
      const searchN = Math.max(32, Math.min(len, Math.round(0.010 * fs)));
      let peak = 0, pk = -1;
      for (let i = 0; i < searchN; i++) { const a = Math.abs(seg[i]); if (a > pk) { pk = a; peak = i; } }
      const block = Math.max(8, Math.round(0.005 * fs));
      const nBlocks = Math.max(1, Math.floor((len - peak) / block));
      const env = new Float64Array(nBlocks);
      for (let b = 0; b < nBlocks; b++) {
        let e = 0; const s0 = peak + b * block;
        for (let i = s0; i < Math.min(len, s0 + block); i++) e += seg[i] * seg[i];
        env[b] = Math.sqrt(e / block);
      }
      let ref = 0;
      for (let b = 0; b < Math.min(3, nBlocks); b++) ref = Math.max(ref, env[b]);
      const loBound = peak + Math.round(0.005 * fs);
      const hiBound = Math.min(len, peak + Math.round(0.120 * fs));
      if (!(ref > 0)) return Math.min(hiBound, loBound);
      for (let b = 1; b + 3 < nBlocks; b++) {
        if (env[b] < ref * 0.1 && env[b + 1] < ref * 0.178 && env[b + 2] < ref * 0.178 && env[b + 3] < ref * 0.178) {
          return Math.max(loBound, Math.min(hiBound, peak + b * block));
        }
      }
      return hiBound;
    }
    function applyTailDecorrelationSegs(segs, fs) {
      const fade = Math.max(16, Math.round(0.005 * fs));
      segs.forEach((seg, p) => {
        const len = seg.length;
        const boundary = measureTailBoundary(seg, fs);
        if (boundary + fade + 64 >= len) return;
        // Deterministic per-path seeds (LCG).
        let seed = (0x9E3779B9 ^ Math.imul(p + 1, 2654435761) ^ len) >>> 0;
        const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
        const sections = [
          { g: 0.65, d: Math.max(8, Math.round((0.003 + 0.017 * rnd()) * fs)) },
          { g: 0.45, d: Math.max(8, Math.round((0.003 + 0.017 * rnd()) * fs)) }
        ];
        // Run diffusion from a pre-roll window starting maxD before the
        // boundary (zero state there): the processed tail then contains no
        // recirculated direct-peak energy (running from sample 0 pumped
        // direct energy into the tail and skewed per-ear ILD by several dB
        // in bench measurements — fixed per measurement, not assumed).
        const maxD = Math.max(...sections.map((s) => s.d));
        const start = Math.max(0, boundary - maxD);
        let cur = Float64Array.from(seg.subarray(start));
        const clen = cur.length;
        for (const { g, d } of sections) {
          const inp = cur;
          const out = new Float64Array(clen);
          for (let n = 0; n < clen; n++) {
            const xd = n - d >= 0 ? inp[n - d] : 0;
            const yd = n - d >= 0 ? out[n - d] : 0;
            out[n] = xd + g * yd - g * inp[n];
          }
          cur = out;
        }
        // Energy-normalize the processed tail to the original tail energy.
        let eOrig = 0, eProc = 0;
        for (let i = boundary; i < len; i++) { eOrig += seg[i] * seg[i]; eProc += cur[i - start] * cur[i - start]; }
        const scale = eProc > 0 && eOrig > 0 ? Math.sqrt(eOrig / eProc) : 1.0;
        for (let i = boundary; i < Math.min(len, boundary + fade); i++) {
          const u = (i - boundary) / fade;
          const w = 0.5 - 0.5 * Math.cos(Math.PI * u);
          seg[i] = seg[i] * (1 - w) + cur[i - start] * scale * w;
        }
        for (let i = boundary + fade; i < len; i++) seg[i] = cur[i - start] * scale;
      });
      return segs;
    }

    // --- Collapsed stereo rendering (Enhanced, stereo-input modes) ---
    // 8 speakers are linear combos of L/R: pre-sum per ear per basis input
    // into 2 virtual speakers (L-basis, R-basis) with identity routing.
    // Gains/delays bake into the sums (fractional delay = linear interp
    // shift). Mathematically identical to the expanded graph; param changes
    // rebuild the sums (debounced in upmix71ApplyParamsLive).
    function computeCollapsedRender(floats, taps, fs) {
      const cfg = state.upmix71;
      migrateUpmix71State();
      const routing = computeUpmix71Routing(cfg);
      const maxD = Math.max(0, ...Array.from(routing.delays));
      // LP tail pad: filtering the LFE IRs in-place would truncate the
      // 120 Hz ringing at `taps` (measured -64 dB rel residual); extend.
      const lfeTail = routing.gains[3] ? Math.round(0.050 * fs) : 0;
      const newTaps = taps + Math.ceil(maxD) + 1 + lfeTail;
      const lpC = computeBiquadCoeffs("lp", 120, 0, 0.7071, fs);
      let out = null;
      {
        const ex = upmix71PrepEx("collapsed_render");
        if (ex) {
          const allocs = [];
          try {
            const inPtr = upmix71AllocF32(ex, floats.subarray(0, 16 * taps)); allocs.push([inPtr, 16 * taps * 4]);
            const matPtr = upmix71AllocF64(ex, Float64Array.from(routing.matrix)); allocs.push([matPtr, 64 * 8]);
            const gPtr = upmix71AllocF64(ex, Float64Array.from(routing.gains)); allocs.push([gPtr, 8 * 8]);
            const dPtr = upmix71AllocF64(ex, Float64Array.from(routing.delays)); allocs.push([dPtr, 8 * 8]);
            const lpPtr = upmix71AllocF64(ex, Float64Array.from([lpC.b0, lpC.b1, lpC.b2, lpC.a1, lpC.a2])); allocs.push([lpPtr, 5 * 8]);
            const outPtr = ex.alloc_bytes(4 * newTaps * 4); allocs.push([outPtr, 4 * newTaps * 4]);
            const nt = ex.collapsed_render(inPtr, taps, matPtr, gPtr, dPtr, lpPtr, lfeTail, outPtr, newTaps);
            if (nt === newTaps) {
              out = new Float32Array(16 * newTaps);
              out.set(new Float32Array(ex.memory.buffer, outPtr, 4 * newTaps));
            }
          } catch (_) { out = null; }
          finally { for (const [p, n] of allocs) { try { ex.free_bytes(p, n); } catch (_) {} } }
        }
      }
      if (!out) {
      out = new Float32Array(16 * newTaps);
      for (let b = 0; b < 2; b++) {
        for (let ear = 0; ear < 2; ear++) {
          const acc = out.subarray((b * 2 + ear) * newTaps, (b * 2 + ear + 1) * newTaps);
          for (let s = 0; s < 8; s++) {
            const w = routing.matrix[s * 8 + b] * routing.gains[s];
            if (!w) continue;
            const dTot = Math.max(0, routing.delays[s]);
            const dInt = Math.floor(dTot);
            const frac = dTot - dInt;
            const src = floats.subarray((s * 2 + ear) * taps, (s * 2 + ear + 1) * taps);
            // Enhanced LFE: bake the 120 Hz LP into this contribution
            // (expanded path lowpasses the summed row signal; LTI commute).
            let filt = null;
            const srcLen = s === 3 ? taps + lfeTail : taps;
            if (s === 3) {
              filt = new Float64Array(srcLen);
              let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
              for (let i = 0; i < srcLen; i++) {
                const xv = i < taps ? src[i] : 0;
                const y = lpC.b0 * xv + lpC.b1 * x1 + lpC.b2 * x2 - lpC.a1 * y1 - lpC.a2 * y2;
                x2 = x1; x1 = xv; y2 = y1; y1 = y;
                filt[i] = y;
              }
            }
            for (let i = 0; i < srcLen; i++) {
              const v = (filt ? filt[i] : src[i]) * w;
              acc[i + dInt] += v * (1 - frac);
              if (frac > 0) acc[i + dInt + 1] += v * frac;
            }
          }
        }
      }
      }
      const p = computeUpmix71Params(fs, newTaps);
      p.fill(0, 0, 64);
      p[0] = 1; p[8 + 1] = 1;
      for (let s = 0; s < 8; s++) { p[64 + s] = s < 2 ? 1 : 0; p[72 + s] = 0; p[83 + s] = 0; }
      return { floats: out, taps: newTaps, params: p, collapsed: true };
    }
    function getStageRenderData(irSet) {
      const cfg = state.upmix71;
      migrateUpmix71State();
      const collapsed = cfg.collapsePaths !== false && cfg.profile !== "exact" && !upmix71IsMultichannelMode(cfg);
      if (!collapsed) {
        return { floats: irSet.floats, taps: irSet.taps, params: computeUpmix71Params(irSet.rate, irSet.taps), collapsed: false };
      }
      return computeCollapsedRender(irSet.floats, irSet.taps, irSet.rate);
    }
    function upmix71StageKey(backend, irSet, render) {
      let key = `${backend}|${irSet.key}|coll${render.collapsed ? 1 : 0}|eff${state.upmix71.efficientCore ? 1 : 0}`;
      if (render.collapsed) {
        // Collapsed sums bake routing into the IRs, so any routing/preamp
        // change must rebuild the render (and therefore the stage).
        try {
          const r = computeUpmix71Routing(state.upmix71);
          const sig = [
            r.mode,
            ...Array.from(r.matrix).map((v) => v.toFixed(4)),
            ...Array.from(r.gains).map((v) => v.toFixed(6)),
            ...Array.from(r.delays).map((v) => v.toFixed(4)),
            computeUpmix71AutoPreampDb().toFixed(3),
            state.upmix71.profile === "exact" ? 1 : 0
          ].join(",");
          let h = 2166136261;
          for (let i = 0; i < sig.length; i++) { h ^= sig.charCodeAt(i); h = Math.imul(h, 16777619); }
          key += `|rs${(h >>> 0).toString(36)}`;
        } catch (_) {}
      }
      return key;
    }

    // --- Onset auto-calibration (fractional per-speaker delay trims) ---
    // Reference = median direct-peak tap across speakers (ipsi ear; center
    // averaged). Trim = reference - peak (parabolic-refined), normalized so
    // the minimum trim is 0 (global delay is irrelevant). Applied via
    // cfg.calibDelays in computeUpmix71Routing.
    function computeUpmix71CalibTrims(irSet) {
      const { floats, taps, rate } = irSet;
      const searchN = Math.max(32, Math.min(taps, Math.round(0.010 * rate)));
      {
        const ex = upmix71PrepEx("calib_trims");
        if (ex) {
          let inPtr = 0, pPtr = 0, tPtr = 0;
          try {
            inPtr = upmix71AllocF32(ex, floats.subarray(0, 16 * taps));
            pPtr = ex.alloc_bytes(64); tPtr = ex.alloc_bytes(64);
            const median = ex.calib_trims(inPtr, taps, searchN, pPtr, tPtr);
            if (isFinite(median)) {
              return {
                peaks: Float64Array.from(new Float64Array(ex.memory.buffer, pPtr, 8)),
                trims: Float64Array.from(new Float64Array(ex.memory.buffer, tPtr, 8)),
                median,
              };
            }
          } catch (_) {}
          finally {
            try { if (inPtr) ex.free_bytes(inPtr, 16 * taps * 4); } catch (_) {}
            try { if (pPtr) ex.free_bytes(pPtr, 64); } catch (_) {}
            try { if (tPtr) ex.free_bytes(tPtr, 64); } catch (_) {}
          }
        }
      }
      const peakFracOf = (seg) => {
        const win = measureDirectWindow(Float64Array.from(seg, (v) => Math.abs(v)), searchN);
        const p = win.peak;
        const a0 = p > 0 ? Math.abs(seg[p - 1]) : 0;
        const a1 = Math.abs(seg[p]);
        const a2 = p + 1 < seg.length ? Math.abs(seg[p + 1]) : 0;
        const den = a0 - 2 * a1 + a2;
        let off = den < 0 ? 0.5 * (a0 - a2) / den : 0;
        if (!isFinite(off)) off = 0;
        return p + Math.max(-1, Math.min(1, off));
      };
      const peaks = new Float64Array(8);
      for (let s = 0; s < 8; s++) {
        const segL = floats.subarray((s * 2) * taps, (s * 2 + 1) * taps);
        const segR = floats.subarray((s * 2 + 1) * taps, (s * 2 + 2) * taps);
        if (s === 2) peaks[s] = 0.5 * (peakFracOf(segL) + peakFracOf(segR));
        else if (s === 1 || s === 5 || s === 7) peaks[s] = peakFracOf(segR);
        else peaks[s] = peakFracOf(segL);
      }
      const act = [0, 1, 2, 4, 5, 6, 7].map((s) => peaks[s]).sort((a, b) => a - b);
      const median = act[act.length >> 1];
      const trims = new Float64Array(8);
      let mn = Infinity;
      for (const s of [0, 1, 2, 4, 5, 6, 7]) { trims[s] = median - peaks[s]; mn = Math.min(mn, trims[s]); }
      if (mn < 0) for (let s = 0; s < 8; s++) trims[s] -= mn;
      trims[3] = 0;
      return { peaks, trims, median };
    }
    async function calibrateUpmix71Delays() {
      try {
        ensureAudioContextInitialized();
        const irSet = await ensureUpmix71IrSet(audioEngine.ctx.sampleRate);
        if (!irSet) throw new Error("surround data not prepared yet");
        const { trims, peaks, median } = computeUpmix71CalibTrims(irSet);
        state.upmix71.calibDelays = Array.from(trims);
        upmix71ApplyParamsLive();
        if (typeof recalculateAll === "function") recalculateAll();
        showToast(`Speaker timing aligned. Median first arrival: ${median.toFixed(1)} samples; added delays: ${Array.from(trims).map((v) => v.toFixed(1)).join(", ")} samples.`, "success");
        return Array.from(trims);
      } catch (err) {
        showToast(`Calibration failed: ${err.message || err}`, "error");
        return null;
      }
    }

    // --- Layout presets (within the fixed 8-speaker graph) ---
    // tslike (measured on AS-001 x B&K 4128C set, coordinate descent vs the
    // TS phantom: center D/R 0.734 vs ref 0.778, IACC0 0.774 vs 0.762):
    // Method A lowers relative center dominance vs B; fronts-direct -3 dB
    // lowers front D/R; sides/rears -9 dB reduce pan smear while retaining
    // a measurable surround share. Checked first by the matcher below.
    const UPMIX71_LAYOUT_PRESETS = {
      tslike: {
        mode: "upmix71", az: { FL: -30, FR: 30, C: 0, SL: -90, SR: 90, RL: -135, RR: 135 }, muted: { LFE: true },
        ext: {
          method: "A", profile: "enhanced", frontDirectDb: -3, centerDirectDb: 0, decorrelateTail: true,
          sideDelaySamples: 0, rearDelaySamples: 10,
          gainDb: { FL: 0, FR: 0, C: 0, LFE: 0, SL: -9, SR: -9, RL: -9, RR: -9 }
        }
      },
      reference: { mode: "upmix71", az: { FL: -30, FR: 30, C: 0, SL: -90, SR: 90, RL: -135, RR: 135 }, muted: { LFE: true } },
      itu51: { mode: "upmix51", az: { FL: -30, FR: 30, C: 0, SL: -120, SR: 120, RL: -135, RR: 135 }, muted: { LFE: true, RL: true, RR: true } },
      wide: { mode: "upmix71", az: { FL: -45, FR: 45, C: 0, SL: -90, SR: 90, RL: -135, RR: 135 }, muted: { LFE: true } },
      narrow: { mode: "upmix71", az: { FL: -20, FR: 20, C: 0, SL: -90, SR: 90, RL: -135, RR: 135 }, muted: { LFE: true } }
    };
    const UPMIX71_PRESET_NATIVE_EXT = {
      method: "B", profile: "enhanced", frontDirectDb: 0, centerDirectDb: 0, decorrelateTail: true,
      sideDelaySamples: 0, rearDelaySamples: 10,
      gainDb: { FL: 0, FR: 0, C: 0, LFE: 0, SL: 0, SR: 0, RL: 0, RR: 0 }
    };
    function upmix71CurrentLayoutPresetName(cfgIn) {
      const cfg = cfgIn || state.upmix71;
      const mode = upmix71ModeOf(cfg);
      for (const [name, pr] of Object.entries(UPMIX71_LAYOUT_PRESETS)) {
        if (pr.mode !== mode) continue;
        let ok = true;
        for (const id of UPMIX71_SPEAKERS) {
          const ch = cfg.channels[id];
          if (!ch) { ok = false; break; }
          if (pr.az[id] !== undefined && Number(ch.azimuthDeg) !== pr.az[id]) { ok = false; break; }
          if ((Number(ch.elevationDeg) || 0) !== 0) { ok = false; break; }
          if (!!ch.muted !== !!(pr.muted && pr.muted[id])) { ok = false; break; }
        }
        if (ok && name === "tslike" && pr.ext) {
          const e = pr.ext;
          if (cfg.method !== e.method || cfg.profile !== e.profile) ok = false;
          else if ((Number(cfg.frontDirectDb) || 0) !== e.frontDirectDb) ok = false;
          else if ((Number(cfg.centerDirectDb) || 0) !== e.centerDirectDb) ok = false;
          else if (!!cfg.decorrelateTail !== e.decorrelateTail) ok = false;
          else if (Number(cfg.sideDelaySamples) !== e.sideDelaySamples) ok = false;
          else if (Number(cfg.rearDelaySamples) !== e.rearDelaySamples) ok = false;
          else {
            for (const id of UPMIX71_SPEAKERS) {
              if (Number(cfg.channels[id].gainDb) !== (e.gainDb[id] || 0)) { ok = false; break; }
            }
          }
        }
        if (ok) return name;
      }
      return "";
    }
    function applyUpmix71LayoutPreset(name) {
      const pr = UPMIX71_LAYOUT_PRESETS[name];
      if (!pr) return false;
      migrateUpmix71State();
      const cfg = state.upmix71;
      const prepBefore = `${cfg.profile}|${cfg.frontDirectDb}|${cfg.centerDirectDb}|${cfg.decorrelateTail}`;
      const dirsBefore = UPMIX71_SPEAKERS.map((id) => `${cfg.channels[id].azimuthDeg},${cfg.channels[id].elevationDeg}`).join(";");
      cfg.mode = pr.mode;
      cfg.layout = upmix71LayoutOfMode(pr.mode);
      // Extended fields: preset values, else native defaults (so picking
      // Reference after TS-like fully restores the native setup).
      const ext = { ...UPMIX71_PRESET_NATIVE_EXT, ...(pr.ext || {}), gainDb: { ...UPMIX71_PRESET_NATIVE_EXT.gainDb, ...((pr.ext && pr.ext.gainDb) || {}) } };
      cfg.method = ext.method;
      cfg.profile = ext.profile;
      cfg.centerSymmetrize = ext.profile === "enhanced";
      cfg.frontDirectDb = ext.frontDirectDb;
      cfg.centerDirectDb = ext.centerDirectDb;
      cfg.decorrelateTail = ext.decorrelateTail;
      cfg.sideDelaySamples = ext.sideDelaySamples;
      cfg.rearDelaySamples = ext.rearDelaySamples;
      for (const id of UPMIX71_SPEAKERS) {
        const ch = cfg.channels[id];
        if (pr.az[id] !== undefined) ch.azimuthDeg = pr.az[id];
        ch.elevationDeg = 0;
        ch.muted = !!(pr.muted && pr.muted[id]);
        ch.gainDb = ext.gainDb[id] || 0;
      }
      const prepAfter = `${cfg.profile}|${cfg.frontDirectDb}|${cfg.centerDirectDb}|${cfg.decorrelateTail}`;
      const prepChanged = prepBefore !== prepAfter;
      if (prepChanged) {
        upmix71IrCache = null;
        upmix71PathSpectra = null;
        upmix71AggCache = null;
      }
      syncUpmix71PanelFromState();
      upmix71ApplyParamsLive();
      upmix71BuildDiagram();
      if (prepChanged) upmix71ScheduleHrirRefresh();
      const dirsAfter = UPMIX71_SPEAKERS.map((id) => `${cfg.channels[id].azimuthDeg},${cfg.channels[id].elevationDeg}`).join(";");
      const dirsChanged = dirsBefore !== dirsAfter;
      if (cfg.source === "brir") {
        upmix71RefreshStatus();
        if (dirsChanged) showToast(`Layout preset applied — regenerate the surround BRIR set for the new directions.`, "warn");
      } else if (!prepChanged) {
        upmix71ScheduleHrirRefresh();
      }
      if (typeof recalculateAll === "function") recalculateAll();
      return true;
    }

    function sanitizePresetForUpmix71(preset) {
      if (!preset || !Array.isArray(preset.pipeline)) return preset;
      const clone = JSON.parse(JSON.stringify(preset));
      for (const s of clone.pipeline) {
        if (s.name === "IR Reverb") s.enabled = false;
      }
      return clone;
    }

    // Stages whose effect does NOT commute with upmix+BRIR (upstream chain
    // applies correction AFTER the binaural sum, HpCF position): L/R-only
    // PEQ, Stereo Balance, Stereo Blend, Crossfeed. BOTH PEQ/Tilt/Volume are
    // LTI/gain and commute, so they stay pre-stage.
    function isUpmix71PostStage(stage) {
      if (!stage || !stage.enabled) return false;
      if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
        return stage.channel === "L" || stage.channel === "R";
      }
      return stage.name === "Stereo Balance" || stage.name === "Stereo Blend" || stage.name === "Crossfeed Filter";
    }
    // Split a preset for surround mode: prePreset (sanitized, post stages
    // disabled) runs before the upmix stage; postStages run after the sum.
    function splitSurroundPreset(preset) {
      const prePreset = sanitizePresetForUpmix71(preset);
      const postStages = [];
      if (prePreset && Array.isArray(prePreset.pipeline)) {
        for (const s of prePreset.pipeline) {
          if (isUpmix71PostStage(s)) {
            postStages.push(JSON.parse(JSON.stringify(s)));
            s.enabled = false;
          }
        }
      }
      return { prePreset, postStages };
    }
    // Center-pair symmetrization (enhanced profile): a true az-0 source has
    // mirror-image ear IRs; (L+R)/2 into both ears removes nearest-direction
    // and sector asymmetry from the center speaker only. Idempotent.
    function symmetrizeCenterPairInFloats(floats, taps) {
      const lBase = 4 * taps, rBase = 5 * taps; // C speaker paths (spk idx 2)
      for (let i = 0; i < taps; i++) {
        const avg = 0.5 * (floats[lBase + i] + floats[rBase + i]);
        floats[lBase + i] = avg;
        floats[rBase + i] = avg;
      }
      return floats;
    }

    // Measured direct-arrival window for one path: peak tap within the first
    // 10 ms; extent starts as the contiguous run above 10% of peak magnitude,
    // then widened x6 (min half-width 16, cap 1.5 ms = 15% of the search
    // span). The widening factor/cap are calibrated by experiment, not
    // assumed: capturing FL/C pairs at ASH direct gains 0 vs -6 dB and
    // isolating the difference (direct component) shows its energy
    // plateauing by +-64 samples @48k (1.3 ms) around the peak — the sharp
    // 10% run alone held only 15-60% of it.
    function measureDirectWindow(absArr, searchN) {
      const len = absArr.length;
      const n = Math.max(1, Math.min(searchN, len));
      let peak = 0, pk = -1;
      for (let i = 0; i < n; i++) { const a = absArr[i]; if (a > pk) { pk = a; peak = i; } }
      if (!(pk > 0)) return { peak, lo: 0, hi: Math.min(len - 1, 16) };
      const thr = pk * 0.1;
      let lo = peak;
      while (lo > 0 && absArr[lo - 1] > thr) lo--;
      let hi = peak;
      while (hi < len - 1 && absArr[hi + 1] > thr) hi++;
      const capHalf = Math.max(16, Math.round(n * 0.15));
      const halfL = Math.min(capHalf, Math.max(16, Math.ceil((peak - lo) * 6)));
      const halfR = Math.min(capHalf, Math.max(16, Math.ceil((hi - peak) * 6)));
      lo = Math.max(0, peak - halfL);
      hi = Math.min(len - 1, peak + halfR);
      return { peak, lo, hi };
    }
    function applyDirectWindowGain(seg, win, gainLin) {
      const span = Math.max(1, win.hi - win.lo);
      const cut = 1.0 - gainLin;
      for (let i = win.lo; i <= win.hi; i++) {
        const u = (i - win.lo) / span;
        const hann = 0.5 - 0.5 * Math.cos(2 * Math.PI * u);
        seg[i] *= (1.0 - hann * cut);
      }
    }
    // Attenuate the measured direct arrival on FL/FR/C paths (segs[0..5]) by
    // db (<=0). Center uses ONE common window from combined |L|+|R| so its
    // interaural cues are preserved. Mutates seg views in place.
    function applyFrontDirectAttenuationSegs(segs, fs, db) {
      if (!(db < -0.01)) return segs;
      const gainLin = upmix71Db2Lin(db);
      const len = segs[0].length;
      const searchN = Math.max(32, Math.min(len, Math.round(0.010 * (fs || 48000))));
      for (let s = 0; s < 3; s++) {
        if (s < 2) {
          for (let ear = 0; ear < 2; ear++) {
            const seg = segs[s * 2 + ear];
            const win = measureDirectWindow(Float64Array.from(seg, (v) => Math.abs(v)), searchN);
            applyDirectWindowGain(seg, win, gainLin);
          }
        } else {
          const L = segs[4], R = segs[5];
          const comb = new Float64Array(len);
          for (let i = 0; i < len; i++) comb[i] = Math.abs(L[i]) + Math.abs(R[i]);
          const win = measureDirectWindow(comb, searchN);
          applyDirectWindowGain(L, win, gainLin);
          applyDirectWindowGain(R, win, gainLin);
        }
      }
      return segs;
    }

    // Center-only pull-back: same measured-window method as the fronts
    // slider, but applied only to the real center speaker (segs[4..5]) with
    // one common window, after symmetrization. This lowers the center's
    // direct/reverberant ratio (farther) without touching FL/FR or level cues.
    function applyCenterDirectAttenuationSegs(segs, fs, db) {
      if (!(db < -0.01)) return segs;
      const gainLin = upmix71Db2Lin(db);
      const len = segs[4].length;
      const searchN = Math.max(32, Math.min(len, Math.round(0.010 * (fs || 48000))));
      const L = segs[4], R = segs[5];
      const comb = new Float64Array(len);
      for (let i = 0; i < len; i++) comb[i] = Math.abs(L[i]) + Math.abs(R[i]);
      const win = measureDirectWindow(comb, searchN);
      applyDirectWindowGain(L, win, gainLin);
      applyDirectWindowGain(R, win, gainLin);
      return segs;
    }

    function isUpmix71ActiveForRebuild() {
      if (!state.upmix71?.enabled) return false;
      if (typeof mushraState !== "undefined" && mushraState.active) return false;
      return true;
    }

    function upmix71StageBackend() {
      if (!upmix71Stage) return null;
      return upmix71Stage.backend === "wasm" ? "WASM" : "WebAudio mirror";
    }

    // ------------------------------------------------------------------
    // HRIR acquisition: ASH grid (same dataset the synthesiser consumes)
    // ------------------------------------------------------------------
    function upmix71GridCacheKey(sofa) {
      const dirFixUi = document.getElementById("ashDirCorrectionSelect")?.value || "none";
      return `${sofa.loadedListenerKey || sofa.name || ""}|${sofa.fs}|${dirFixUi}`;
    }

    function getUpmix71GridIfReady() {
      if (upmix71TestHrirs) return null;
      const sofa = ashState.loadedListenerSofa;
      if (!sofa) return null;
      const key = upmix71GridCacheKey(sofa);
      return upmix71GridCache && upmix71GridCache.key === key ? upmix71GridCache.grid : null;
    }

    function upmix71StudioSynthRunning() {
      return !!document.getElementById("ashSynthesizeBtn")?.disabled;
    }

    // Sole HRIR-grid builder, background-driven (panel interval) but gated
    // on surround intent (enabled or upmix71GridWanted, set by the toggle)
    // so the prepared grid does not sit resident for users who never enable
    // surround. The toggle awaits this builder on intent; it still never
    // builds while the ASH studio is synthesizing (shared-pool safety).
    function buildUpmix71GridBackground() {
      if (upmix71GridBuildPromise) return upmix71GridBuildPromise;
      const flight = (async () => {
        let session = null;
        try {
          if (upmix71PrepBlocked) return null;
          const sofa = ashState.loadedListenerSofa;
          if (!sofa || upmix71StudioSynthRunning()) return null;
          const key = upmix71GridCacheKey(sofa);
          if (upmix71GridCache && upmix71GridCache.key === key) return upmix71GridCache.grid;
          // Failure backoff: a persistently failing build (e.g. stale
          // cached worker script) must not retry every interval tick
          // forever — that pins the pool resident and burns CPU/memory.
          if (key !== upmix71GridFailKey) {
            upmix71GridFailKey = key;
            upmix71GridFailCount = 0;
            upmix71GridNextRetryAt = 0;
          }
          if (Date.now() < upmix71GridNextRetryAt) return null;
          try { session = typeof createAshWorkerSession === "function" ? createAshWorkerSession(3) : null; } catch (_) { session = null; }
          const built = await buildAshHrirGridDataset(sofa, {
            dirFixUi: document.getElementById("ashDirCorrectionSelect")?.value || "none",
            lfSuppression: false,
            suppCutoffHz: 120,
            suppZeroPhase: false,
            preprocessed: Boolean(sofa.ashPreprocessed),
            workerSession: session && !session.failed ? session : null,
            onProgress: async (frac, label) => {
              upmix71SetStatus(`Preparing HRTF grid in background ${Math.round((frac || 0) * 100)}% — ${label || ""}`);
            }
          });
          const usedSession = built.workerSession || session;
          try { usedSession?.release?.(); } catch (_) {}
          if (ashState.loadedListenerSofa === sofa) upmix71GridCache = { key, grid: built.grid };
          try { if (typeof releaseSofaIr === "function") releaseSofaIr(sofa); } catch (_) {}
          upmix71GridFailCount = 0;
          upmix71GridNextRetryAt = 0;
          return built.grid;
        } catch (err) {
          console.warn("upmix71 background HRTF grid build failed:", err);
          try { session?.release?.(); } catch (_) {}
          upmix71GridFailCount++;
          upmix71GridNextRetryAt = Date.now() + Math.min(60000, 2000 * Math.pow(2, upmix71GridFailCount));
          return null;
        }
      })();
      upmix71GridBuildPromise = flight;
      flight.then(() => { if (upmix71GridBuildPromise === flight) upmix71GridBuildPromise = null; });
      return flight;
    }

    function upmix71HrirKeyFor(rate) {
      const cfg = state.upmix71;
      const dirs = UPMIX71_SPEAKERS.map((id) => `${cfg.channels[id].azimuthDeg},${cfg.channels[id].elevationDeg}`).join(";");
      const src = upmix71TestHrirs ? "test" : `${upmix71GridCache?.key || ""}`;
      return `${src}|${dirs}|${rate}`;
    }

    // Anechoic HRIR pairs @44100 (contiguous 16*256), cached by dirs+grid.
    async function ensureUpmix71Pairs44100() {
      const key = upmix71HrirKeyFor(44100);
      if (upmix71FloatCache && upmix71FloatCache.key === key) return upmix71FloatCache.floats;
      let pairs44100 = null;
      if (upmix71TestHrirs) {
        pairs44100 = upmix71TestHrirs;
      } else {
        const grid = upmix71PrepBlocked ? null : getUpmix71GridIfReady();
        if (!grid) return null; // not prepared — toggle path never builds
        pairs44100 = new Float32Array(16 * 256);
        const cfg = state.upmix71;
        UPMIX71_SPEAKERS.forEach((id, s) => {
          const ch = cfg.channels[id];
          const el = upmix71ClampNum(Number(ch.elevationDeg) || 0, -60, 60, 0);
          const eIdx = Math.round((el + 60) / 5);
          const azN = upmix71SignedToAshAzimuth(ch.azimuthDeg);
          const aIdx = Math.round(azN / 5) % 72;
          const cell = grid[eIdx][aIdx];
          pairs44100.set(cell.L, (s * 2) * 256);
          pairs44100.set(cell.R, (s * 2 + 1) * 256);
        });
      }
      upmix71FloatCache = { key, floats: pairs44100 };
      return pairs44100;
    }

    // Playback prep: FULL IR (upstream E-APO convolves the whole file; the
    // analyzer time-window is graph-only) resampled to ctx rate with the
    // upstream Kaiser polyphase resampler (js/ash-toolset.js resampleSignalExactLenAsh,
    // scipy resample_poly ('kaiser',5.0) + exact-length fix). Capture forces
    // exportFs = ctx rate, so the common path is a plain copy.
    // Input: contiguous 16*tapsIn @ srcFs. Output: { floats: 16*taps, taps, key }.
    async function prepUpmix71IrSet(floatsIn, tapsIn, srcFs, rate, keyBase) {
      const cfg = state.upmix71;
      const profileKey = cfg.profile === "exact" ? "exact" : "enh";
      let floats, taps;
      if (Math.abs(srcFs - rate) < 1) {
        taps = tapsIn;
        floats = Float32Array.from(floatsIn.subarray(0, 16 * taps));
      } else {
        // WASM exact-length resample (ash-core resample_poly, same
        // round-half-even target length) with JS polyphase fallback.
        const rsPath = (i) => {
          const seg = floatsIn.subarray(i * tapsIn, (i + 1) * tapsIn);
          if (typeof resampleExactMainWasm === "function") {
            const w = resampleExactMainWasm(seg, srcFs, rate);
            if (w) return w;
          }
          throw new Error("ash-core unavailable (upmix IR resample)");
        };
        const rs0 = rsPath(0);
        taps = rs0.length;
        floats = new Float32Array(16 * taps);
        floats.set(rs0, 0);
        for (let i = 1; i < 16; i++) {
          floats.set(rsPath(i).subarray(0, taps), i * taps);
        }
      }
      const wantSym = cfg.centerSymmetrize && cfg.profile !== "exact";
      const fdDb = Number(cfg.frontDirectDb) || 0;
      const cdDb = cfg.profile === "exact" ? 0 : (Number(cfg.centerDirectDb) || 0);
      const decorrelate = cfg.profile !== "exact" && cfg.decorrelateTail !== false;
      if (fdDb < -0.01 || cdDb < -0.01 || decorrelate) {
        // WASM prep (native/upmix71): stage the set once, run the in-place
        // prep exports, copy back. JS path below is the fallback.
        let prepped = false;
        const pex = upmix71PrepEx("prep_tail_decorrelate");
        if (pex && typeof pex.prep_direct_attenuation === "function" && typeof pex.prep_symmetrize === "function") {
          let ptr = 0;
          try {
            ptr = pex.alloc_bytes(floats.byteLength);
            new Float32Array(pex.memory.buffer, ptr, floats.length).set(floats);
            if (wantSym) pex.prep_symmetrize(ptr, taps);
            const searchN = Math.max(32, Math.min(taps, Math.round(0.010 * rate)));
            if (fdDb < -0.01) pex.prep_direct_attenuation(ptr, taps, searchN, upmix71Db2Lin(fdDb), 0);
            if (cdDb < -0.01) pex.prep_direct_attenuation(ptr, taps, searchN, upmix71Db2Lin(cdDb), 1);
            if (decorrelate) pex.prep_tail_decorrelate(ptr, taps, rate);
            floats.set(new Float32Array(pex.memory.buffer, ptr, floats.length));
            prepped = true;
          } catch (_) { prepped = false; }
          if (ptr) { try { pex.free_bytes(ptr, floats.byteLength); } catch (_) {} }
        }
        if (!prepped) {
          if (wantSym) symmetrizeCenterPairInFloats(floats, taps);
          const segs = Array.from({ length: 16 }, (_, i) => floats.subarray(i * taps, (i + 1) * taps));
          if (fdDb < -0.01) applyFrontDirectAttenuationSegs(segs, rate, fdDb);
          if (cdDb < -0.01) applyCenterDirectAttenuationSegs(segs, rate, cdDb);
          // Magnitude-flat allpass diffusion: graph spectra (magnitude-based)
          // are unaffected to first order, so no graph-side application.
          if (decorrelate) applyTailDecorrelationSegs(segs, rate);
        }
      } else if (wantSym) {
        symmetrizeCenterPairInFloats(floats, taps);
      }
      return { floats, taps, rate, key: `${keyBase}|${rate}|${profileKey}|fd${fdDb}|cd${cdDb}|dec${decorrelate ? 1 : 0}` };
    }

    // Unified IR set for the stage: BRIR set (js/upmix71-synth.js) when source=brir and a
    // set is loaded, else anechoic HRIR pairs. Contiguous 16*taps @ ctx rate.
    async function ensureUpmix71IrSet(rate) {
      const cfg = state.upmix71;
      let keyBase = null, floatsIn = null, tapsIn = 0, srcFs = 44100;
      if (cfg.source === "brir" && typeof getUpmix71BrirSet === "function") {
        const set = getUpmix71BrirSet();
        if (set) {
          keyBase = `brir:${cfg.brirSetMeta?.key || ""}`;
          floatsIn = set.floats; tapsIn = set.taps; srcFs = set.fs;
        }
      }
      if (!floatsIn) {
        if (cfg.source === "brir") return null; // never silently fall back to HRIR
        keyBase = `hrir:${upmix71HrirKeyFor(44100)}`;
        floatsIn = await ensureUpmix71Pairs44100();
        if (!floatsIn) return null; // HRIR grid not prepared yet (background build)
        tapsIn = 256; srcFs = 44100;
      }
      const key = `${keyBase}|${rate}|${cfg.profile === "exact" ? "exact" : "enh"}|fd${Number(cfg.frontDirectDb) || 0}|cd${cfg.profile === "exact" ? 0 : (Number(cfg.centerDirectDb) || 0)}|dec${cfg.profile !== "exact" && cfg.decorrelateTail !== false ? 1 : 0}`;
      if (upmix71IrCache && upmix71IrCache.key === key) return upmix71IrCache;
      const irSet = await prepUpmix71IrSet(floatsIn, tapsIn, srcFs, rate, keyBase);
      upmix71IrCache = irSet;
      return irSet;
    }

    function upmix71BuffersFromFloats(ctx, floats, taps) {
      const bufs = [];
      for (let i = 0; i < 16; i++) {
        const b = ctx.createBuffer(1, taps, ctx.sampleRate);
        b.getChannelData(0).set(floats.subarray(i * taps, (i + 1) * taps));
        bufs.push(b);
      }
      return bufs;
    }

    // A restored/replaced BRIR set arrives asynchronously (boot restore,
    // js/undo-redo.js history restore, generation), independently of the usual
    // recalculateAll triggers: invalidate the cached spectra/IR and
    // redraw so the surround-DF graph curve appears reliably (it used to
    // stay missing after a page refresh until the next unrelated edit).
    function refreshUpmix71SurroundGraph() {
      upmix71PathSpectra = null;
      upmix71AggCache = null;
      upmix71IrCache = null;
      if (typeof recalculateAll === "function") recalculateAll();
    }

    // ------------------------------------------------------------------
    // Diffuse-field aggregate of the surround BRIR set (graph + SUM info).
    // Per-path log-grid spectra (windowed like the 4ch analysis), combined
    // per ear with the active upmix matrix/gains under the SUM ear-summation
    // mode (power / coherent / ipsi), 1 kHz-normalized like the 4ch path.
    // ------------------------------------------------------------------
    // Batch of 4 windowed paths -> log-grid spectra via the ash-core main
    // instance (rustfft + SIMD, same mapping as the JS radix-2 path).
    // Inputs are already auditory-windowed by the caller, so the core's
    // "full" window mode is used (exact copy). Returns null to fall back.
    let _upmix71SpectraScratch = null;
    function upmix71WasmSpectra4(chs, fs, nFft, freqGridArr) {
      const ex = (typeof ashMainCoreState !== "undefined") ? ashMainCoreState.ex : null;
      if (!ex || typeof ex.analyze_spectra_windowed !== "function") return null;
      const len = chs[0].length, gn = freqGridArr.length;
      try {
        let s = _upmix71SpectraScratch;
        if (!s || s.ex !== ex) s = _upmix71SpectraScratch = { ex, inPtr: 0, inCap: 0, gridPtr: 0, gridCap: 0, outPtr: 0, outCap: 0 };
        const needIn = 4 * len * 4, needGrid = gn * 8, needOut = 12 * gn * 4;
        if (s.inCap < needIn) { if (s.inPtr) ex.free_bytes(s.inPtr, s.inCap); s.inPtr = ex.alloc_bytes(needIn); s.inCap = needIn; }
        if (s.gridCap < needGrid) { if (s.gridPtr) ex.free_bytes(s.gridPtr, s.gridCap); s.gridPtr = ex.alloc_bytes(needGrid); s.gridCap = needGrid; }
        if (s.outCap < needOut) { if (s.outPtr) ex.free_bytes(s.outPtr, s.outCap); s.outPtr = ex.alloc_bytes(needOut); s.outCap = needOut; }
        for (let c = 0; c < 4; c++) new Float32Array(ex.memory.buffer, s.inPtr + c * len * 4, len).set(chs[c]);
        new Float64Array(ex.memory.buffer, s.gridPtr, gn).set(freqGridArr);
        ex.analyze_spectra_windowed(s.inPtr, s.inPtr + len * 4, s.inPtr + 2 * len * 4, s.inPtr + 3 * len * 4,
          len, nFft, fs, s.gridPtr, gn, 0, s.outPtr);
        const out = [];
        for (let c = 0; c < 4; c++) {
          const base = s.outPtr + c * 3 * gn * 4;
          out.push({
            re: Float64Array.from(new Float32Array(ex.memory.buffer, base, gn)),
            im: Float64Array.from(new Float32Array(ex.memory.buffer, base + gn * 4, gn)),
            magSq: Float64Array.from(new Float32Array(ex.memory.buffer, base + 2 * gn * 4, gn))
          });
        }
        return out;
      } catch (_) {
        return null;
      }
    }

    function computeUpmix71PathSpectra() {
      const set = (typeof getUpmix71BrirSet === "function") ? getUpmix71BrirSet() : null;
      if (!set) return null;
      const cfg = state.upmix71;
      const symKey = (cfg.centerSymmetrize && cfg.profile !== "exact" ? "symC" : "rawC") + `|fd${Number(cfg.frontDirectDb) || 0}|cd${cfg.profile === "exact" ? 0 : (Number(cfg.centerDirectDb) || 0)}`;
      const key = `${cfg.brirSetMeta?.key || ""}|${set.fs}|${state.brirTimeWindow || "full"}|${symKey}`;
      if (upmix71PathSpectra && upmix71PathSpectra.key === key) return upmix71PathSpectra.spectra;
      const taps = set.taps, fs = set.fs;
      const nFft = nextPowerOf2(Math.max(2 * taps, 65536));
      const wins = [];
      for (let p = 0; p < 16; p++) {
        const seg = set.floats.subarray(p * taps, (p + 1) * taps);
        wins.push(applyAuditoryWindow(seg, fs, state.brirTimeWindow || "full"));
      }
      const fdDb = Number(cfg.frontDirectDb) || 0;
      if (fdDb < -0.01) applyFrontDirectAttenuationSegs(wins, fs, fdDb);
      const cdDb = cfg.profile === "exact" ? 0 : (Number(cfg.centerDirectDb) || 0);
      if (cdDb < -0.01) applyCenterDirectAttenuationSegs(wins, fs, cdDb);
      // 4 paths per ash-core call (rustfft + SIMD); JS radix-2 fallback
      // per path when the main instance is unavailable.
      const spectra = [];
      let p = 0;
      for (; p + 4 <= 16; p += 4) {
        const batch = upmix71WasmSpectra4([wins[p], wins[p + 1], wins[p + 2], wins[p + 3]], fs, nFft, freqGrid);
        if (!batch) break;
        spectra.push(...batch);
      }
      if (p < 16) {
        // ash-core main instance not live: retry next recalc once warmed.
        try { if (typeof initAshMainCore === "function") initAshMainCore(); } catch (_) {}
        return null;
      }
      if (symKey.startsWith("symC")) {
        // Mirror the prep symmetrization spectrally: both center-ear spectra
        // become the complex average (time-domain avg == spectral avg).
        const a = spectra[4], b = spectra[5];
        for (let i = 0; i < a.re.length; i++) {
          const re = 0.5 * (a.re[i] + b.re[i]), im = 0.5 * (a.im[i] + b.im[i]);
          a.re[i] = re; a.im[i] = im; a.magSq[i] = re * re + im * im;
          b.re[i] = re; b.im[i] = im; b.magSq[i] = a.magSq[i];
        }
      }
      upmix71PathSpectra = { key, spectra };
      upmix71AggCache = null;
      return spectra;
    }

    function computeUpmix71AggregateSpectra() {
      const cfg = state.upmix71;
      if (!cfg.enabled) return null;
      const spectra = computeUpmix71PathSpectra();
      if (!spectra) return null;
      const gainsKey = UPMIX71_SPEAKERS.map((id) => `${id}:${cfg.channels[id].gainDb}:${cfg.channels[id].muted ? 1 : 0}`).join(",");
      const routing = computeUpmix71Routing(cfg);
      const key = `${upmix71PathSpectra.key}|${cfg.method}|${routing.mode}|${state.brirSumMode}|${gainsKey}`;
      if (upmix71AggCache && upmix71AggCache.key === key) return upmix71AggCache;
      const mat = routing.matrix;
      const sumSqCoeff = (s) => { let a = 0; for (let c = 0; c < 8; c++) a += mat[s * 8 + c] * mat[s * 8 + c]; return a; };
      // Enhanced LFE lowpass response on the log grid (power + complex).
      const lpFs = (typeof getUpmix71BrirSet === "function" ? getUpmix71BrirSet()?.fs : 0) || state.sampleRate || 48000;
      const lpC = computeBiquadCoeffs("lp", 120, 0, 0.7071, lpFs);
      const lpMagSq = new Float64Array(GRID_SIZE);
      const lpHre = new Float64Array(GRID_SIZE), lpHim = new Float64Array(GRID_SIZE);
      if (!(typeof evalBiquadComplexWasm === "function" && evalBiquadComplexWasm(lpC, freqGrid, lpFs, lpHre, lpHim, lpMagSq))) {
        throw new Error("ash-core unavailable (LFE complex response)");
      }
      const mode = state.brirSumMode;
      const magSqL = new Float64Array(GRID_SIZE), magSqR = new Float64Array(GRID_SIZE);
      // Per-speaker power sums (both ears, routing-weighted): retain each
      // direction's room coloration that the all-speaker DF average flattens.
      const speakerMagSq = UPMIX71_SPEAKERS.map((_, s) => {
        const arr = new Float64Array(GRID_SIZE);
        const g = routing.gains[s];
        if (!g) return arr;
        const w2 = g * g * sumSqCoeff(s);
        if (!w2) return arr;
        for (let ear = 0; ear < 2; ear++) {
          const src = spectra[s * 2 + ear].magSq;
          if (s === 3) { for (let i = 0; i < GRID_SIZE; i++) arr[i] += w2 * lpMagSq[i] * src[i]; }
          else { for (let i = 0; i < GRID_SIZE; i++) arr[i] += w2 * src[i]; }
        }
        return arr;
      });
      const ipsilateral = (s, ear) => ear === 0 ? (s === 0 || s === 4 || s === 6) : (s === 1 || s === 5 || s === 7);
      if (mode === "coherent") {
        for (let ear = 0; ear < 2; ear++) {
          const dst = ear === 0 ? magSqL : magSqR;
          const slotRe = Array.from({ length: 8 }, () => new Float64Array(GRID_SIZE));
          const slotIm = Array.from({ length: 8 }, () => new Float64Array(GRID_SIZE));
          for (let s = 0; s < 8; s++) {
            const g = routing.gains[s];
            if (!g) continue;
            const sp = spectra[s * 2 + ear];
            for (let c = 0; c < 8; c++) {
              const w = g * mat[s * 8 + c];
              if (!w) continue;
              if (s === 3) {
                for (let i = 0; i < GRID_SIZE; i++) {
                  const hre = lpHre[i], him = lpHim[i];
                  slotRe[c][i] += w * (hre * sp.re[i] - him * sp.im[i]);
                  slotIm[c][i] += w * (hre * sp.im[i] + him * sp.re[i]);
                }
              } else {
                for (let i = 0; i < GRID_SIZE; i++) {
                  slotRe[c][i] += w * sp.re[i]; slotIm[c][i] += w * sp.im[i];
                }
              }
            }
          }
          for (let i = 0; i < GRID_SIZE; i++) {
            let a = 0;
            for (let c = 0; c < 8; c++) a += slotRe[c][i] * slotRe[c][i] + slotIm[c][i] * slotIm[c][i];
            dst[i] = a;
          }
        }
      } else {
        for (let s = 0; s < 8; s++) {
          const g = routing.gains[s];
          if (!g) continue;
          const w2 = g * g * sumSqCoeff(s);
          if (!w2) continue;
          for (let ear = 0; ear < 2; ear++) {
            if (mode === "ipsi" && s !== 2 && !ipsilateral(s, ear)) continue;
            const src = spectra[s * 2 + ear].magSq;
            const dst = ear === 0 ? magSqL : magSqR;
            if (s === 3) { for (let i = 0; i < GRID_SIZE; i++) dst[i] += w2 * lpMagSq[i] * src[i]; }
            else { for (let i = 0; i < GRID_SIZE; i++) dst[i] += w2 * src[i]; }
          }
        }
      }
      let sum1k = 0, cnt1k = 0;
      for (let i = 0; i < GRID_SIZE; i++) {
        if (freqGrid[i] >= 891.0 && freqGrid[i] <= 1122.0) {
          sum1k += 0.5 * (magSqL[i] + magSqR[i]);
          cnt1k++;
        }
      }
      const mean1k = cnt1k > 0 ? sum1k / cnt1k : 0;
      const normSq = state.brirNorm1k && mean1k > 1e-24 ? 1.0 / mean1k : 1.0;
      // Diffuse-field average: unweighted mean over all active paths
      // (the plotted "Surround DF" curve; own 1 kHz normalization).
      const avgMagSq = new Float64Array(GRID_SIZE);
      let activePaths = 0;
      for (let s = 0; s < 8; s++) {
        if (!routing.gains[s]) continue;
        if (s === 3) continue; // LFE pair duplicates C; exclude from DF average
        for (let ear = 0; ear < 2; ear++) {
          const src = spectra[s * 2 + ear].magSq;
          for (let i = 0; i < GRID_SIZE; i++) avgMagSq[i] += src[i];
          activePaths++;
        }
      }
      let avgNormSq = 1.0;
      if (activePaths > 0) {
        for (let i = 0; i < GRID_SIZE; i++) avgMagSq[i] /= activePaths;
        if (state.brirNorm1k) {
          let s1k = 0, c1k = 0;
          for (let i = 0; i < GRID_SIZE; i++) {
            if (freqGrid[i] >= 891.0 && freqGrid[i] <= 1122.0) { s1k += avgMagSq[i]; c1k++; }
          }
          const m1k = c1k > 0 ? s1k / c1k : 0;
          if (m1k > 1e-24) avgNormSq = 1.0 / m1k;
        }
      }
      upmix71AggCache = { key, magSqL, magSqR, normSq, speakerMagSq, avgMagSq, avgNormSq };
      return upmix71AggCache;
    }

    // Graph BRIR contribution in surround mode (called from js/calculation-engine.js): the
    // audio path is full-wet (BRIR path replaced, no dry parallel), so the
    // graph applies the DF aggregate at wet=1. Relocated post stages and
    // the APO overlay are applied after this in js/calculation-engine.js (HpCF position).
    function applyUpmix71SurroundToArrays(arrL, arrR) {
      const agg = computeUpmix71AggregateSpectra();
      if (!agg) return false;
      const nSq = agg.normSq;
      for (let i = 0; i < GRID_SIZE; i++) {
        arrL[i] += 10.0 * Math.log10(Math.max(1e-30, agg.magSqL[i] * nSq));
        arrR[i] += 10.0 * Math.log10(Math.max(1e-30, agg.magSqR[i] * nSq));
      }
      return true;
    }

    function updateSumSurroundInfo() {
      const badge = document.getElementById("sumSurroundBadge");
      const body = document.getElementById("sumSurroundBody");
      if (!badge || !body) return;
      const setText = (el, t) => { if (el.textContent !== t) el.textContent = t; };
      const setCls = (el, c) => { if (el.className !== c) el.className = c; };
      const cfg = state.upmix71;
      if (!cfg.enabled) {
        setText(badge, "OFF");
        setCls(badge, "lg-pill px-2 py-0.5 text-[10px] bg-slate-500/25 text-slate-300");
        setText(body, "Enable Virtual Surround to sum its BRIR set into the graph (diffuse-field average, Ear Summation above).");
        return;
      }
      setText(badge, "ON");
      setCls(badge, "lg-pill px-2 py-0.5 text-[10px] bg-emerald-400/20 text-emerald-200 border-emerald-300/35");
      const backend = upmix71StageBackend() || "…";
      if (cfg.source === "brir" && typeof getUpmix71BrirSet === "function" && getUpmix71BrirSet()) {
        const m = cfg.brirSetMeta;
        setText(body, `Room set: ${m?.spaceId || "?"} × ${m?.listenerName || "?"} · ${m?.taps || getUpmix71BrirSet().taps} taps @${((m?.fs || getUpmix71BrirSet().fs) / 1000).toFixed(1)} kHz · ${backend}. Graph: diffuse-field average of all paths (${state.brirSumMode}; toggle “Surround DF”).`);
      } else if (cfg.source === "brir") {
        setText(body, `No room BRIR set loaded — graph is pre-upmix stereo. Generate the set in the Virtual Surround card.`);
      } else {
        setText(body, `Anechoic HRIR preview · ${backend}. Generate a room BRIR set for the diffuse-field graph.`);
      }
    }

    // ------------------------------------------------------------------
    // WebAudio mirror stage (fallback; same math as the WASM core)
    // ------------------------------------------------------------------
    // Slot union per speaker across all modes (topology is static; mode
    // switches only change coefficient values, including exact zeros).
    const UPMIX71_SLOT_UNION = [[0, 2, 3, 4, 6], [1, 2, 3, 5, 7], [0, 1, 2, 3], [0, 1, 3], [0, 1, 4], [0, 1, 5], [0, 1, 4, 6], [0, 1, 5, 7]];
    function buildUpmix71MirrorStage(ctx, hrirBuffers, params128) {
      const nodes = [];
      const track = (n) => { nodes.push(n); return n; };
      const setExplicit8 = (n) => {
        try { n.channelCount = 8; n.channelCountMode = "explicit"; n.channelInterpretation = "discrete"; } catch (_) {}
        return n;
      };
      const input = setExplicit8(track(ctx.createGain()));
      const preamp = setExplicit8(track(ctx.createGain()));
      preamp.gain.value = Math.max(0, params128[80]);
      input.connect(preamp);
      const split = track(ctx.createChannelSplitter(8));
      preamp.connect(split);
      const merge = track(ctx.createChannelMerger(2));
      const fs = ctx.sampleRate;
      const speakers = [];
      for (let s = 0; s < 8; s++) {
        const sum = track(ctx.createGain());
        const coeffNodes = [];
        for (const slot of UPMIX71_SLOT_UNION[s]) {
          const cg = track(ctx.createGain());
          cg.gain.value = params128[s * 8 + slot] || 0;
          split.connect(cg, slot);
          cg.connect(sum);
          coeffNodes.push({ slot, gain: cg.gain });
        }
        const trim = track(ctx.createGain());
        trim.gain.value = Math.max(0, params128[64 + s]);
        if (s === 3) {
          // Enhanced LFE row: 120 Hz lowpass between sum and trim (core parity).
          let lpNode = null;
          try {
            const hasLp = params128.length > 95 && (params128[91] || params128[92] || params128[93]);
            const c = hasLp
              ? { b0: params128[91], b1: params128[92], b2: params128[93], a1: params128[94], a2: params128[95] }
              : computeBiquadCoeffs("lp", 120, 0, 0.7071, fs);
            lpNode = track(ctx.createIIRFilter([c.b0, c.b1, c.b2], [1.0, c.a1, c.a2]));
          } catch (_) { lpNode = null; }
          if (lpNode) { sum.connect(lpNode); lpNode.connect(trim); }
          else sum.connect(trim);
        } else {
          sum.connect(trim);
        }
        const delayNode = track(ctx.createDelay(0.02));
        delayNode.delayTime.value = Math.max(0, params128[72 + s] + (params128[83 + s] || 0)) / fs;
        trim.connect(delayNode);
        const convL = track(ctx.createConvolver());
        const convR = track(ctx.createConvolver());
        convL.normalize = false; convR.normalize = false;
        convL.buffer = hrirBuffers[s * 2];
        convR.buffer = hrirBuffers[s * 2 + 1];
        delayNode.connect(convL); convL.connect(merge, 0, 0);
        delayNode.connect(convR); convR.connect(merge, 0, 1);
        speakers.push({ sum, coeffNodes, trim, delayNode, convL, convR });
      }
      const output = track(ctx.createGain());
      merge.connect(output);
      const applyParam = (param, value, exact, now) => {
        if (exact) { try { param.cancelScheduledValues(now); } catch (_) {} param.setValueAtTime(value, now); }
        else param.setTargetAtTime(value, now, 0.010);
      };
      const stage = {
        backend: "mirror", ctx, input, output, nodes,
        setParams(p) {
          const now = ctx.currentTime;
          const exact = p[81] > 0.5;
          applyParam(preamp.gain, Math.max(0, p[80]), exact, now);
          for (let s = 0; s < 8; s++) {
            const sp = speakers[s];
            for (const cn of sp.coeffNodes) applyParam(cn.gain, p[s * 8 + cn.slot] || 0, exact, now);
            applyParam(sp.trim.gain, Math.max(0, p[64 + s]), exact, now);
            applyParam(sp.delayNode.delayTime, Math.max(0, p[72 + s] + (p[83 + s] || 0)) / fs, exact, now);
          }
        },
        setIr(bufs) {
          const now = ctx.currentTime;
          output.gain.setTargetAtTime(0, now, 0.005);
          setTimeout(() => {
            for (let s = 0; s < 8; s++) {
              speakers[s].convL.buffer = bufs[s * 2];
              speakers[s].convR.buffer = bufs[s * 2 + 1];
            }
            output.gain.setTargetAtTime(1.0, ctx.currentTime, 0.005);
          }, 40);
        },
        dispose() {
          for (const n of nodes) { try { n.disconnect(); } catch (_) {} }
        }
      };
      stage.setParams(params128);
      output.gain.setValueAtTime(1.0, ctx.currentTime);
      return stage;
    }

    // ------------------------------------------------------------------
    // WASM worklet stage (primary)
    // ------------------------------------------------------------------
    const upmix71WasmBytesPromises = {};
    let upmix71SimdOkCache = null;
    function upmix71WasmSimdOk() {
      // Same probe briq uses (js/briq-worklet.js): minimal module returning v128.const.
      if (upmix71SimdOkCache !== null) return upmix71SimdOkCache;
      try {
        upmix71SimdOkCache = WebAssembly.validate(new Uint8Array([
          0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
          0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
          0x03, 0x02, 0x01, 0x00,
          0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c,
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x0b
        ]));
      } catch (_) { upmix71SimdOkCache = false; }
      return upmix71SimdOkCache;
    }
    function upmix71FetchWasmBytes(variant = "128") {
      // SIMD-only builds (scalar variant dropped): both partitions need simd128.
      if (!upmix71WasmSimdOk()) throw new Error("upmix71 requires WebAssembly SIMD (simd128)");
      const file = variant === "512"
        ? "vendor/upmix71/upmix71-512.wasm"
        : "vendor/upmix71/upmix71-128simd.wasm";
      if (!upmix71WasmBytesPromises[file]) {
        const url = new URL(file, document.baseURI).href + `?v=${UPMIX71_ASSET_V}`;
        // Cache Storage when available (deployment revalidates every load);
        // the memoized bytes are dropped once the worklet has its copy, so
        // nothing stays pinned in the JS heap.
        const flight = (typeof fetchWasmBytes === "function"
          ? fetchWasmBytes(url).then((buf) => { upmix71WasmBytesPromises[file] = null; return buf; })
          : fetch(url).then((r) => {
              if (!r.ok) throw new Error(`${file} fetch ${r.status}`);
              return r.arrayBuffer();
            }));
        upmix71WasmBytesPromises[file] = flight;
      }
      return upmix71WasmBytesPromises[file];
    }

    async function ensureUpmix71ProcessorModule(ctx) {
      if (upmix71ProcessorOkCtx === ctx) return;
      const url = new URL(`js/upmix71-worklet.js?v=${UPMIX71_ASSET_V}`, document.baseURI).href;
      await ctx.audioWorklet.addModule(url);
      upmix71ProcessorOkCtx = ctx;
    }

    async function buildUpmix71WasmStage(ctx, floats, params128, opts = null) {
      migrateUpmix71State();
      const variant = opts?.variant || (state.upmix71.efficientCore && !opts?.forceStandard ? "512" : "128");
      if (!window.AudioWorkletNode || !window.isSecureContext || !ctx.audioWorklet) {
        throw new Error("AudioWorklet unavailable (needs secure context)");
      }
      await ensureUpmix71ProcessorModule(ctx);
      const node = new AudioWorkletNode(ctx, "upmix71-processor", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 8, channelCountMode: "explicit", channelInterpretation: "discrete"
      });
      const inGain = ctx.createGain();
      try { inGain.channelCount = 8; inGain.channelCountMode = "explicit"; inGain.channelInterpretation = "discrete"; } catch (_) {}
      const outGain = ctx.createGain();
      inGain.connect(node);
      node.connect(outGain);
      const stage = {
        backend: "wasm", variant, partition: variant === "512" ? 512 : 128,
        ctx, input: inGain, output: outGain, nodes: [inGain, node, outGain],
        onError: null, _irWaiters: [],
        setParams(p) {
          const data = Float32Array.from(p);
          node.port.postMessage({ type: "setParams", data }, [data.buffer]);
        },
        setIr(floats16xtaps, params) {
          // Exact-size upload (ABI 5): transferable copy, 16*taps floats;
          // the cached render buffer itself stays intact.
          const data = Float32Array.from(floats16xtaps);
          node.port.postMessage({ type: "uploadIRs", data }, [data.buffer]);
          const pdata = Float32Array.from(params);
          node.port.postMessage({ type: "setParams", data: pdata }, [pdata.buffer]);
          node.port.postMessage({ type: "loadIR" });
          // Resolves when the processor confirms load_ir() ran (see js/upmix71-worklet.js).
          return new Promise((resolve) => { stage._irWaiters.push(resolve); });
        },
        dispose() {
          try { node.port.postMessage({ type: "close" }); } catch (_) {}
          try { inGain.disconnect(); } catch (_) {}
          try { node.disconnect(); } catch (_) {}
          try { outGain.disconnect(); } catch (_) {}
        }
      };
      const wasmBytes = await upmix71FetchWasmBytes(variant);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("upmix71 worklet init timeout")), 4000);
        node.port.onmessage = (e) => {
          const m = e.data || {};
          if (m.type === "ready") {
            clearTimeout(timer);
            if (Number(m.partition) > 0) stage.partition = m.partition;
            resolve();
          }
          else if (m.type === "irLoaded") {
            const waiters = stage._irWaiters.splice(0);
            for (const w of waiters) w();
          }
          else if (m.type === "initError") { clearTimeout(timer); reject(new Error(m.message || "worklet init failed")); }
          else if (m.type === "processingError" && stage.onError) stage.onError(new Error(m.message || "worklet processing failed"));
        };
        const copy = wasmBytes.slice(0);
        node.port.postMessage({ type: "init", wasmBytes: copy }, [copy]);
      });
      await stage.setIr(floats, params128);
      return stage;
    }

    async function ensureUpmix71Stage() {
      const ctx = audioEngine.ctx;
      if (!ctx) return null;
      const irSet = await ensureUpmix71IrSet(ctx.sampleRate);
      if (!irSet) {
        throw new Error("surround data not prepared yet — load an ASH listener (HRIR grid prepares in the background) or generate the room BRIR set first");
      }
      migrateUpmix71State();
      const render = getStageRenderData(irSet);
      const wantWasm = !upmix71WasmFailed && !window.__forceWebAudioEngine && render.taps <= 65536;
      const key = upmix71StageKey(wantWasm ? "wasm" : "mirror", irSet, render);
      if (upmix71Stage && upmix71Stage.ctx === ctx && upmix71Stage.key === key) return upmix71Stage;
      const params = render.params;
      let stage = null;
      if (wantWasm) {
        try {
          stage = await buildUpmix71WasmStage(ctx, render.floats, params);
        } catch (err) {
          const efficientFailed = state.upmix71.efficientCore && !window.__forceWebAudioEngine;
          if (efficientFailed) {
            try {
              console.warn("upmix71 efficient WASM variant failed, retrying standard variant:", err);
              stage = await buildUpmix71WasmStage(ctx, render.floats, params, { variant: "128", forceStandard: true });
            } catch (err2) {
              console.warn("upmix71 WASM stage failed, using WebAudio mirror:", err2);
              upmix71WasmFailed = true;
              stage = null;
            }
          } else {
            console.warn("upmix71 WASM stage failed, using WebAudio mirror:", err);
            upmix71WasmFailed = true;
            stage = null;
          }
        }
        // A successful standard retry after an efficient-variant failure
        // must not poison later standard builds; only mirror fallback does.
        if (stage) upmix71WasmFailed = false;
      }
      if (!stage) {
        stage = buildUpmix71MirrorStage(ctx, upmix71BuffersFromFloats(ctx, render.floats, render.taps), params);
      }
      stage.key = key;
      stage.taps = render.taps;
      stage.collapsed = !!render.collapsed;
      if (!stage.variant) stage.variant = stage.backend === "wasm" ? (state.upmix71.efficientCore ? "512" : "128") : "mirror";
      // IR cache just populated: displayed peaks/preamp may change.
      if (document.getElementById("upmix71Panel")) upmix71RefreshPeaksAndMs();
      stage.onError = () => {
        if (upmix71Stage !== stage) return;
        console.warn("upmix71 stage error — rebuilding with mirror");
        upmix71WasmFailed = true;
        upmix71Stage = null;
        upmix71Wired = false;
        ensureUpmix71Stage().then(() => {
          syncUpmix71Wiring();
          upmix71RefreshStatus();
        }).catch(() => {});
      };
      const old = upmix71Stage;
      upmix71Stage = stage;
      upmix71Wired = false;
      if (old && old !== stage) { try { old.dispose(); } catch (_) {} }
      return stage;
    }

    // Build (if needed) + wire the stage for a restored `enabled` state.
    // After a page refresh / undo restore, persisted enabled=true reaches
    // here without any toggle: js/audio-engine.js's rebuild only calls
    // syncUpmix71Wiring(), which is a no-op until a stage exists, so
    // playback stayed dry (no room effect). Retries are cheap no-ops once
    // wired; IR-not-prepared-yet failures are swallowed for the next retry
    // (interval reconciler / next rebuild). In-flight guarded.
    function ensureUpmix71StageAndWire() {
      if (!state.upmix71?.enabled || !audioEngine.ctx) return null;
      if (upmix71Stage && upmix71Stage.ctx === audioEngine.ctx && upmix71Wired) {
        syncUpmix71Wiring();
        return Promise.resolve(upmix71Stage);
      }
      if (upmix71EnsurePromise) return upmix71EnsurePromise;
      if (Date.now() - upmix71EnsureLastFailAt < 30000) return null;
      upmix71EnsurePromise = (async () => {
        try {
          const stage = await ensureUpmix71Stage();
          if (stage) {
            upmix71EnsureLastFailAt = 0;
            syncUpmix71Wiring();
            upmix71RefreshStatus();
          } else {
            upmix71EnsureLastFailAt = Date.now();
          }
          return stage;
        } catch (_) {
          upmix71EnsureLastFailAt = Date.now();
          return null; // IR set not prepared yet — throttled retry completes it
        } finally {
          upmix71EnsurePromise = null;
        }
      })();
      return upmix71EnsurePromise;
    }

    // ------------------------------------------------------------------
    // Graph wiring (called from js/audio-engine.js rebuild + toggles)
    // ------------------------------------------------------------------
    function upmix71AppendSummary() {
      const backend = upmix71StageBackend();
      if (!backend) return;
      for (const id of ["audioDspChainSummary", "liveDspChainSummary"]) {
        const el = document.getElementById(id);
        if (el && !el.textContent.includes("Virtual Surround")) {
          el.textContent += ` → Virtual Surround (${backend})`;
        }
      }
    }

    // Post-correction chain (upstream HpCF position: AFTER the binaural
    // sum). Built from js/audio-engine.js's splitSurroundPreset post stages + APO overlay
    // snapshot (upmix71PostSpec). WebAudio mirror-style builders.
    let upmix71PostChain = null, upmix71PostKey = null, upmix71WiredPost = undefined;
    function buildUpmix71PostChain(ctx, spec) {
      const nodes = [];
      const track = (n) => { nodes.push(n); return n; };
      const fs = ctx.sampleRate;
      const input = track(ctx.createGain());
      const output = track(ctx.createGain());
      let cur = input;
      const appendBiquad = (target, type, f0, gainDb, q) => {
        const rawType = (type || "pk").toLowerCase();
        const isNoGain = NON_GAIN_FILTER_TYPES.has(rawType);
        if (!isNoGain && Math.abs(Number(gainDb) || 0) < 1e-5) return target;
        let qEff = Number(q) || 1.0;
        qEff = Math.max(0.1, qEff);
        if (rawType === "ls" || rawType === "hs") qEff = Math.min(2.0, qEff);
        const c = computeBiquadCoeffs(rawType, f0, isNoGain ? 0.0 : gainDb, qEff, fs);
        try {
          const iir = track(ctx.createIIRFilter([c.b0, c.b1, c.b2], [1.0, c.a1, c.a2]));
          target.connect(iir);
          return iir;
        } catch (_) { return target; }
      };
      const appendPeq = (target, stage) => {
        const p = stage.parameters || {};
        const bands = [];
        for (let b = 0; b < 15; b++) if (p[`e${b}`]) bands.push({ t: p[`t${b}`] || "pk", f: p[`f${b}`] || 1000, g: p[`g${b}`] || 0, q: p[`q${b}`] || 1.0 });
        const mg = Number(p.mg) || 0;
        const ch = stage.channel === "L" || stage.channel === "R" ? stage.channel : "BOTH";
        if (ch === "BOTH") {
          if (Math.abs(mg) > 1e-5) { const g = track(ctx.createGain()); g.gain.value = Math.pow(10, mg / 20); target.connect(g); target = g; }
          for (const b of bands) target = appendBiquad(target, b.t, b.f, b.g, b.q);
          return target;
        }
        const split = track(ctx.createChannelSplitter(2));
        const merge = track(ctx.createChannelMerger(2));
        target.connect(split);
        let chCur = track(ctx.createGain());
        if (Math.abs(mg) > 1e-5) chCur.gain.value = Math.pow(10, mg / 20);
        if (ch === "L") {
          split.connect(chCur, 0); split.connect(merge, 1, 1);
          for (const b of bands) chCur = appendBiquad(chCur, b.t, b.f, b.g, b.q);
          chCur.connect(merge, 0, 0);
        } else {
          split.connect(chCur, 1); split.connect(merge, 0, 0);
          for (const b of bands) chCur = appendBiquad(chCur, b.t, b.f, b.g, b.q);
          chCur.connect(merge, 0, 1);
        }
        return merge;
      };
      for (const stage of (spec.stages || [])) {
        if (!stage.enabled) continue;
        const p = stage.parameters || {};
        if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
          cur = appendPeq(cur, stage);
        } else if (stage.name === "Stereo Balance") {
          const bl = Math.max(-1, Math.min(1, Number(p.bl) || 0));
          if (Math.abs(bl) > 1e-5) {
            const split = track(ctx.createChannelSplitter(2));
            const merge = track(ctx.createChannelMerger(2));
            const gL = track(ctx.createGain()); gL.gain.value = bl > 0 ? Math.max(1e-6, 1.0 - bl) : 1.0;
            const gR = track(ctx.createGain()); gR.gain.value = bl < 0 ? Math.max(1e-6, 1.0 + bl) : 1.0;
            cur.connect(split);
            split.connect(gL, 0); gL.connect(merge, 0, 0);
            split.connect(gR, 1); gR.connect(merge, 0, 1);
            cur = merge;
          }
        } else if (stage.name === "Stereo Blend") {
          const s = Math.max(0, Math.min(2, Number(p.stereo ?? 1)));
          if (Math.abs(s - 1.0) > 1e-4) {
            const split = track(ctx.createChannelSplitter(2));
            const merge = track(ctx.createChannelMerger(2));
            const gSame = 0.5 + 0.5 * s, gCross = 0.5 - 0.5 * s;
            const gLL = track(ctx.createGain()); gLL.gain.value = gSame;
            const gRR = track(ctx.createGain()); gRR.gain.value = gSame;
            const gLR = track(ctx.createGain()); gLR.gain.value = gCross;
            const gRL = track(ctx.createGain()); gRL.gain.value = gCross;
            cur.connect(split);
            split.connect(gLL, 0); gLL.connect(merge, 0, 0);
            split.connect(gRL, 1); gRL.connect(merge, 0, 0);
            split.connect(gLR, 0); gLR.connect(merge, 0, 1);
            split.connect(gRR, 1); gRR.connect(merge, 0, 1);
            cur = merge;
          }
        } else if (stage.name === "Crossfeed Filter") {
          const xGain = Math.pow(10.0, (p.lv ?? -7.8) / 20.0);
          const delaySec = Math.max(0, Math.min(0.05, (p.dl ?? 0.3) / 1000.0));
          const lf = Math.max(20, Math.min(fs * 0.45, p.lf ?? 634));
          const split = track(ctx.createChannelSplitter(2));
          const merge = track(ctx.createChannelMerger(2));
          const makeCross = () => {
            const lp = track(ctx.createBiquadFilter());
            lp.type = "lowpass"; lp.frequency.value = lf; lp.Q.value = 0.7071;
            const g = track(ctx.createGain()); g.gain.value = xGain;
            lp.connect(g);
            if (delaySec > 0) {
              const dly = track(ctx.createDelay(0.1)); dly.delayTime.value = delaySec;
              dly.connect(lp);
              return { inn: dly, out: g };
            }
            return { inn: lp, out: g };
          };
          const xLR = makeCross(), xRL = makeCross();
          cur.connect(split);
          split.connect(merge, 0, 0); split.connect(merge, 1, 1);
          split.connect(xLR.inn, 0); xLR.out.connect(merge, 0, 1);
          split.connect(xRL.inn, 1); xRL.out.connect(merge, 0, 0);
          cur = merge;
        } else if (stage.name === "Volume") {
          const vl = Number(p.vl) || 0;
          if (Math.abs(vl) > 1e-5) { const g = track(ctx.createGain()); g.gain.value = Math.pow(10, vl / 20); cur.connect(g); cur = g; }
        }
      }
      const apo = spec.apo;
      if (apo && apo.enabled) {
        const pre = Number(apo.preampDb) || 0;
        if (Math.abs(pre) > 1e-5) { const g = track(ctx.createGain()); g.gain.value = Math.pow(10, pre / 20); cur.connect(g); cur = g; }
        const active = (apo.filters || []).filter((f) => f.enabled);
        for (const f of active.filter((x) => x.channel !== "L" && x.channel !== "R")) cur = appendBiquad(cur, f.type, f.f0, f.gainDb, f.q);
        const leftF = active.filter((x) => x.channel === "L"), rightF = active.filter((x) => x.channel === "R");
        if (leftF.length || rightF.length) {
          const split = track(ctx.createChannelSplitter(2));
          const merge = track(ctx.createChannelMerger(2));
          cur.connect(split);
          let lCur = track(ctx.createGain()), rCur = track(ctx.createGain());
          split.connect(lCur, 0); split.connect(rCur, 1);
          for (const f of leftF) lCur = appendBiquad(lCur, f.type, f.f0, f.gainDb, f.q);
          for (const f of rightF) rCur = appendBiquad(rCur, f.type, f.f0, f.gainDb, f.q);
          lCur.connect(merge, 0, 0); rCur.connect(merge, 0, 1);
          cur = merge;
        }
      }
      cur.connect(output);
      return {
        input, output, nodes,
        dispose() { for (const n of nodes) { try { n.disconnect(); } catch (_) {} } }
      };
    }
    function ensureUpmix71PostChain(ctx) {
      const spec = upmix71PostSpec;
      const hasContent = !!spec && (((spec.stages || []).some((s) => s && s.enabled)) || (spec.apo && spec.apo.enabled && ((spec.apo.filters || []).some((f) => f.enabled) || Math.abs(Number(spec.apo.preampDb) || 0) > 1e-5)));
      const key = hasContent ? JSON.stringify(spec) : "";
      if (!hasContent) {
        if (upmix71PostChain) { try { upmix71PostChain.dispose(); } catch (_) {} upmix71PostChain = null; upmix71PostKey = null; }
        return null;
      }
      if (upmix71PostChain && upmix71PostKey === key) return upmix71PostChain;
      const old = upmix71PostChain;
      upmix71PostChain = buildUpmix71PostChain(ctx, spec);
      upmix71PostKey = key;
      if (old) { try { old.dispose(); } catch (_) {} }
      return upmix71PostChain;
    }

    function stopUpmix71McTransport() {
      if (upmix71McSourceNode) {
        try { upmix71McSourceNode.stop(); } catch (_) {}
        try { upmix71McSourceNode.disconnect(); } catch (_) {}
        upmix71McSourceNode = null;
      }
    }

    function syncUpmix71Wiring() {
      const ctx = audioEngine.ctx;
      if (!ctx || !audioEngine.dspMasterGain || !audioEngine.outputGainNode) return;
      migrateUpmix71State();
      if (upmix71Stage && upmix71Stage.ctx !== ctx) {
        try { upmix71Stage.dispose(); } catch (_) {}
        upmix71Stage = null;
        upmix71Wired = false;
        upmix71WiredPost = undefined;
      }
      const want = isUpmix71ActiveForRebuild() && !!upmix71Stage && upmix71Stage.ctx === ctx;
      const postChain = want ? ensureUpmix71PostChain(ctx) : null;
      if (upmix71Wired === want && upmix71WiredPost === postChain) {
        if (want) upmix71AppendSummary();
        return;
      }
      const master = audioEngine.dspMasterGain;
      const dry = audioEngine.dryBypassGain;
      const out = audioEngine.outputGainNode;
      try { master.disconnect(out); } catch (_) {}
      try { dry.disconnect(out); } catch (_) {}
      if (upmix71Stage) {
        // External edges only: blanket disconnect() on stage.input would
        // sever internal hops (inGain->worklet, input->preamp). Output is a
        // terminal node, so a blanket disconnect there is safe.
        try { master.disconnect(upmix71Stage.input); } catch (_) {}
        try { dry.disconnect(upmix71Stage.input); } catch (_) {}
        try { upmix71Stage.output.disconnect(); } catch (_) {}
      }
      if (upmix71PostChain) { try { upmix71PostChain.output.disconnect(); } catch (_) {} }
      if (!want) stopUpmix71McTransport();
      if (want) {
        if (upmix71IsMultichannelMode()) {
          if (upmix71McSourceNode) {
            try { upmix71McSourceNode.disconnect(); } catch (_) {}
            upmix71McSourceNode.connect(upmix71Stage.input);
          }
        } else {
          master.connect(upmix71Stage.input);
          dry.connect(upmix71Stage.input);
        }
        if (postChain) {
          upmix71Stage.output.connect(postChain.input);
          postChain.output.connect(out);
        } else {
          upmix71Stage.output.connect(out);
        }
      } else {
        master.connect(out);
        dry.connect(out);
      }
      upmix71Wired = want;
      upmix71WiredPost = postChain;
      if (want) upmix71AppendSummary();
    }

    function upmix71ApplyParamsLive() {
      if (!upmix71Stage || !audioEngine.ctx) return;
      if (upmix71Stage.collapsed) {
        if (upmix71CollapsedRebuildTimer) clearTimeout(upmix71CollapsedRebuildTimer);
        upmix71CollapsedRebuildTimer = setTimeout(async () => {
          upmix71CollapsedRebuildTimer = null;
          try {
            await ensureUpmix71Stage();
            syncUpmix71Wiring();
            upmix71RefreshStatus();
          } catch (err) {
            console.warn("upmix71 collapsed rebuild failed:", err);
          }
        }, 250);
        return;
      }
      upmix71Stage.setParams(computeUpmix71Params(audioEngine.ctx.sampleRate, upmix71Stage.taps || 256));
    }

    async function upmix71RefreshHrirsLive() {
      const seq = ++upmix71HrirSeq;
      if (!state.upmix71.enabled || !audioEngine.ctx || !upmix71Stage) return;
      try {
        const rate = audioEngine.ctx.sampleRate;
        const irSet = await ensureUpmix71IrSet(rate);
        if (!irSet) {
          upmix71SetStatus("HRTF grid not prepared yet — it builds in the background after a listener loads.");
          return;
        }
        if (seq !== upmix71HrirSeq || !upmix71Stage) return;
        const render = getStageRenderData(irSet);
        if (upmix71Stage.backend === "wasm") {
          await upmix71Stage.setIr(render.floats, render.params);
        } else {
          upmix71Stage.setIr(upmix71BuffersFromFloats(audioEngine.ctx, render.floats, render.taps));
          upmix71Stage.setParams(render.params);
        }
        upmix71Stage.taps = render.taps;
        upmix71Stage.collapsed = !!render.collapsed;
        upmix71Stage.key = upmix71StageKey(upmix71Stage.backend, irSet, render);
        upmix71RefreshStatus();
      } catch (err) {
        console.warn("upmix71 IR refresh failed:", err);
      }
    }

    function upmix71ScheduleHrirRefresh() {
      if (upmix71HrirTimer) clearTimeout(upmix71HrirTimer);
      upmix71HrirTimer = setTimeout(() => { upmix71RefreshHrirsLive(); }, 250);
    }

    // ------------------------------------------------------------------
    // Enable flow
    // ------------------------------------------------------------------
    async function setUpmix71Enabled(on) {
      if (on && typeof mushraState !== "undefined" && mushraState.active) {
        showToast("Virtual Surround is unavailable during MUSHRA audition (experimental).", "warn");
        return false;
      }
      state.upmix71.enabled = !!on;
      upmix71SyncEnableButtons();
      if (!on) {
        // Idle-memory lifecycle: prepared surround data is re-derivable
        // (grid rebuild / BRIR-set IDB restore), so drop it while off.
        upmix71GridWanted = false;
        upmix71GridCache = null;
        upmix71FloatCache = null;
        try { if (typeof releaseUpmix71BrirSetData === "function") releaseUpmix71BrirSetData(); } catch (_) {}
        syncUpmix71Wiring();
        // External edges are disconnected above; now release the stage and
        // post-chain objects entirely (their worklet processor buffers are
        // freed on GC) instead of holding them resident while disabled.
        try { upmix71Stage?.dispose?.(); } catch (_) {}
        upmix71Stage = null;
        upmix71Wired = false;
        upmix71WiredPost = undefined;
        try { upmix71PostChain?.dispose?.(); } catch (_) {}
        upmix71PostChain = null;
        upmix71PostKey = null;
        if (typeof recalculateAll === "function") recalculateAll();
        upmix71RefreshStatus();
        return true;
      }
      try {
        ensureAudioContextInitialized();
        upmix71GridWanted = true;
        // Prepare data on intent (idle builds/restores are gated off):
        // HRIR grid build, or BRIR-set restore from IDB.
        try {
          if (state.upmix71.source === "brir") {
            if (typeof getUpmix71BrirSet === "function" && !getUpmix71BrirSet()
              && typeof restoreUpmix71BrirSet === "function") await restoreUpmix71BrirSet();
          } else if (!upmix71TestHrirs && typeof buildUpmix71GridBackground === "function") {
            await buildUpmix71GridBackground();
          }
        } catch (_) {}
        upmix71SetStatus("Loading HRTF directions…");
        const stage = await ensureUpmix71Stage();
        if (!stage) throw new Error("stage build failed");
        if (typeof recalculateAll === "function") recalculateAll();
        syncUpmix71Wiring();
        upmix71RefreshStatus();
        showToast(`Virtual Surround on (${upmix71StageBackend()}). BRIR wet path bypassed.`, "success");
        return true;
      } catch (err) {
        console.warn("upmix71 enable failed:", err);
        state.upmix71.enabled = false;
        try { syncUpmix71Wiring(); } catch (_) {}
        upmix71SyncEnableButtons();
        upmix71RefreshStatus();
        showToast(`Virtual Surround unavailable: ${err.message || err}`, "error");
        return false;
      }
    }

    // ------------------------------------------------------------------
    // Panel UI
    // ------------------------------------------------------------------
    function upmix71SetStatus(text) {
      const el = document.getElementById("upmix71StatusLine");
      if (el && el.textContent !== text) el.textContent = text;
    }

    function upmix71RefreshStatus() {
      const cfg = state.upmix71;
      let src;
      if (cfg.source === "brir" && cfg.brirSetMeta) {
        const hasData = typeof getUpmix71BrirSet === "function" && !!getUpmix71BrirSet();
        const stale = hasData && typeof upmix71BrirKeyNow === "function" && upmix71BrirKeyNow() !== cfg.brirSetMeta.key;
        src = hasData
          ? `room BRIR ${cfg.brirSetMeta.spaceId} × ${cfg.brirSetMeta.listenerName}${stale ? " · settings changed — regenerate to update" : ""}`
          : "no room set loaded — generate below";
      } else if (upmix71TestHrirs) src = "test HRTFs (window.__upmix71)";
      else {
        const sofa = ashState.loadedListenerSofa;
        if (!sofa) src = "no listener loaded";
        else if (getUpmix71GridIfReady()) src = `${sofa.name || sofa.loadedListenerKey || "ASH listener"}`;
        else src = upmix71GridBuildPromise
          ? `${sofa.name || sofa.loadedListenerKey || "ASH listener"} · HRIR grid preparing in background…`
          : `${sofa.name || sofa.loadedListenerKey || "ASH listener"} · HRIR grid not prepared yet`;
      }
      const backend = cfg.enabled ? ` · ${upmix71StageBackend() || "…"}` : "";
      migrateUpmix71State();
      const mode = upmix71ModeOf(cfg);
      let warn = "";
      if (cfg.source === "hrir") warn = " · HRIR preview (not E-APO exact)";
      if ((Number(cfg.frontDirectDb) || 0) < -0.01) warn += ` · fronts direct ${Number(cfg.frontDirectDb).toFixed(1)} dB`;
      if (cfg.profile !== "exact" && (Number(cfg.centerDirectDb) || 0) < -0.01) warn += ` · center pull-back ${Math.abs(Number(cfg.centerDirectDb)).toFixed(1)} dB`;
      if (cfg.profile !== "exact" && !cfg.channels.LFE?.muted && ["upmix71", "upmix51", "true51", "true71"].includes(mode)) warn += " · LFE on";
      if (cfg.profile !== "exact" && cfg.decorrelateTail) warn += " · tails decorrelated";
      if (cfg.enabled && upmix71Stage?.collapsed) warn += " · collapsed paths";
      if (cfg.enabled && upmix71Stage?.backend === "wasm") warn += upmix71Stage.variant === "512" ? " · 512-core" : " · 128-core";
      if (cfg.source === "brir" && cfg.brirSetMeta && typeof ashPostGrid === "function") {
        try {
          const pg = ashPostGrid(cfg.brirSetMeta.spatialRes ?? 2);
          const outside = UPMIX71_SPEAKERS.filter((id) => {
            const ch = cfg.channels[id];
            if (ch.muted) return false;
            const azN = Math.round(upmix71SignedToAshAzimuth(ch.azimuthDeg) / 5) * 5 % 360;
            const el = Math.round((Number(ch.elevationDeg) || 0) / 5) * 5;
            return !pg.elevs.includes(el) || !pg.azims.includes(azN);
          });
          if (outside.length) warn += ` · outside post grid (silent): ${outside.join(",")}`;
        } catch (_) {}
      }
      if (upmix71IsMultichannelMode(cfg)) warn += upmix71McSourceNode ? " · MC file playing" : " · MC mode: load a 5.1/7.1 file (main player bypassed)";
      upmix71SetStatus(`HRTF: ${src}${backend}${cfg.enabled ? " · BRIR bypassed" : ""} · ${mode}/${cfg.profile}${warn}`);
      if (typeof updateSumSurroundInfo === "function") updateSumSurroundInfo();
    }

    function upmix71SyncEnableButtons() {
      const on = !!state.upmix71.enabled;
      const label = `Virtual Surround: ${on ? "ON" : "OFF"}`;
      const main = document.getElementById("upmix71EnableBtn");
      if (main) {
        main.textContent = label;
        main.className = `lg-btn w-full px-3 py-2 text-xs font-semibold ${on ? "lg-btn-emerald" : "text-slate-200"}`;
      }
      const live = document.getElementById("upmix71LiveToggleBtn");
      if (live) {
        live.textContent = label;
        live.classList.toggle("lg-btn-emerald", on);
        live.classList.toggle("text-slate-300", !on);
      }
    }

    function upmix71BuildChannelRows() {
      const tbodyL = document.getElementById("upmix71ChannelRowsL");
      const tbodyR = document.getElementById("upmix71ChannelRowsR");
      if (!tbodyL && !tbodyR) return;
      const azOpts = [];
      for (let a = -180; a < 180; a += 5) azOpts.push(a);
      const elOpts = [];
      for (let e = -60; e <= 60; e += 5) elOpts.push(e);
      const rowHtml = (id) => {
        // LFE (Enhanced only): gain/mute enabled by sync when active;
        // position fixed at center (uses the center pair). Exact: inert.
        const isLfe = id === "LFE";
        const disPos = isLfe ? "disabled" : "";
        const title = isLfe ? ' title="Enhanced only: 120 Hz lowpassed bass through the center pair. In true modes, muting falls back to upstream C+SUB."' : "";
        return `
        <tr class="border-b border-white/5" data-upmix71-row="${id}">
          <td class="py-1 pr-2 font-mono text-slate-100">${id === "FL" ? "L" : id === "FR" ? "R" : id}</td>
          <td class="py-1 pr-2"><button type="button" class="upmix71MuteBtn lg-btn px-2 py-0.5 text-[10px] font-mono" data-spk="${id}" aria-pressed="false" title="Mute ${id}">M</button></td>
          <td class="py-1 pr-2"><input id="upmix71Gain_${id}" type="number" step="0.5" min="-100" max="20" class="lg-input w-full min-w-0 px-1.5 py-1 text-right font-mono text-[11px]"${title} /></td>
          <td class="py-1 pr-2"><select id="upmix71El_${id}" class="lg-input w-full min-w-0 px-1.5 py-1 font-mono text-[11px]" ${disPos}>${elOpts.map((v) => `<option value="${v}">${v > 0 ? "+" : ""}${v}</option>`).join("")}</select></td>
          <td class="py-1"><select id="upmix71Az_${id}" class="lg-input w-full min-w-0 px-1.5 py-1 font-mono text-[11px]" ${disPos}>${azOpts.map((v) => `<option value="${v}">${v > 0 ? "+" : ""}${v}</option>`).join("")}</select></td>
        </tr>`;
      };
      // Symmetric split: left/center speakers left of the diagram, right beside it.
      if (tbodyL) tbodyL.innerHTML = ["FL", "C", "LFE", "SL", "RL"].map(rowHtml).join("");
      if (tbodyR) tbodyR.innerHTML = ["FR", "SR", "RR"].map(rowHtml).join("");
    }

    function upmix71BuildDiagram() {
      const host = document.getElementById("upmix71Diagram");
      if (!host) return;
      const cfg = state.upmix71;
      const cx = 110, cy = 110, r = 80;
      let svg = `<svg width="340" height="340" viewBox="0 0 220 220" style="width:100%;max-width:340px;height:auto">`;
      svg += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#475569" stroke-width="1.5"/>`;
      svg += `<ellipse cx="${cx}" cy="${cy}" rx="13" ry="17" fill="#94a3b8"/>`;
      for (const id of UPMIX71_SPEAKERS) {
        const ch = cfg.channels[id];
        const az = (Number(ch.azimuthDeg) || 0) * Math.PI / 180;
        const rr = id === "LFE" ? r - 30 : r;
        const x = cx + rr * Math.sin(az), y = cy - rr * Math.cos(az);
        const label = id === "FL" ? "L" : id === "FR" ? "R" : id;
        const lfeActive = cfg.profile !== "exact" && ["upmix71", "upmix51", "true51", "true71"].includes(upmix71ModeOf(cfg));
        const muted = ch.muted || (id === "LFE" && !lfeActive) || (cfg.layout === "5.1" && (id === "RL" || id === "RR"));
        svg += `<g opacity="${muted ? 0.35 : 1}"><rect x="${(x - 14).toFixed(1)}" y="${(y - 10).toFixed(1)}" width="28" height="20" rx="4" fill="#1e293b" stroke="#64748b"/><text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="middle" font-size="10" fill="#e2e8f0" font-family="monospace">${label}</text></g>`;
      }
      svg += `</svg>`;
      host.innerHTML = svg;
    }

    function upmix71RefreshPeaksAndMs() {
      const cfg = state.upmix71;
      const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      const fmt = (db) => `${db >= 0 ? "+" : ""}${db.toFixed(1)}`;
      // Displayed peaks include the current preamp (upstream semantics).
      const preampNow = computeUpmix71AutoPreampDb();
      setText("upmix71Peak20", fmt(computeUpmix71PeakDb("2.0") + preampNow));
      setText("upmix71Peak51", fmt(computeUpmix71PeakDb("5.1") + preampNow));
      setText("upmix71Peak71", fmt(computeUpmix71PeakDb("7.1") + preampNow));
      const rate = audioEngine.ctx?.sampleRate || state.sampleRate || 48000;
      setText("upmix71SideDelayMs", `${(cfg.sideDelaySamples * 1000 / rate).toFixed(2)} ms`);
      setText("upmix71RearDelayMs", `${(cfg.rearDelaySamples * 1000 / rate).toFixed(2)} ms`);
      if (cfg.autoPreampMode !== "off") {
        const autoDb = computeUpmix71AutoPreampDb();
        const inp = document.getElementById("upmix71PreampInput");
        if (inp && document.activeElement !== inp) inp.value = autoDb.toFixed(1);
      }
    }

    function syncUpmix71PanelFromState() {
      migrateUpmix71State();
      const cfg = state.upmix71;
      const setVal = (id, v) => { const el = document.getElementById(id); if (el && el.value !== String(v)) el.value = String(v); };
      setVal("upmix71LayoutSelect", cfg.mode);
      setVal("upmix71SourceSelect", cfg.source === "brir" ? "brir" : "hrir");
      const metaEl = document.getElementById("upmix71BrirMeta");
      if (metaEl) {
        const m = cfg.brirSetMeta;
        const hasData = typeof getUpmix71BrirSet === "function" && !!getUpmix71BrirSet();
        metaEl.textContent = m && hasData
          ? `Room set: ${m.spaceId} × ${m.listenerName} · ${m.taps} taps @${(m.fs / 1000).toFixed(1)} kHz`
          : m ? "Saved room set not loaded — regenerate below."
          : "No room set generated yet.";
      }
      setVal("upmix71MethodSelect", cfg.method);
      setVal("upmix71SideDelayInput", cfg.sideDelaySamples);
      setVal("upmix71RearDelayInput", cfg.rearDelaySamples);
      setVal("upmix71ProfileSelect", cfg.profile);
      setVal("upmix71FrontDirectInput", cfg.frontDirectDb || 0);
      const fdVal = document.getElementById("upmix71FrontDirectVal");
      if (fdVal) fdVal.textContent = `${(Number(cfg.frontDirectDb) || 0).toFixed(1)} dB`;
      const cdPull = Math.max(0, -Math.min(0, Number(cfg.centerDirectDb) || 0));
      setVal("upmix71CenterDirectInput", cdPull);
      const cdVal = document.getElementById("upmix71CenterDirectVal");
      if (cdVal) cdVal.textContent = `${cdPull.toFixed(1)} dB`;
      const cdInput = document.getElementById("upmix71CenterDirectInput");
      if (cdInput) cdInput.disabled = cfg.profile === "exact";
      const decChk = document.getElementById("upmix71DecorrelateCheck");
      if (decChk) decChk.checked = cfg.decorrelateTail !== false;
      const collChk = document.getElementById("upmix71CollapseCheck");
      if (collChk) collChk.checked = cfg.collapsePaths !== false;
      const effChk = document.getElementById("upmix71EfficientCheck");
      if (effChk) effChk.checked = !!cfg.efficientCore;
      setVal("upmix71LayoutPresetSelect", upmix71CurrentLayoutPresetName(cfg));
      setVal("upmix71AutoModeSelect", cfg.autoPreampMode === "off" ? "all" : cfg.autoPreampMode);
      if (cfg.autoPreampMode === "off") setVal("upmix71PreampInput", cfg.preampDb);
      const autoChk = document.getElementById("upmix71AutoPreampCheck");
      if (autoChk) autoChk.checked = cfg.autoPreampMode !== "off";
      const isUpmix = cfg.mode === "upmix71" || cfg.mode === "upmix51";
      for (const id of ["upmix71MethodSelect", "upmix71SideDelayInput", "upmix71RearDelayInput"]) {
        const el = document.getElementById(id);
        if (el) el.disabled = !isUpmix;
      }
      const autoModeSel = document.getElementById("upmix71AutoModeSelect");
      if (autoModeSel) autoModeSel.disabled = cfg.autoPreampMode === "off";
      for (const id of UPMIX71_SPEAKERS) {
        const ch = cfg.channels[id];
        setVal(`upmix71Gain_${id}`, ch.gainDb);
        setVal(`upmix71Az_${id}`, ch.azimuthDeg);
        setVal(`upmix71El_${id}`, ch.elevationDeg);
        const btn = document.querySelector(`.upmix71MuteBtn[data-spk="${id}"]`);
        if (btn) {
          btn.setAttribute("aria-pressed", ch.muted ? "true" : "false");
          btn.classList.toggle("lg-btn-rose", !!ch.muted);
        }
      }
      // LFE controls: enabled only in Enhanced + eligible modes.
      const lfeActive = cfg.profile !== "exact" && ["upmix71", "upmix51", "true51", "true71"].includes(upmix71ModeOf(cfg));
      const lfeGainEl = document.getElementById("upmix71Gain_LFE");
      if (lfeGainEl) lfeGainEl.disabled = !lfeActive;
      const lfeMuteBtn = document.querySelector('.upmix71MuteBtn[data-spk="LFE"]');
      if (lfeMuteBtn) lfeMuteBtn.disabled = !lfeActive;
      const lfeRow = document.querySelector('[data-upmix71-row="LFE"]');
      if (lfeRow) lfeRow.classList.toggle("opacity-50", !lfeActive);
      upmix71SyncEnableButtons();
      upmix71RefreshPeaksAndMs();
      upmix71BuildDiagram();
      upmix71RefreshStatus();
    }

    function upmix71ReadPanelToState() {
      migrateUpmix71State();
      const cfg = state.upmix71;
      const val = (id) => document.getElementById(id)?.value;
      let modeChanged = false;
      const newMode = val("upmix71LayoutSelect");
      if (newMode && UPMIX71_MODES.includes(newMode) && newMode !== cfg.mode) {
        cfg.mode = newMode;
        cfg.layout = upmix71LayoutOfMode(newMode);
        modeChanged = true;
      }
      let decorrelateChanged = false;
      const decChk = document.getElementById("upmix71DecorrelateCheck");
      if (decChk) {
        const nv = !!decChk.checked;
        if (nv !== (cfg.decorrelateTail !== false)) { cfg.decorrelateTail = nv; decorrelateChanged = true; }
      }
      let collapseChanged = false;
      const collChk = document.getElementById("upmix71CollapseCheck");
      if (collChk) {
        const nv = !!collChk.checked;
        if (nv !== (cfg.collapsePaths !== false)) { cfg.collapsePaths = nv; collapseChanged = true; }
      }
      let efficientChanged = false;
      const effChk = document.getElementById("upmix71EfficientCheck");
      if (effChk) {
        const nv = !!effChk.checked;
        if (nv !== !!cfg.efficientCore) { cfg.efficientCore = nv; efficientChanged = true; }
      }
      let frontDirectChanged = false;
      const fdRaw = val("upmix71FrontDirectInput");
      if (fdRaw !== undefined && fdRaw !== null && fdRaw !== "") {
        const newFd = Math.max(-12, Math.min(0, upmix71ClampNum(parseFloat(fdRaw), -12, 0, 0)));
        if (Math.abs(newFd - (Number(cfg.frontDirectDb) || 0)) > 1e-9) {
          cfg.frontDirectDb = newFd;
          frontDirectChanged = true;
        }
      }
      let centerDirectChanged = false;
      const cdRaw = val("upmix71CenterDirectInput");
      if (cdRaw !== undefined && cdRaw !== null && cdRaw !== "") {
        const pull = Math.max(0, Math.min(18, upmix71ClampNum(parseFloat(cdRaw), 0, 18, 0)));
        const newCd = pull === 0 ? 0 : -pull;
        if (Math.abs(newCd - (Number(cfg.centerDirectDb) || 0)) > 1e-9) {
          cfg.centerDirectDb = newCd;
          centerDirectChanged = true;
        }
      }
      let profileChanged = false;
      const newProfile = val("upmix71ProfileSelect");
      if (newProfile && (newProfile === "exact" || newProfile === "enhanced") && newProfile !== cfg.profile) {
        cfg.profile = newProfile;
        cfg.centerSymmetrize = newProfile === "enhanced";
        profileChanged = true;
      }
      if (val("upmix71MethodSelect")) cfg.method = val("upmix71MethodSelect");
      cfg.sideDelaySamples = Math.round(upmix71ClampNum(parseInt(val("upmix71SideDelayInput"), 10), 0, 512, 0));
      cfg.rearDelaySamples = Math.round(upmix71ClampNum(parseInt(val("upmix71RearDelayInput"), 10), 0, 512, 10));
      const autoChk = document.getElementById("upmix71AutoPreampCheck");
      const autoModeSel = val("upmix71AutoModeSelect");
      if (autoChk && !autoChk.checked) {
        cfg.autoPreampMode = "off";
      } else if (autoModeSel && ["all", "low", "mid"].includes(autoModeSel)) {
        cfg.autoPreampMode = autoModeSel;
      } else if (cfg.autoPreampMode === "off") {
        cfg.autoPreampMode = "all";
      }
      cfg.autoPreamp = cfg.autoPreampMode !== "off";
      if (cfg.autoPreampMode === "off") cfg.preampDb = upmix71ClampNum(parseFloat(val("upmix71PreampInput")), -100, 20, 0);
      let dirsChanged = false;
      for (const id of UPMIX71_SPEAKERS) {
        const ch = cfg.channels[id];
        ch.gainDb = upmix71ClampNum(parseFloat(val(`upmix71Gain_${id}`)), -100, 20, 0);
        const az = parseInt(val(`upmix71Az_${id}`), 10);
        const el = parseInt(val(`upmix71El_${id}`), 10);
        if (isFinite(az) && az !== ch.azimuthDeg) { ch.azimuthDeg = az; dirsChanged = true; }
        if (isFinite(el) && el !== ch.elevationDeg) { ch.elevationDeg = el; dirsChanged = true; }
      }
      return { layoutChanged: modeChanged, modeChanged, profileChanged, frontDirectChanged, centerDirectChanged, decorrelateChanged, collapseChanged, efficientChanged, dirsChanged };
    }

    // --- Multichannel file transport (true 5.1/7.1 + downmix modes) ---
    async function loadUpmix71McFile(file) {
      if (!file) return;
      try {
        ensureAudioContextInitialized();
        const ctx = audioEngine.ctx;
        const buf = await file.arrayBuffer();
        upmix71McBuffer = await ctx.decodeAudioData(buf.slice(0));
        const metaEl = document.getElementById("upmix71McMeta");
        if (metaEl) metaEl.textContent = `${file.name} · ${upmix71McBuffer.numberOfChannels}ch · ${upmix71McBuffer.sampleRate} Hz · ${(upmix71McBuffer.duration).toFixed(1)}s`;
        showToast(`Multichannel file loaded: ${upmix71McBuffer.numberOfChannels}ch`, "success");
      } catch (err) {
        showToast(`Multichannel decode failed: ${err.message || err}`, "error");
      }
      upmix71RefreshStatus();
    }
    async function playUpmix71Mc() {
      if (!upmix71IsMultichannelMode()) {
        showToast("Multichannel playback requires a 5.1/7.1/downmix mode (stereo modes use the main player).", "warn");
        return;
      }
      if (!upmix71McBuffer) { showToast("Load a multichannel file first.", "warn"); return; }
      if (!state.upmix71.enabled) {
        const ok = await setUpmix71Enabled(true);
        if (!ok) return;
      }
      stopUpmix71McTransport();
      const ctx = audioEngine.ctx;
      if (!ctx || !upmix71Stage) { showToast("Surround stage not ready.", "warn"); return; }
      const src = ctx.createBufferSource();
      src.buffer = upmix71McBuffer;
      src.loop = true;
      src.connect(upmix71Stage.input);
      src.start(0);
      upmix71McSourceNode = src;
      upmix71RefreshStatus();
    }

    function upmix71InitPanel() {
      const panel = document.getElementById("upmix71Panel");
      if (!panel) return;
      // Own full-width card in the analyze grid, right after the Advanced
      // Settings host (fills the horizontal row below graph+aside).
      const advHost = document.getElementById("ashAdvancedHost");
      const aside = document.getElementById("analyzeAside");
      if (advHost) advHost.after(panel);
      else if (aside && panel.parentElement !== aside) aside.appendChild(panel);
      upmix71BuildChannelRows();
      const onPanelEdit = (e) => {
        // Native <select> fires `input` before `change`; syncing from state
        // on that input would reset the select to the derived preset before
        // the change handler can read the user's pick (dropdown appears
        // stuck). Handle a fresh selection here — but ONLY when the event
        // came from the preset select itself. Intercepting every panel edit
        // would re-apply the preset (and toast/reset gains) whenever a gain
        // tweak makes the derived preset name diverge from the select value.
        const presetSel = document.getElementById("upmix71LayoutPresetSelect");
        const presetVal = presetSel?.value || "";
        if (e && e.target === presetSel && presetVal && presetVal !== upmix71CurrentLayoutPresetName(state.upmix71)) {
          applyUpmix71LayoutPreset(presetVal);
          return;
        }
        const { dirsChanged, modeChanged, profileChanged, frontDirectChanged, centerDirectChanged, decorrelateChanged, collapseChanged, efficientChanged } = upmix71ReadPanelToState();
        upmix71ApplyParamsLive();
        upmix71RefreshPeaksAndMs();
        upmix71BuildDiagram();
        syncUpmix71PanelFromState();
        if (modeChanged) {
          if (!upmix71IsMultichannelMode()) stopUpmix71McTransport();
          syncUpmix71Wiring();
          if (typeof recalculateAll === "function") recalculateAll();
        }
        if (profileChanged || frontDirectChanged || centerDirectChanged || decorrelateChanged) {
          upmix71IrCache = null;
          upmix71PathSpectra = null;
          upmix71AggCache = null;
          upmix71ScheduleHrirRefresh();
          if (typeof recalculateAll === "function") recalculateAll();
        }
        if ((collapseChanged || efficientChanged) && state.upmix71.enabled) {
          ensureUpmix71Stage().then(() => {
            syncUpmix71Wiring();
            upmix71RefreshStatus();
          }).catch((err) => console.warn("upmix71 stage rebuild failed:", err));
        }
        if (dirsChanged) {
          // BRIR sets bake directions at generation; HRIR mode refreshes live.
          if (state.upmix71.source === "brir") upmix71RefreshStatus();
          else upmix71ScheduleHrirRefresh();
        }
      };
      panel.addEventListener("input", onPanelEdit);
      panel.addEventListener("change", onPanelEdit);
      panel.addEventListener("click", (e) => {
        const btn = e.target.closest?.(".upmix71MuteBtn");
        if (!btn) return;
        const ch = state.upmix71.channels[btn.dataset.spk];
        if (!ch) return;
        ch.muted = !ch.muted;
        btn.setAttribute("aria-pressed", ch.muted ? "true" : "false");
        btn.classList.toggle("lg-btn-rose", ch.muted);
        upmix71ApplyParamsLive();
        upmix71RefreshPeaksAndMs();
        upmix71BuildDiagram();
      });
      document.getElementById("upmix71EnableBtn")?.addEventListener("click", () => { setUpmix71Enabled(!state.upmix71.enabled); });
      document.getElementById("upmix71McFileInput")?.addEventListener("change", (e) => {
        const f = e.target.files?.[0];
        if (f) loadUpmix71McFile(f);
        e.target.value = "";
      });
      document.getElementById("upmix71McPlayBtn")?.addEventListener("click", () => { playUpmix71Mc(); });
      document.getElementById("upmix71McStopBtn")?.addEventListener("click", () => { stopUpmix71McTransport(); upmix71RefreshStatus(); });
      document.getElementById("upmix71CalibrateBtn")?.addEventListener("click", () => { calibrateUpmix71Delays(); });
      document.getElementById("upmix71LayoutPresetSelect")?.addEventListener("change", (e) => {
        const name = e.target.value;
        if (name && name !== upmix71CurrentLayoutPresetName(state.upmix71)) applyUpmix71LayoutPreset(name);
      });
      document.getElementById("upmix71LiveToggleBtn")?.addEventListener("click", () => { setUpmix71Enabled(!state.upmix71.enabled); });
      document.getElementById("upmix71SourceSelect")?.addEventListener("change", async (e) => {
        state.upmix71.source = e.target.value === "brir" ? "brir" : "hrir";
        upmix71IrCache = null;
        if (state.upmix71.source === "brir" && typeof getUpmix71BrirSet === "function" && !getUpmix71BrirSet()) {
          const ok = typeof restoreUpmix71BrirSet === "function" ? await restoreUpmix71BrirSet() : false;
          if (!ok) showToast("No room BRIR set available — generate one below or switch back to HRIR.", "warn");
          else if (typeof refreshUpmix71SurroundGraph === "function") refreshUpmix71SurroundGraph();
        }
        if (state.upmix71.enabled) {
          const built = await ensureUpmix71Stage().catch(() => null);
          if (!built) {
            state.upmix71.enabled = false;
            showToast("Surround data not prepared for this source yet — see status line.", "warn");
          }
          syncUpmix71Wiring();
          upmix71SyncEnableButtons();
        }
        syncUpmix71PanelFromState();
      });
      document.getElementById("upmix71GenerateBtn")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        const genWrap = document.getElementById("upmix71GenProgressWrap");
        const genBar = document.getElementById("upmix71GenProgressBar");
        const genPct = document.getElementById("upmix71GenProgressPct");
        const genLabel = document.getElementById("upmix71GenProgressLabel");
        genWrap?.classList.remove("hidden");
        let lastStatus = "Generating room BRIR set…";
        const genPoll = setInterval(() => {
          // Single-pass synthesis: synth stages map to 0-92%, capture tail 8%.
          const synthBar = document.getElementById("ashSynthProgressBar");
          const frac = synthBar ? Math.max(0, Math.min(1, (parseFloat(synthBar.style.width) || 0) / 100)) : 0;
          const overall = Math.round(frac * 92);
          if (genBar) genBar.style.width = `${overall}%`;
          if (genPct) genPct.textContent = `${overall}%`;
          if (genLabel) genLabel.textContent = lastStatus;
        }, 150);
        try {
          if (typeof generateUpmix71BrirSet !== "function") throw new Error("synthesis module (js/upmix71-synth.js) not loaded");
          upmix71SetStatus("Generating room BRIR set…");
          await generateUpmix71BrirSet((t) => { lastStatus = t; upmix71SetStatus(t); });
          upmix71IrCache = null;
          syncUpmix71PanelFromState();
          if (state.upmix71.enabled) {
            await ensureUpmix71Stage().catch(() => null);
            if (typeof recalculateAll === "function") recalculateAll();
            syncUpmix71Wiring();
          }
          showToast("Virtual Surround room BRIR set ready.", "success");
        } catch (err) {
          console.warn("upmix71 BRIR generation failed:", err);
          showToast(`7.1 BRIR generation failed: ${err.message || err}`, "error");
          upmix71RefreshStatus();
        } finally {
          clearInterval(genPoll);
          genWrap?.classList.add("hidden");
          if (genBar) genBar.style.width = "0%";
          btn.disabled = false;
          syncUpmix71PanelFromState();
        }
      });
      document.getElementById("upmix71ResetBtn")?.addEventListener("click", async () => {
        const wasEnabled = state.upmix71.enabled;
        const prevSource = state.upmix71.source;
        const prevMeta = state.upmix71.brirSetMeta;
        state.upmix71 = {
          enabled: wasEnabled, source: prevSource, brirSetMeta: prevMeta,
          mode: "upmix71", layout: "7.1", profile: "enhanced", centerSymmetrize: true, method: "B",
          sideDelaySamples: 0, rearDelaySamples: 10,
          autoPreamp: true, autoPreampMode: "all", preampDb: 0, frontDirectDb: 0, centerDirectDb: 0, decorrelateTail: true,
          efficientCore: false, collapsePaths: true, calibDelays: [0, 0, 0, 0, 0, 0, 0, 0], _migratedV2: true,
          channels: JSON.parse(JSON.stringify(UPMIX71_DEFAULTS))
        };
        upmix71IrCache = null;
        upmix71PathSpectra = null;
        upmix71AggCache = null;
        syncUpmix71PanelFromState();
        if (wasEnabled) {
          const built = await ensureUpmix71Stage().catch(() => null);
          if (!built) {
            state.upmix71.enabled = false;
            upmix71SyncEnableButtons();
            showToast("Surround data not prepared yet — see status line.", "warn");
          } else {
            upmix71ApplyParamsLive();
            upmix71ScheduleHrirRefresh();
          }
          if (typeof recalculateAll === "function") recalculateAll();
          syncUpmix71Wiring();
        }
        showToast("Virtual Surround reset to reference defaults.", "success");
      });
      // Listener changes in the ASH studio invalidate cached HRTF directions.
      for (const id of ["ashListenerSelect", "ashDatasetSelect", "ashListenerTypeSelect"]) {
        document.getElementById(id)?.addEventListener("change", () => {
          upmix71FloatCache = null;
          if (state.upmix71.enabled) upmix71ScheduleHrirRefresh();
          upmix71RefreshStatus();
        });
      }
      document.getElementById("ashUserSofaInput")?.addEventListener("change", () => {
        upmix71FloatCache = null;
        if (state.upmix71.enabled) upmix71ScheduleHrirRefresh();
      });
      syncUpmix71PanelFromState();
      // Status line follows ASH listener loads (no event exists for fetch
      // completion). Also retries the BRIR-set restore: at boot, js/upmix71-synth.js's
      // restore runs before js/undo-redo.js's async history restore sets brirSetMeta.
      setInterval(async () => {
        if (!document.getElementById("upmix71Panel")) return;
        if (document.hidden) return; // status/retry/reconciler work is pointless off-screen
        // Cold idle (nothing enabled, no listener/BRIR set/HRIR grid/stage):
        // every branch below is a no-op, so skip the wake-up entirely.
        if (!state.upmix71.enabled && !state.upmix71.brirSetMeta && !upmix71GridWanted
          && !ashState.loadedListenerSofa && !upmix71TestHrirs && !upmix71Stage && !upmix71Wired) return;
        upmix71RefreshStatus();
        const cfg = state.upmix71;
        // Background-prep the HRIR grid once a listener is loaded and the
        // ASH studio is idle — toggling never builds (see builder comment).
        if (!upmix71TestHrirs && !upmix71GridBuildPromise && ashState.loadedListenerSofa
          && (cfg.enabled || upmix71GridWanted)
          && !getUpmix71GridIfReady() && !upmix71StudioSynthRunning()) {
          buildUpmix71GridBackground().then((grid) => {
            if (grid && cfg.enabled && cfg.source === "hrir") upmix71ScheduleHrirRefresh();
            upmix71RefreshStatus();
          }).catch(() => {});
        }
        if (cfg.enabled && cfg.brirSetMeta && typeof getUpmix71BrirSet === "function" && !getUpmix71BrirSet()
          && typeof restoreUpmix71BrirSet === "function") {
          const ok = await restoreUpmix71BrirSet();
          if (ok) {
            syncUpmix71PanelFromState();
            refreshUpmix71SurroundGraph();
          }
        }
        // Activation reconciler: restored enabled=true (refresh/undo) must
        // build + wire the audio stage without a manual toggle — covers
        // the cases where the set was already present at boot (branch
        // above skipped) or the ctx appeared after the restore tick.
        if (cfg.enabled && audioEngine.ctx
            && (!upmix71Stage || upmix71Stage.ctx !== audioEngine.ctx || !upmix71Wired)) {
          ensureUpmix71StageAndWire();
        }
      }, 2000);
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", upmix71InitPanel);
    } else {
      upmix71InitPanel();
    }

    // Estimator core warms on first panel intent (pointerdown/focusin on
    // the panel), not at boot — idle heap stays free of the instance for
    // users who never open Virtual Surround. Failures stay silent and
    // leave the JS peak path in charge.
    try {
      const panel = document.getElementById("upmix71Panel");
      const warm = () => { try { ensureUpmix71Core(); } catch (_) {} };
      panel?.addEventListener("pointerdown", warm, { once: true, passive: true });
      panel?.addEventListener("focusin", warm, { once: true });
    } catch (_) {}

    // Test/debug hooks (window.__forceWebAudioEngine precedent).
    window.__upmix71 = {
      signedToAshAzimuth: upmix71SignedToAshAzimuth,
      peakDb: computeUpmix71PeakDb,
      ensureCore: ensureUpmix71Core,
      coreReady: () => !!upmix71CoreEx,
      computeMatrix: computeUpmix71Matrix,
      computeRouting: computeUpmix71Routing,
      routingInfo() {
        const r = computeUpmix71Routing(state.upmix71);
        return { mode: r.mode, matrix: Array.from(r.matrix), gains: Array.from(r.gains), delays: Array.from(r.delays), preampDb: computeUpmix71AutoPreampDb(), params: Array.from(computeUpmix71Params(audioEngine.ctx?.sampleRate || 48000, 256)) };
      },
      splitSurroundPreset,
      symmetrizeCenter: symmetrizeCenterPairInFloats,
      measureDirectWindow,
      measureTailBoundary,
      applyTailDecorrelationSegs,
      blendNeighborPair,
      applyFrontDirectAttenuationSegs,
      applyCenterDirectAttenuationSegs,
      computeCollapsedRender,
      getStageRenderData,
      computeCalibTrims: computeUpmix71CalibTrims,
      calibrateDelays: calibrateUpmix71Delays,
      applyLayoutPreset: applyUpmix71LayoutPreset,
      layoutPresets: UPMIX71_LAYOUT_PRESETS,
      frontDirectInfo() {
        const set = upmix71IrCache || (typeof getUpmix71BrirSet === "function" ? getUpmix71BrirSet() : null);
        if (!set || !set.floats) return null;
        const fs = set.rate || set.fs || 48000;
        const searchN = Math.max(32, Math.min(set.taps, Math.round(0.010 * fs)));
        const out = {};
        for (let s = 0; s < 3; s++) {
          for (let ear = 0; ear < 2; ear++) {
            const p = s * 2 + ear;
            const seg = set.floats.subarray(p * set.taps, (p + 1) * set.taps);
            const win = measureDirectWindow(Float64Array.from(seg, (v) => Math.abs(v)), searchN);
            let ew = 0, et = 0;
            for (let i = 0; i < seg.length; i++) { et += seg[i] * seg[i]; if (i >= win.lo && i <= win.hi) ew += seg[i] * seg[i]; }
            out[p] = { peak: win.peak, lo: win.lo, hi: win.hi, directEnergyRatio: et > 0 ? ew / et : 0 };
          }
        }
        return out;
      },
      diagnoseCenter() {
        const cfg = state.upmix71;
        const out = { mode: upmix71ModeOf(cfg), profile: cfg.profile, speakers: {} };
        const sofa = ashState.loadedListenerSofa;
        for (const id of UPMIX71_SPEAKERS) {
          const ch = cfg.channels[id];
          const azN = upmix71SignedToAshAzimuth(ch.azimuthDeg);
          const rec = { requestedAz: azN, requestedEl: ch.elevationDeg, sector7: (() => { try { return ashRoomSectorIdx(azN, 7); } catch (_) { return null; } })() };
          if (sofa && typeof sofaFindNearestDirectionAsh === "function" && sofa.sourcePositions) {
            try {
              const idx = sofaFindNearestDirectionAsh(sofa.sourcePositions, sofa.nMeasurements, azN, ch.elevationDeg, null);
              rec.nearestIdx = idx;
              rec.nearestAz = sofa.sourcePositions[idx * 3];
              rec.nearestEl = sofa.sourcePositions[idx * 3 + 1];
            } catch (_) {}
          }
          out.speakers[id] = rec;
        }
        const set = typeof getUpmix71BrirSet === "function" ? getUpmix71BrirSet() : null;
        if (set) {
          out.paths = {};
          for (let p = 0; p < 16; p++) {
            const seg = set.floats.subarray(p * set.taps, (p + 1) * set.taps);
            let e = 0, pk = 0, pi = -1;
            for (let i = 0; i < seg.length; i++) { const v = seg[i]; e += v * v; const a = Math.abs(v); if (a > pk) { pk = a; pi = i; } }
            out.paths[p] = { energyDb: e > 0 ? 10 * Math.log10(e) : -120, peakTap: pi, peak: pk };
          }
        }
        return out;
      },
      computeParams: computeUpmix71Params,
      buildMirrorStage: buildUpmix71MirrorStage,
      buildWasmStage: buildUpmix71WasmStage,
      buffersFromFloats: upmix71BuffersFromFloats,
      setTestHrirs(floats44100) {
        upmix71TestHrirs = floats44100 instanceof Float32Array ? floats44100 : Float32Array.from(floats44100);
        upmix71FloatCache = null;
        upmix71IrCache = null;
      },
      setTestBrirSet(floats, fs) {
        if (typeof setUpmix71BrirSetData === "function") setUpmix71BrirSetData(floats, fs || 48000);
        upmix71IrCache = null;
      },
      enable: setUpmix71Enabled,
      setPrepBlocked(v) { upmix71PrepBlocked = !!v; },
      aggregateInfo() {
        const agg = (() => { try { return computeUpmix71AggregateSpectra(); } catch (_) { return null; } })();
        return agg ? { available: true, normSq: agg.normSq, mode: state.brirSumMode } : { available: false };
      },
      stageInfo() {
        return upmix71Stage
          ? {
              backend: upmix71Stage.backend,
              variant: upmix71Stage.variant || null,
              partition: upmix71Stage.partition || null,
              collapsed: !!upmix71Stage.collapsed,
              wired: upmix71Wired,
              taps: upmix71Stage.taps || null,
              key: upmix71Stage.key || null
            }
          : null;
      }
    };
