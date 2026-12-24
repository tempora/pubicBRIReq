    /**
     * ============================================================================
     * 12. REAL-TIME WEB AUDIO PLAYER & EFFETUNE + 4CH TRUE-STEREO BRIR DSP ENGINE
     * ============================================================================
     */
    const audioEngine = {
      ctx: null,
      mediaSource: null,
      dspInputBus: null,
      dryBypassGain: null,
      dspMasterGain: null,
      outputGainNode: null,
      limiterNode: null,
      meterSplitter: null,
      analyserL: null,
      analyserR: null,
      fftAnalyser: null,
      fftBinsBuf: null,
      meterTimeBufL: null,
      meterTimeBufR: null,
      activeBranch: null,
      activePatch: null,
      engineInfo: null,
      meterTapConnected: false,
      ctxPrefsApplied: null,
      liveBrirWetGain: null,
      liveBrirDryGain: null,
      brirBufferCacheKey: "",
      brirBufferCache: null,
      dspActive: true,
      limiterEnabled: false,
      outputGainDb: 0.0,
      muted: false,
      clipped: false,
      tracks: [],
      activeTrackIdx: -1,
      objectUrl: null,
      trackLoaded: false,
      rebuildTimer: null,
      rebuildSeq: 0,
      meterRafId: null,
      spectrumRafId: null,
      isScrubbing: false
    };

    const audioEl = document.getElementById("dspAudioElement");

    function formatTimeMMSS(sec) {
      if (!isFinite(sec) || sec < 0) return "00:00";
      const total = Math.floor(sec);
      const mins = Math.floor(total / 60);
      const secs = total % 60;
      return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }

    // FFT tap is only analyzed while the Analyze tab (graph) is visible.
    // Off-tab, disconnect it so the 8192-pt analyser stops consuming the
    // audio render thread; the meter loop re-syncs this on tab changes.
    function syncFftTap() {
      const ae = audioEngine;
      if (!ae.ctx || !ae.fftAnalyser || !ae.outputGainNode) return;
      const want = (window.__uiActiveTab || "analyze") === "analyze"
        && !!(typeof state !== "undefined" && state.visibleCurves && state.visibleCurves.liveFft);
      if (want && !ae.fftTapConnected) {
        const finalOut = ae.limiterEnabled ? ae.limiterNode : ae.outputGainNode;
        try { finalOut.connect(ae.fftAnalyser); ae.fftTapConnected = true; } catch (_) {}
      } else if (!want && ae.fftTapConnected) {
        try { ae.outputGainNode.disconnect(ae.fftAnalyser); } catch (_) {}
        try { ae.limiterNode.disconnect(ae.fftAnalyser); } catch (_) {}
        ae.fftTapConnected = false;
      }
    }

    // Peak-meter analysers only feed Analyze/Live readouts. On the MUSHRA
    // tab (no meters visible) disconnect them so they cost no render work;
    // the meter loop and tab switches re-sync this (like syncFftTap).
    function syncMeterTap() {
      const ae = audioEngine;
      if (!ae.ctx || !ae.meterSplitter || !ae.analyserL || !ae.analyserR) return;
      // Paused/idle: no meter loop is running, so keep the peak analysers
      // disconnected instead of capturing every quantum for nobody. The
      // meter loop's first tick after play/live-start re-syncs this before
      // reading (passive tap: audio path itself is unaffected).
      const playingNow = (typeof isLiveInputActive === "function" && isLiveInputActive())
        || (typeof audioEl !== "undefined" && !audioEl.paused && !audioEl.ended && ae.trackLoaded);
      const want = (window.__uiActiveTab || "analyze") !== "mushra" && playingNow;
      if (want && !ae.meterTapConnected) {
        try { ae.meterSplitter.connect(ae.analyserL, 0); } catch (_) {}
        try { ae.meterSplitter.connect(ae.analyserR, 1); } catch (_) {}
        ae.meterTapConnected = true;
      } else if (!want && ae.meterTapConnected) {
        try { ae.meterSplitter.disconnect(ae.analyserL); } catch (_) {}
        try { ae.meterSplitter.disconnect(ae.analyserR); } catch (_) {}
        ae.meterTapConnected = false;
      }
    }

    function wireOutputStage() {
      if (!audioEngine.ctx || !audioEngine.outputGainNode) return;
      const ctx = audioEngine.ctx;
      try { audioEngine.outputGainNode.disconnect(); } catch (_) {}
      try { audioEngine.limiterNode.disconnect(); } catch (_) {}
      audioEngine.fftTapConnected = false;

      const finalOut = audioEngine.limiterEnabled ? audioEngine.limiterNode : audioEngine.outputGainNode;
      if (audioEngine.limiterEnabled) {
        audioEngine.outputGainNode.connect(audioEngine.limiterNode);
      }
      finalOut.connect(ctx.destination);
      finalOut.connect(audioEngine.meterSplitter);
      syncFftTap();
    }

    // Live-routing latency prefs (persisted via pubic.settings.v1 controls,
    // written by js/undo-redo.js). Read directly from localStorage because this module
    // loads before js/undo-redo.js. Applied only at the single context creation below;
    // changing them takes effect on reload (the <audio> element is permanently
    // bound to the first context via createMediaElementSource).
    function readLiveCtxPrefs() {
      const dflt = { sampleRate: 48000, latencyHint: "interactive" };
      try {
        const raw = localStorage.getItem("pubic.settings.v1");
        if (!raw) return dflt;
        const controls = JSON.parse(raw)?.controls || {};
        const sr = parseInt(controls.liveCtxSampleRateSelect?.v, 10);
        const lh = String(controls.liveLatencyHintSelect?.v || "");
        return {
          sampleRate: [44100, 48000, 96000].includes(sr) ? sr : dflt.sampleRate,
          latencyHint: ["interactive", "playback", "balanced", "default"].includes(lh) ? lh : dflt.latencyHint
        };
      } catch (_) { return dflt; }
    }

    function ensureAudioContextInitialized() {
      if (audioEngine.ctx) {
        // No blind resume here: live-path resumes go through the js/live-routing.js
        // recovery coordinator (serialized + verified); file-play callers
        // (js/audio-controls.js) resume explicitly on user gesture.
        return audioEngine.ctx;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctxPrefs = readLiveCtxPrefs();
      let ctx;
      try {
        ctx = new AudioCtx({ sampleRate: ctxPrefs.sampleRate, latencyHint: ctxPrefs.latencyHint });
      } catch (_) {
        try { ctx = new AudioCtx({ latencyHint: ctxPrefs.latencyHint }); }
        catch (_) { ctx = new AudioCtx(); }
      }
      audioEngine.ctx = ctx;
      audioEngine.ctxPrefsApplied = { sampleRate: ctx.sampleRate, latencyHint: ctxPrefs.latencyHint };

      try {
        audioEngine.mediaSource = ctx.createMediaElementSource(audioEl);
      } catch (_) {
        // Recovery path: the <audio> element is already bound to a previous
        // (now-closed) context and cannot be re-bound. Keep file playback
        // unavailable but allow DSP/live routing to function.
        const dummy = ctx.createGain();
        dummy.gain.value = 0;
        audioEngine.mediaSource = dummy;
        audioEngine.mediaSourceIsDummy = true;
      }
      audioEngine.dspInputBus = ctx.createGain();
      audioEngine.dryBypassGain = ctx.createGain();
      audioEngine.dspMasterGain = ctx.createGain();
      audioEngine.outputGainNode = ctx.createGain();

      audioEngine.limiterNode = ctx.createDynamicsCompressor();
      audioEngine.limiterNode.threshold.value = -0.5;
      audioEngine.limiterNode.knee.value = 0.0;
      audioEngine.limiterNode.ratio.value = 20.0;
      audioEngine.limiterNode.attack.value = 0.001;
      audioEngine.limiterNode.release.value = 0.06;

      audioEngine.meterSplitter = ctx.createChannelSplitter(2);
      audioEngine.analyserL = ctx.createAnalyser();
      audioEngine.analyserR = ctx.createAnalyser();
      audioEngine.analyserL.fftSize = 1024;
      audioEngine.analyserR.fftSize = 1024;
      audioEngine.meterTimeBufL = new Float32Array(audioEngine.analyserL.fftSize);
      audioEngine.meterTimeBufR = new Float32Array(audioEngine.analyserR.fftSize);
      audioEngine.meterSplitter.connect(audioEngine.analyserL, 0);
      audioEngine.meterSplitter.connect(audioEngine.analyserR, 1);
      audioEngine.meterTapConnected = true;

      audioEngine.fftAnalyser = ctx.createAnalyser();
      audioEngine.fftAnalyser.fftSize = 8192;
      audioEngine.fftBinsBuf = new Float32Array(audioEngine.fftAnalyser.frequencyBinCount);

      audioEngine.dryBypassGain.gain.value = audioEngine.dspActive ? 0.0 : 1.0;
      audioEngine.dspMasterGain.gain.value = audioEngine.dspActive ? 1.0 : 0.0;
      audioEngine.outputGainNode.gain.value = audioEngine.muted ? 0.0 : Math.pow(10.0, audioEngine.outputGainDb / 20.0);

      audioEngine.mediaSource.connect(audioEngine.dryBypassGain);
      audioEngine.mediaSource.connect(audioEngine.dspInputBus);
      audioEngine.dryBypassGain.connect(audioEngine.outputGainNode);
      audioEngine.dspMasterGain.connect(audioEngine.outputGainNode);

      wireOutputStage();

      document.getElementById("audioCtxRateBadge").textContent = `AudioCtx: ${(ctx.sampleRate / 1000).toFixed(1)} kHz`;
      startAudioMeterLoop();
      rebuildAudioDspChain();
      return ctx;
    }

    // Last-resort wedge recovery: close the wedged context and build a fresh
    // one. Media-element file playback cannot be rebound (browser limitation),
    // so this is only safe when no file playback is active; caller must
    // reattach live stream / sink / playback state after.
    async function recreateAudioEngineContext() {
      const old = audioEngine.ctx;
      try { if (audioEngine.activeBranch?.dispose) audioEngine.activeBranch.dispose(); } catch (_) {}
      if (old) {
        try {
          if (old.state !== "closed") {
            // Bounded: a wedged renderer must not stall recreation forever.
            await Promise.race([old.close(), new Promise((r) => setTimeout(r, 3000))]);
          }
        } catch (_) {}
      }
      audioEngine.ctx = null;
      audioEngine.mediaSource = null;
      audioEngine.dspInputBus = null;
      audioEngine.dryBypassGain = null;
      audioEngine.dspMasterGain = null;
      audioEngine.outputGainNode = null;
      audioEngine.limiterNode = null;
      audioEngine.meterSplitter = null;
      audioEngine.analyserL = null;
      audioEngine.analyserR = null;
      audioEngine.fftAnalyser = null;
      audioEngine.fftBinsBuf = null;
      audioEngine.meterTimeBufL = null;
      audioEngine.meterTimeBufR = null;
      audioEngine.activeBranch = null;
      audioEngine.activePatch = null;
      audioEngine.engineInfo = null;
      audioEngine.meterTapConnected = false;
      audioEngine.fftTapConnected = false;
      audioEngine.ctxPrefsApplied = null;
      audioEngine.brirBufferCacheKey = "";
      audioEngine.brirBufferCache = null;
      audioEngine.brirOverrideCache = null;
      audioEngine.liveBrirWetGain = null;
      audioEngine.liveBrirDryGain = null;
      audioEngine.mediaSourceIsDummy = false;
      // Reset meter loop id so startAudioMeterLoop() can restart it.
      if (audioEngine.meterRafId) {
        try { clearTimeout(audioEngine.meterRafId); } catch (_) {}
        audioEngine.meterRafId = null;
      }
      return ensureAudioContextInitialized();
    }

    function computeLiveBrirGains(irStage) {
      // Upstream EffeTune kernel mix: dry = DryEnable ? 10^(dl/20) : 0
      // (dl <= -96 also mutes), wet = 10^(dw/20). When an IR Reverb stage is
      // present in the loaded preset these parameters are authoritative;
      // without a stage the internal dwPercent (100) applies.
      if (irStage) {
        const p = irStage.parameters || {};
        const dwDb = typeof p.dw === "number" ? Math.max(-96, Math.min(12, p.dw)) : -15;
        const dlDb = typeof p.dl === "number" ? Math.max(-96, Math.min(12, p.dl)) : 0;
        const dryEnabled = typeof p.de === "boolean" ? p.de : true;
        return {
          dry: !dryEnabled || dlDb <= -96 ? 0.0 : Math.pow(10.0, dlDb / 20.0),
          wet: dwDb <= -96 ? 0.0 : Math.pow(10.0, dwDb / 20.0)
        };
      }
      const wetFrac = Math.max(0, Math.min(1, state.dwPercent / 100.0));
      return { dry: 1.0 - wetFrac, wet: wetFrac };
    }

    function updateLiveBrirWetDry() {
      if (!audioEngine.ctx || (!audioEngine.liveBrirWetGain && !audioEngine.liveBrirDryGain)) return;
      const irStage = state.preset?.pipeline?.find((s) => s.name === "IR Reverb");
      const { dry, wet } = computeLiveBrirGains(irStage);
      const now = audioEngine.ctx.currentTime;
      // Dry-only branches (wet==0) have no wet gain; patch whichever exists.
      // Callers that raise dw from 0 must rebuild to recreate convolvers.
      if (audioEngine.liveBrirDryGain) audioEngine.liveBrirDryGain.gain.setTargetAtTime(dry, now, 0.012);
      if (audioEngine.liveBrirWetGain) audioEngine.liveBrirWetGain.gain.setTargetAtTime(wet, now, 0.012);
    }

    // Clickless patch of a retained branch AudioParam (continuous
    // Clickless patch of a retained branch AudioParam (continuous
    // controls). Returns false when the param is unavailable, so callers
    // can fall back to a state write + throttled rebuild.
    function patchAudioParam(param, linearValue) {
      if (!audioEngine.ctx || !param || !isFinite(linearValue)) return false;
      param.setTargetAtTime(Math.max(0, linearValue), audioEngine.ctx.currentTime, 0.01);
      return true;
    }

    async function rebuildAudioDspChain() {
      if (!audioEngine.ctx) return;
      const seq = ++audioEngine.rebuildSeq;
      const ctx = audioEngine.ctx;

      const mushraOverride =
        typeof mushraState !== "undefined" && mushraState.active && mushraState.auditionKey
          ? getMushraAuditionPreset()
          : null;
      const mushraBrirDesc =
        mushraOverride && typeof getMushraAuditionBrir === "function"
          ? getMushraAuditionBrir()
          : null;
      // Virtual Surround (js/upmix71.js): post-stage replaces the BRIR wet path.
      // Upstream E-APO order: pre-stage (commuting stages only) -> upmix ->
      // BRIR sum -> correction (relocated stages + APO overlay, HpCF spot).
      const upmix71On = typeof isUpmix71ActiveForRebuild === "function" && isUpmix71ActiveForRebuild();
      let upmixPreset = null;
      if (upmix71On && typeof splitSurroundPreset === "function") {
        const split = splitSurroundPreset(mushraOverride || state.preset);
        upmixPreset = split.prePreset;
        upmix71PostSpec = {
          stages: split.postStages,
          apo: state.apoOverlay && state.apoOverlay.enabled ? JSON.parse(JSON.stringify(state.apoOverlay)) : null
        };
      } else if (upmix71On && typeof sanitizePresetForUpmix71 === "function") {
        upmixPreset = sanitizePresetForUpmix71(mushraOverride || state.preset);
        upmix71PostSpec = null;
      } else {
        try { upmix71PostSpec = null; } catch (_) {}
      }

      if (seq !== audioEngine.rebuildSeq) return;
      const mushraMatchDb =
        mushraOverride && typeof getMushraAuditionGainDb === "function"
          ? getMushraAuditionGainDb()
          : 0.0;
      // Realtime engine: briq WASM worklet, mandatory (owner decision
      // 2026-12-24; the WebAudio mirror branch was deleted). On build
      // failure the previous branch keeps playing untouched (no cut)
      // and the error is surfaced via engineInfo + summaries.
      let nextBranch = null;
      // Param-only fast path: patch the active worklet node in place.
      if (!mushraOverride && !upmix71On && typeof tryPatchWorkletBranch === "function") {
        let patched = false;
        try { patched = await tryPatchWorkletBranch(ctx); } catch (_) { patched = false; }
        if (patched && seq === audioEngine.rebuildSeq) {
          document.getElementById("audioDspChainSummary").textContent = audioEngine.activeBranch.summaryText;
          const liveSummaryEl = document.getElementById("liveDspChainSummary");
          if (liveSummaryEl) liveSummaryEl.textContent = audioEngine.activeBranch.summaryText;
          return;
        }
      }
      const wkSource = (mushraOverride && mushraBrirDesc?.channels)
        ? {
            channels: mushraBrirDesc.channels,
            srcFs: mushraBrirDesc.fs,
            presetObj: mushraOverride,
            cacheId: `mushra:${mushraState.stimulusSetId || 0}:${mushraBrirDesc.id}`
          }
        : null;
      try {
        nextBranch = await tryBuildWorkletBranch(ctx, mushraOverride || upmixPreset, wkSource, { bypassBrir: upmix71On, skipApo: upmix71On, matchGainDb: mushraMatchDb });
      } catch (err) {
        if (seq !== audioEngine.rebuildSeq) return;
        const reason = String(err?.message || err).slice(0, 120);
        audioEngine.engineInfo = { kind: "error", version: "briq 1.0.0", reason };
        const msg = `DSP error (briq): ${reason}${audioEngine.activeBranch ? " — previous chain kept" : ""}`;
        console.warn(msg);
        showToast(msg, "error", "dspErrorToast");
        for (const id of ["audioDspChainSummary", "liveDspChainSummary"]) {
          const el = document.getElementById(id);
          if (el) el.textContent = msg;
        }
        return;
      }
      if (seq !== audioEngine.rebuildSeq) {
        if (nextBranch?.workletNode) { try { nextBranch.workletNode.close(); } catch (_) {} }
        return;
      }
      audioEngine.dspInputBus.connect(nextBranch.input);
      nextBranch.output.connect(audioEngine.dspMasterGain);

      const now = ctx.currentTime;
      const fadeSec = 0.025;
      nextBranch.output.gain.setValueAtTime(0.0, now);
      nextBranch.output.gain.linearRampToValueAtTime(1.0, now + fadeSec);

      const prevBranch = audioEngine.activeBranch;
      if (prevBranch) {
        try {
          prevBranch.output.gain.cancelScheduledValues(now);
          prevBranch.output.gain.setValueAtTime(prevBranch.output.gain.value, now);
          prevBranch.output.gain.linearRampToValueAtTime(0.0, now + fadeSec);
        } catch (_) {}
        setTimeout(() => {
          try { audioEngine.dspInputBus.disconnect(prevBranch.input); } catch (_) {}
          for (const n of prevBranch.nodes) {
            try { n.disconnect(); } catch (_) {}
          }
          if (prevBranch.workletNode) { try { prevBranch.workletNode.close(); } catch (_) {} }
        }, 60);
      }

      audioEngine.activeBranch = nextBranch;
      audioEngine.activePatch = nextBranch.patch || null;
      audioEngine.liveBrirWetGain = nextBranch.liveWetGain;
      audioEngine.liveBrirDryGain = nextBranch.liveDryGain;
      document.getElementById("audioDspChainSummary").textContent = nextBranch.summaryText;
      const liveSummaryEl = document.getElementById("liveDspChainSummary");
      if (liveSummaryEl) liveSummaryEl.textContent = nextBranch.summaryText;
      // Virtual-7.1 post-stage wiring (js/upmix71.js; no-op when inactive).
      if (typeof syncUpmix71Wiring === "function") {
        try { syncUpmix71Wiring(); } catch (_) {}
      }
      // Restored enabled=true after refresh: syncUpmix71Wiring alone is a
      // no-op until a stage exists — build + wire it (guarded, async).
      if (typeof ensureUpmix71StageAndWire === "function") {
        try { ensureUpmix71StageAndWire(); } catch (_) {}
      }
    }

    function scheduleAudioDspUpdate() {
      if (!audioEngine.ctx) return;
      if (audioEngine.rebuildTimer) clearTimeout(audioEngine.rebuildTimer);
      audioEngine.rebuildTimer = setTimeout(() => {
        audioEngine.rebuildTimer = null;
        rebuildAudioDspChain();
      }, 45);
    }

    // +3 dB/oct around 1 kHz, so a -3 dB/oct (pink) signal reads flat.
    const SPECTRUM_TILT_DB = freqGrid.map((f) => 3 * Math.log2(f / 1000));
    const SPECTRUM_SMOOTHING_MS = 80;
    const SPECTRUM_FALL_DB_PER_S = 70;

    function startSpectrumLoop() {
      if (audioEngine.spectrumRafId) return;
      let last = performance.now();
      const frame = (ts) => {
        audioEngine.spectrumRafId = null;
        const analyser = audioEngine.fftAnalyser;
        if (!analyser || !state.visibleCurves.liveFft || (window.__uiActiveTab || "analyze") !== "analyze") {
          state.liveFftActive = false;
          return;
        }
        const isPlaying = (typeof isLiveInputActive === "function" && isLiveInputActive())
          || (!audioEl.paused && !audioEl.ended && audioEngine.trackLoaded);
        if (!isPlaying && !state.liveFftActive) return;
        audioEngine.spectrumRafId = requestAnimationFrame(frame);

        // About 60 fps; the 10 fps meter setting (power saver) applies here too.
        const dt = ts - last;
        if (dt < (window.__liveMeterFps === 10 ? 95 : 12)) return;
        last = ts;

        const grid = state.liveFftGrid;
        if (isPlaying) {
          // The analyser smooths once per read, so scale it to the frame time.
          analyser.smoothingTimeConstant = Math.exp(-dt / SPECTRUM_SMOOTHING_MS);
          const bins = audioEngine.fftBinsBuf;
          analyser.getFloatFrequencyData(bins);
          const nBins = bins.length;
          const binHz = audioEngine.ctx.sampleRate / analyser.fftSize;
          for (let i = 0; i < GRID_SIZE; i++) {
            const exactBin = freqGrid[i] / binHz;
            const b0 = Math.min(nBins - 1, Math.floor(exactBin));
            const b1 = Math.min(nBins - 1, b0 + 1);
            const frac = exactBin - b0;
            const val = bins[b0] * (1 - frac) + bins[b1] * frac + SPECTRUM_TILT_DB[i];
            grid[i] = isFinite(val) ? val : -120;
          }
          state.liveFftActive = true;
        } else {
          let peak = -120;
          for (let i = 0; i < GRID_SIZE; i++) {
            grid[i] = Math.max(-120, grid[i] - SPECTRUM_FALL_DB_PER_S * dt / 1000);
            if (grid[i] > peak) peak = grid[i];
          }
          if (peak <= -96) state.liveFftActive = false;
        }
        renderCanvas();
      };
      audioEngine.spectrumRafId = requestAnimationFrame(frame);
    }

    function startAudioMeterLoop() {
      if (audioEngine.meterRafId) return;
      const barL = document.getElementById("meterBarL");
      const barR = document.getElementById("meterBarR");
      const dbL = document.getElementById("meterDbL");
      const dbR = document.getElementById("meterDbR");
      const clipLed = document.getElementById("audioClipLed");
      // Live-tab duplicates of the same readouts (player is Analyze-only).
      const liveBarL = document.getElementById("liveMeterBarL");
      const liveBarR = document.getElementById("liveMeterBarR");
      const liveDbL = document.getElementById("liveMeterDbL");
      const liveDbR = document.getElementById("liveMeterDbR");
      const liveClipLed = document.getElementById("liveClipLed");

      let meterWasPlaying = false;
      // DOM write guards: identical transform/text writes still trigger
      // style recalc + the Tailwind runtime observer, so cache last values.
      const barCache = new Map(), textCache = new Map();
      const setBar = (el, pct) => {
        if (!el) return;
        const v = (pct / 100).toFixed(3);
        if (barCache.get(el) !== v) { barCache.set(el, v); el.style.transform = `scaleX(${v})`; }
      };
      const setText = (el, v) => {
        if (el && textCache.get(el) !== v) { textCache.set(el, v); el.textContent = v; }
      };
      // Timeout chain at the meter cadence instead of a display-rate rAF
      // loop gate-checking timestamps (120 Hz screens woke it 4x/step).
      // Meter cadence from Live power settings (js/live-routing.js sets
      // window.__liveMeterFps; power saver caps it at 10). Default 30 fps.
      const tick = () => {
        const ts = performance.now();
        if (!audioEngine.ctx || !audioEngine.analyserL) { audioEngine.meterRafId = null; return; }
        const meterGap = window.__liveMeterFps ? 1000 / window.__liveMeterFps : 33;
        audioEngine.lastMeterTs = ts;

        const isPlaying = (typeof isLiveInputActive === "function" && isLiveInputActive())
          || (!audioEl.paused && !audioEl.ended && audioEngine.trackLoaded);

        // Re-sync analyser taps BEFORE reading them: on the first tick
        // after play/live-start this connects the meter tap (paused-gated),
        // and with the FFT curve hidden it keeps the FFT tap disconnected.
        syncFftTap();
        syncMeterTap();

        // 1. Stereo Peak dBFS Meter — skipped entirely while idle (one final
        //    pass on the playing->stopped transition writes the rest state).
        if (isPlaying || meterWasPlaying) {
        meterWasPlaying = isPlaying;
        audioEngine.analyserL.getFloatTimeDomainData(audioEngine.meterTimeBufL);
        audioEngine.analyserR.getFloatTimeDomainData(audioEngine.meterTimeBufR);
        let peakL = 0, peakR = 0;
        for (let i = 0; i < audioEngine.meterTimeBufL.length; i++) {
          const al = Math.abs(audioEngine.meterTimeBufL[i]);
          const ar = Math.abs(audioEngine.meterTimeBufR[i]);
          if (al > peakL) peakL = al;
          if (ar > peakR) peakR = ar;
        }
        const dbfsL = peakL > 1e-6 ? 20.0 * Math.log10(peakL) : -96.0;
        const dbfsR = peakR > 1e-6 ? 20.0 * Math.log10(peakR) : -96.0;
        const pctL = Math.max(0, Math.min(100, ((dbfsL + 60) / 60) * 100));
        const pctR = Math.max(0, Math.min(100, ((dbfsR + 60) / 60) * 100));

        // Tab-aware writes: only the visible tab's readouts are updated
        // (transform scaleX = compositor-only, no layout). Clip LED below
        // is event-rare and still written for both.
        const meterTab = window.__uiActiveTab || "analyze";
        // Bars (compositor-only transforms) update every meter tick; the
        // numeric readouts write at ~10 fps — text mutations feed the
        // Tailwind observer/layout, the dominant steady-state main cost.
        const writeMeterText = ts - (audioEngine.lastMeterTextTs || 0) >= 100;
        if (writeMeterText) audioEngine.lastMeterTextTs = ts;
        if (meterTab !== "mushra") {
          setBar(barL, pctL); setBar(barR, pctR);
          if (writeMeterText) {
            setText(dbL, dbfsL <= -90 ? "-∞" : dbfsL.toFixed(1));
            setText(dbR, dbfsR <= -90 ? "-∞" : dbfsR.toFixed(1));
          }
        }
        if (meterTab === "live") {
          setBar(liveBarL, pctL); setBar(liveBarR, pctR);
          if (writeMeterText) {
            setText(liveDbL, dbfsL <= -90 ? "-∞" : dbfsL.toFixed(1));
            setText(liveDbR, dbfsR <= -90 ? "-∞" : dbfsR.toFixed(1));
          }
        }

        if ((peakL >= 0.99 || peakR >= 0.99) && !audioEngine.clipped) {
          audioEngine.clipped = true;
          clipLed.className = "lg-pill px-2.5 py-1 text-[11px] tabular-nums font-bold bg-accent/40 border-accent/60 text-accent shrink-0 transition";
          if (liveClipLed) liveClipLed.className = "lg-pill px-2.5 py-1 text-[11px] tabular-nums font-bold bg-accent/40 border-accent/60 text-accent shrink-0 transition cursor-pointer";
        }
        }

        // Live-input readout shares this timer chain (js/live-routing.js):
        // one wake-up per meter frame instead of a second parallel chain.
        if (typeof window.__liveInputMeterTick === "function") window.__liveInputMeterTick(ts);

        // 2. Playback spectrum, drawn from its own animation frames.
        if (isPlaying) startSpectrumLoop();

        // Sleep: nothing is feeding the meters, so stop the timeout chain
        // entirely instead of waking forever. Wake points:
        // audioEl play (js/audio-controls.js) and live-input start (js/live-routing.js).
        if (!isPlaying && !meterWasPlaying) {
          audioEngine.meterRafId = null;
        } else {
          audioEngine.meterRafId = setTimeout(tick, meterGap);
        }
      };

      audioEngine.meterRafId = setTimeout(tick, 0);
    }

    function wakeAudioMeterLoop() {
      if (audioEngine.ctx && !audioEngine.meterRafId) startAudioMeterLoop();
    }

