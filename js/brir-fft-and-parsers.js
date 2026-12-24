    /**
     * ============================================================================
     * 4. 4-CHANNEL TRUE-STEREO BRIR WAV PARSER & RADIX-2 COOLEY-TUKEY FFT ENGINE
     * ============================================================================
     */
    function nextPowerOf2(n) {
      let p = 1;
      while (p < n) p <<= 1;
      return p;
    }

    function applyAuditoryWindow(samples, fs, windowMode) {
      const len = samples.length;
      const out = new Float64Array(len);
      if (windowMode === "full") {
        out.set(samples);
        return out;
      }
      const cutoffSec = windowMode === "20ms" ? 0.020 : 0.050;
      const fadeSec = windowMode === "20ms" ? 0.003 : 0.005;
      const cutoffSamples = Math.min(len, Math.round(cutoffSec * fs));
      const fadeSamples = Math.max(1, Math.round(fadeSec * fs));
      const fadeStart = Math.max(0, cutoffSamples - fadeSamples);

      for (let i = 0; i < cutoffSamples; i++) {
        if (i < fadeStart) {
          out[i] = samples[i];
        } else {
          const u = (i - fadeStart) / fadeSamples;
          const w = 0.5 * (1.0 + Math.cos(Math.PI * u));
          out[i] = samples[i] * w;
        }
      }
      return out;
    }

    // WAV decoding lives in ash-core (wav_info/wav_decode, js/ash-worker-pool.js
    // decodeWavMainWasm); this wrapper only maps decoded channels to the
    // app's 4ch layout. Async because the main-thread core loads async
    // (disk-cached after first fetch); all call sites are in async flows.
    async function parseWavBuffer(arrayBuffer) {
      const decoded = await decodeWavMainWasm(arrayBuffer);
      const { sampleRate, numChannels, numFrames, channels } = decoded;
      let fourCh;
      if (numChannels >= 4) {
        fourCh = [channels[0], channels[1], channels[2], channels[3]];
      } else if (numChannels === 2) {
        fourCh = [channels[0], new Float32Array(numFrames), new Float32Array(numFrames), channels[1]];
        showToast("2ch stereo WAV detected; mapped to ipsilateral LL/RR with zero cross-terms.", "warn");
      } else {
        fourCh = [channels[0], new Float32Array(numFrames), new Float32Array(numFrames), new Float32Array(channels[0])];
        showToast("1ch mono WAV detected; duplicated to LL/RR.", "warn");
      }
      return { sampleRate, numChannels, numFrames, fourCh };
    }

    /**
     * Maps dense linear FFT spectrum onto the 1024-point log-frequency grid using
     * energy-conserving fractional-bin pooling so high-frequency comb energy is exact.
     */
    /**
     * Computes exact zero-padded FFT spectra and ISO 3382 acoustic telemetry for the loaded BRIR.
     */
    // Pure compute half of analyzeBrirSpectraAndTelemetry (no state/DOM):
    // identical arithmetic, runnable in a worker. `irParams` is the resolved
    // getEffeTuneIrStageParams() result or null; freqGridArr is the log grid.
    function computeBrirSpectraData(params) {
      const { rawChs, fs, channelOrder, timeWindow, irParams, freqGridArr } = params;
      // ash-core main instance (js/ash-worker-pool.js): windowed FFT spectra +
      // telemetry in Rust. Mandatory — null only in the boot compile window.
      if (typeof analyzeBrirMainWasm === "function") {
        const wasmData = analyzeBrirMainWasm(rawChs, fs, channelOrder, timeWindow, irParams, freqGridArr);
        if (wasmData) return wasmData;
      }
      // ash-core is mandatory (SIMD-only build): no JS spectra kernel.
      // Null -> analyzeBrirSpectraAndTelemetry retries after boot init.
      return null;
    }

    function applyBrirSpectraData(data, fs) {
      state.brirFftSize = data.nFft;
      state.brirPreparedFromPreset = data.preparedFromPreset;
      state.brirGridSpectra = data.spectraByKey;
      state.brirTelemetry = data.telemetry;
      const t = data.telemetry;
      const mapHintEl = document.getElementById("brirAutoMapHint");
      mapHintEl.textContent = data.outerGreater
        ? "Outer ch0/3 > Inner ch1/2 (LL,LR,RL,RR)"
        : "Inner ch1/2 > Outer ch0/3 (check LL,RL,LR,RR)";
      document.getElementById("brirTelemetryCard").classList.remove("hidden");
      document.getElementById("telItd").textContent = `${t.itdMs >= 0 ? "+" : ""}${t.itdMs.toFixed(2)} ms`;
      document.getElementById("telIld").textContent = `${t.ild1kDb >= 0 ? "+" : ""}${t.ild1kDb.toFixed(2)} dB`;
      document.getElementById("telC50").textContent = `${t.c50L.toFixed(1)} / ${t.c50R.toFixed(1)} dB`;
      document.getElementById("telGain1k").textContent = `${t.gain1kDb >= 0 ? "+" : ""}${t.gain1kDb.toFixed(2)} dB`;
      document.getElementById("telBinRes").textContent = `${(fs / data.nFft).toFixed(2)} Hz`;
      document.getElementById("telRt60").textContent = `${Math.round(t.rt60Ms)} ms`;
      document.getElementById("fftStatusBadge").textContent = `FFT: ${data.nFft.toLocaleString()} pts (${(fs / data.nFft).toFixed(2)} Hz/bin)`;
    }

    // A generated BRIR is delivered before its curves and telemetry are
    // computed. Until then recalculateAll() analyzes it first, and code that
    // reads state.computed or the spectra directly calls flushBrirAnalysis().
    let brirAnalysisPending = false;
    function flushBrirAnalysis() {
      if (brirAnalysisPending) recalculateAll({ skipAudio: true });
    }
    // Run it, then `after`, once the page is idle and no generation is running.
    function deferBrirAnalysis(after) {
      brirAnalysisPending = true;
      const run = () => {
        if (ashGenerating) { setTimeout(run, 50); return; }
        flushBrirAnalysis();
        after();
      };
      if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 100 });
      else setTimeout(run, 0);
    }

    function analyzeBrirSpectraAndTelemetry(_retried) {
      brirAnalysisPending = false;
      if (!state.brirLoaded || !state.brirRawChannels) {
        state.brirGridSpectra = null;
        state.brirTelemetry = null;
        document.getElementById("brirTelemetryCard").classList.add("hidden");
        document.getElementById("fftStatusBadge").textContent = "FFT: Standby";
        return;
      }
      const fs = state.sampleRate;
      const data = computeBrirSpectraData({
        rawChs: state.brirRawChannels,
        fs,
        channelOrder: state.channelOrder,
        timeWindow: state.brirTimeWindow,
        irParams: getEffeTuneIrStageParams(),
        freqGridArr: freqGrid
      });
      if (!data) {
        // Main ash-core instance not live yet: retry once when the
        // boot-gated init resolves (keeps pre-gate calls crash-free).
        if (!_retried && typeof initAshMainCore === "function") {
          initAshMainCore().then(() => analyzeBrirSpectraAndTelemetry(true)).catch(() => {});
        }
        return;
      }
      applyBrirSpectraData(data, fs);
    }

    /**
     * ============================================================================
     * 5. FILE PARSERS (COMPENSATED HEADPHONE FR, EFFETUNE PRESET JSON, EQUALIZER APO)
     * ============================================================================
     */
    /**
     * ============================================================================
     * 1:1 PORT OF EFFETUNE IR PREPARATION (upstream js/ir-library/
     * ir-preparation.js prepareIr + utils/measurement-dsp/onset.js):
     * leading-silence slice, optional direct cut, energy normalization
     * (true-stereo: single gain sqrt(channels/totalEnergy)), RT60-based
     * decay shaping, trim with Hann fade-out, final renormalization.
     * Used for both the live audio convolver buffers and, when an EffeTune
     * preset with an enabled IR Reverb stage is loaded, the analyzer spectra.
     * ============================================================================
     */
    // Resolved EffeTune IR Reverb parameters from the loaded preset (null when
    // no effectively-enabled IR Reverb stage exists).
    function getEffeTuneIrStageParams(presetObj = null) {
      const pr = presetObj || state.preset;
      const st = pr?.pipeline?.find((s) => s.name === "IR Reverb") || null;
      if (!st || !isPipelineStageEffectivelyEnabled(st, pr)) return null;
      const p = st.parameters || {};
      return {
        stage: st,
        cm: typeof p.cm === "string" ? p.cm : "auto",
        dw: typeof p.dw === "number" ? Math.max(-96, Math.min(12, p.dw)) : -15,
        de: typeof p.de === "boolean" ? p.de : true,
        dl: typeof p.dl === "number" ? Math.max(-96, Math.min(12, p.dl)) : 0,
        pd: typeof p.pd === "number" ? Math.max(0, Math.min(500, p.pd)) : 0,
        dc: Boolean(p.dc),
        co: typeof p.co === "number" ? Math.max(-20, Math.min(50, p.co)) : 0,
        dt: typeof p.dt === "number" ? Math.max(10, Math.min(400, p.dt)) : 100,
        tr: typeof p.tr === "number" ? Math.max(1, Math.min(100, p.tr)) : 100
      };
    }

    // Single-entry memo: analyzer spectra and the live convolver both prepare
    // the same BRIR with the same IR params back-to-back. Source channel arrays
    // are never mutated in place after load (this function copies before
    // scaling), and callers only read the prepared channels, so reuse is exact.
    let _prepareBrirEffeTuneCache = null;
    function prepareBrirEffeTune(mappedChs, fs, irParams) {
      const dcNorm = Boolean(irParams?.dc);
      const coNorm = irParams?.co ?? 0;
      const dtNorm = irParams?.dt ?? 100;
      const trNorm = irParams?.tr ?? 100;
      const cacheHit = _prepareBrirEffeTuneCache;
      if (
        cacheHit &&
        cacheHit.fs === fs &&
        cacheHit.dc === dcNorm && cacheHit.co === coNorm && cacheHit.dt === dtNorm && cacheHit.tr === trNorm &&
        cacheHit.srcs.length === mappedChs.length &&
        cacheHit.srcs.every((s, i) => s === mappedChs[i])
      ) {
        return cacheHit.result;
      }
      // ash-core prepare_ir (js/ash-worker-pool.js). Mandatory-WASM: async
      // callers await initAshMainCore() first; a miss here is a load failure.
      if (typeof prepareIrMainWasm === "function") {
        const wasmResult = prepareIrMainWasm(mappedChs, fs, { dc: dcNorm, co: coNorm, dt: dtNorm, tr: trNorm });
        if (wasmResult) {
          _prepareBrirEffeTuneCache = { srcs: Array.from(mappedChs), fs, dc: dcNorm, co: coNorm, dt: dtNorm, tr: trNorm, result: wasmResult };
          return wasmResult;
        }
      }
      throw new Error("ash-core unavailable (IR preparation)");
    }

    function parseCompensatedIemText(rawText, targetChannel = "BOTH", label = "Compensated headphone FR") {
      const lines = rawText.split(/\r?\n/);
      const ptsL = [];
      const ptsR = [];
      let hasThreeCols = false;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("*") || trimmed.startsWith(";")) continue;
        const parts = trimmed.split(/[\s,;|\t]+/).map(Number);
        if (parts.length >= 2 && isFinite(parts[0]) && parts[0] > 0 && isFinite(parts[1])) {
          const f = parts[0];
          const v1 = parts[1];
          if (parts.length >= 3 && isFinite(parts[2])) {
            hasThreeCols = true;
            ptsL.push({ f, db: v1 });
            ptsR.push({ f, db: parts[2] });
          } else {
            ptsL.push({ f, db: v1 });
          }
        }
      }

      if (ptsL.length < 2) {
        throw new Error("Could not find at least 2 valid (Frequency, dB) data rows.");
      }

      if (hasThreeCols) {
        state.iemPointsL = ptsL;
        state.iemPointsR = ptsR;
      } else if (targetChannel === "L") {
        state.iemPointsL = ptsL;
      } else if (targetChannel === "R") {
        state.iemPointsR = ptsL;
      } else {
        state.iemPointsL = ptsL;
        state.iemPointsR = ptsL.map((p) => ({ ...p }));
      }

      state.iemLoaded = true;
      state.iemLabel = label;
      syncSlotCardVisuals();
      recalculateAll();
    }

    function parseEqualizerApoText(rawText, fileName = "APO Overlay.txt") {
      const lines = rawText.split(/\r?\n/);
      let preampDb = 0.0;
      let currentChannel = "BOTH";
      const filters = [];

      const typeMap = {
        pk: "pk", peaking: "pk",
        ls: "ls", lsc: "ls", lowshelf: "ls",
        hs: "hs", hsc: "hs", highshelf: "hs",
        lp: "lp", lpq: "lp", lowpass: "lp",
        hp: "hp", hpq: "hp", highpass: "hp",
        bp: "bp", bandpass: "bp",
        no: "no", notch: "no",
        ap: "ap", allpass: "ap"
      };

      for (const rawLine of lines) {
        const line = rawLine.split("#")[0].trim();
        if (!line) continue;

        const preMatch = line.match(/^Preamp:\s*([+-]?\d+(?:\.\d+)?)\s*dB/i);
        if (preMatch) {
          preampDb += parseFloat(preMatch[1]);
          continue;
        }

        const chMatch = line.match(/^Channel:\s*(.+)$/i);
        if (chMatch) {
          const chTok = chMatch[1].trim().toUpperCase();
          if (chTok === "L" || chTok === "LEFT" || chTok === "1") currentChannel = "L";
          else if (chTok === "R" || chTok === "RIGHT" || chTok === "2") currentChannel = "R";
          else currentChannel = "BOTH";
          continue;
        }

        const filtMatch = line.match(
          /^Filter(?:\s+\d+)?:\s*(ON|OFF)\s+([A-Za-z]+)\s+Fc\s+(\d+(?:\.\d+)?)\s*Hz(?:\s+Gain\s+([+-]?\d+(?:\.\d+)?)\s*dB)?(?:\s+Q\s+(\d+(?:\.\d+)?))?/i
        );
        if (filtMatch) {
          const enabled = filtMatch[1].toUpperCase() === "ON";
          const rawType = filtMatch[2].toLowerCase();
          const type = typeMap[rawType] || "pk";
          const f0 = parseFloat(filtMatch[3]) || 1000;
          const gainDb = filtMatch[4] !== undefined ? parseFloat(filtMatch[4]) : 0.0;
          const q = filtMatch[5] !== undefined ? parseFloat(filtMatch[5]) : 0.7071;
          filters.push({
            id: `apo_${Date.now()}_${filters.length}`,
            enabled,
            type,
            f0,
            gainDb,
            q,
            channel: currentChannel
          });
        }
      }

      state.apoOverlay = {
        enabled: true,
        preampDb,
        filters,
        fileName
      };
      syncSlotCardVisuals();
      renderPeqWorkbench();
      recalculateAll();
    }

    function normalizePeqStageParameters(stage) {
      if (!stage.parameters) stage.parameters = {};
      const p = stage.parameters;
      if (typeof p.mg !== "number") p.mg = 0;
      for (let b = 0; b < 15; b++) {
        if (typeof p[`f${b}`] !== "number") p[`f${b}`] = DEFAULT_15_BAND_FREQS[b];
        if (typeof p[`g${b}`] !== "number") p[`g${b}`] = 0;
        if (typeof p[`q${b}`] !== "number") p[`q${b}`] = 1.0;
        if (typeof p[`t${b}`] !== "string") p[`t${b}`] = "pk";
        if (typeof p[`e${b}`] !== "boolean") p[`e${b}`] = false;
      }
      if (!stage._origParams) {
        stage._origParams = JSON.parse(JSON.stringify(p));
      }
    }

    function loadEffeTunePresetObject(parsed, fileName = "Preset.effetune_preset") {
      if (!parsed || !Array.isArray(parsed.pipeline)) {
        throw new Error("Invalid EffeTune preset JSON: missing 'pipeline' array.");
      }

      const cloned = JSON.parse(JSON.stringify(parsed));
      let repairedLegacyIrDw = false;
      for (const stage of cloned.pipeline) {
        if (typeof stage.enabled !== "boolean") stage.enabled = true;
        if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
          normalizePeqStageParameters(stage);
        } else if (stage.name === "IR Reverb") {
          if (!stage.parameters) stage.parameters = {};
          // EffeTune IR Reverb `dw` is Wet Level in dB (-96 to +12 dB), clamped
          // to that range by the upstream kernel parameter limits.
          if (typeof stage.parameters.dw === "number" && (stage.parameters.dw > 12 || stage.parameters.dw < -96)) {
            stage.parameters.dw = Math.max(-96, Math.min(12, stage.parameters.dw));
            repairedLegacyIrDw = true;
          }
          stage._origIrParams = JSON.parse(JSON.stringify(stage.parameters));
        }
      }

      state.preset = cloned;
      state.presetFileName = fileName;

      // Preserve `irStage.parameters` untouched so exported presets keep their exact original wet gain.
      if (repairedLegacyIrDw) {
        showToast("Detected out-of-range IR Reverb wet level (legacy export) and clamped it to the EffeTune range (-96 to +12 dB).", "warn");
      }

      syncSlotCardVisuals();
      renderUtilityPipelineList();
      renderPeqWorkbench();
      // IR preparation (cut/decay/trim/normalization) depends on the preset's
      // IR Reverb stage, so refresh prepared BRIR spectra when one loads.
      if (state.brirLoaded) analyzeBrirSpectraAndTelemetry();
      recalculateAll();
    }

