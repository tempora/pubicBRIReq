    /**
     * ============================================================================
     * 6. FRACTIONAL-OCTAVE ACOUSTIC SMOOTHING & FULL CHAIN CALCULATION ENGINE
     * ============================================================================
     */
    function applyOctaveSmoothing(dbArr, octaves, domain = "power") {
      // ash-core WASM (main-thread instance, js/ash-worker-pool.js) once loaded; the JS
      // kernel below is bootstrap-only until the async core initializes.
      if (typeof applyOctaveSmoothingWasm === "function") {
        const wasmOut = applyOctaveSmoothingWasm(dbArr, octaves, domain);
        if (wasmOut) return wasmOut;
      }
      if (!octaves || octaves <= 1e-5) {
        return new Float64Array(dbArr);
      }
      // ash-core is mandatory (SIMD-only): the JS kernel is deleted.
      // Pre-boot recalcs (before the load-handler gate retains the
      // instance) get an unsmoothed copy; the gated recalc re-smooths.
      return new Float64Array(dbArr);
    }

    const INV_LN10 = 1.0 / Math.LN10;
    const fastLog10 = (x) => Math.log(x) * INV_LN10;

    // Accumulate one biquad's magnitude-dB curve into target grid arrays
    // (ash-core eval_biquad_grid_db; boot gate awaits the core, so the JS
    // kernel was deleted — a miss here is a hard load failure).
    function accumulateBiquadDbGrid(c, cosW, sinW, cos2W, sin2W, targets) {
      for (const t of targets) {
        if (typeof evalBiquadGridDbWasm === "function" && evalBiquadGridDbWasm(c, cosW, sinW, cos2W, sin2W, t, true)) continue;
        throw new Error("ash-core unavailable (biquad grid evaluation)");
      }
    }
    function accumulateBiquadDbGridFreqs(c, freqs, fs, targets) {
      for (const t of targets) {
        if (typeof evalBiquadGridDbFreqsWasm === "function" && evalBiquadGridDbFreqsWasm(c, freqs, fs, t, true)) continue;
        throw new Error("ash-core unavailable (biquad grid evaluation)");
      }
    }

    // Cached base headphone response, smoothing & reference bounds so live EQ/BRIR drags run in < 1 ms
    const calcCache = {
      baseKey: "",
      rawIemL: null,
      rawIemR: null,
      smoothRawBaseL: null,
      smoothRawBaseR: null,
      refBaseL: 0,
      refBaseR: 0,
      trigFs: -1,
      cosW: null,
      sinW: null,
      cos2W: null,
      sin2W: null,
      targetId: "",
      targetCurve: null
    };

    function isPipelineStageEffectivelyEnabled(targetStage, presetObj = null) {
      const pr = presetObj || state.preset;
      if (!pr?.pipeline || !targetStage) return true;
      let sectionOn = true;
      for (const s of pr.pipeline) {
        if (s.name === "Section") {
          sectionOn = s.enabled !== false;
          continue;
        }
        if (s === targetStage) {
          return !!s.enabled && sectionOn;
        }
      }
      return !!targetStage.enabled;
    }

    // Whether a curve has anything to show with what is loaded now.
    function isCurveAvailable(key) {
      const hasApo = state.apoOverlay.filters.length > 0 || Math.abs(state.apoOverlay.preampDb) > 1e-4;
      switch (key) {
        case "baseIem": return state.iemLoaded;
        case "netEqCurve": return hasApo || Boolean(state.preset);
        case "preEqChain": return hasApo;
        case "brirPaths": return state.brirLoaded;
        case "surroundDf": return Boolean(state.computed?.surroundDf);
        default: return true;
      }
    }

    function syncGraphLegend() {
      for (const btn of document.querySelectorAll(".legend-toggle")) {
        btn.classList.toggle("hidden", !isCurveAvailable(btn.dataset.curve));
      }
    }

    function recalculateAll(opts = null) {
      if (brirAnalysisPending) analyzeBrirSpectraAndTelemetry();
      // Idle-cost hooks (guarded; both are defined by later scripts): bump
      // the undo version counter so the 1 s undo poll can skip stringifying
      // unchanged state, and throttled-sync the header source chips.
      try { if (typeof window.__undoBump === "function") window.__undoBump(); } catch (_) {}
      try { if (typeof window.__syncSlotChips === "function") window.__syncSlotChips(); } catch (_) {}
      const fs = state.sampleRate || 48000;

      // 1. Evaluate & Cache Compensated headphone base curves + base smoothing
      const baseKey = `${state.iemLoaded ? state.iemLabel : "UNITY"}|${state.iemPointsL.length}|${state.iemPointsR.length}|${state.smoothOctaves.toFixed(5)}|${state.smoothDomain}`;
      if (calcCache.baseKey !== baseKey) {
        const rawIemL = (typeof evalPchipBatchWasm === "function" && evalPchipBatchWasm(state.iemPointsL, freqGrid))
          || (() => {
            const ev = createLogPchipInterpolator(state.iemPointsL);
            const a = new Float64Array(GRID_SIZE);
            for (let i = 0; i < GRID_SIZE; i++) a[i] = ev(freqGrid[i]);
            return a;
          })();
        const rawIemR = (typeof evalPchipBatchWasm === "function" && evalPchipBatchWasm(state.iemPointsR, freqGrid))
          || (() => {
            const ev = createLogPchipInterpolator(state.iemPointsR);
            const a = new Float64Array(GRID_SIZE);
            for (let i = 0; i < GRID_SIZE; i++) a[i] = ev(freqGrid[i]);
            return a;
          })();
        const smoothRawBaseL = applyOctaveSmoothing(rawIemL, state.smoothOctaves, state.smoothDomain);
        const smoothRawBaseR = applyOctaveSmoothing(rawIemR, state.smoothOctaves, state.smoothDomain);

        let sumL = 0, sumR = 0, cnt = 0;
        for (let i = 0; i < GRID_SIZE; i++) {
          if (freqGrid[i] >= 891.0 && freqGrid[i] <= 1122.0) {
            sumL += state.smoothDomain === "power" ? Math.pow(10.0, smoothRawBaseL[i] * 0.1) : smoothRawBaseL[i];
            sumR += state.smoothDomain === "power" ? Math.pow(10.0, smoothRawBaseR[i] * 0.1) : smoothRawBaseR[i];
            cnt++;
          }
        }
        calcCache.rawIemL = rawIemL;
        calcCache.rawIemR = rawIemR;
        calcCache.smoothRawBaseL = smoothRawBaseL;
        calcCache.smoothRawBaseR = smoothRawBaseR;
        calcCache.refBaseL = cnt > 0 ? (state.smoothDomain === "power" ? 10.0 * fastLog10(Math.max(1e-30, sumL / cnt)) : sumL / cnt) : 0;
        calcCache.refBaseR = cnt > 0 ? (state.smoothDomain === "power" ? 10.0 * fastLog10(Math.max(1e-30, sumR / cnt)) : sumR / cnt) : 0;
        calcCache.baseKey = baseKey;
      }

      const rawIemL = calcCache.rawIemL;
      const rawIemR = calcCache.rawIemR;
      const smoothRawBaseL = calcCache.smoothRawBaseL;
      const smoothRawBaseR = calcCache.smoothRawBaseR;

      // 2. Cache trig tables on freqGrid for fast biquad magnitude evaluation
      if (calcCache.trigFs !== fs) {
        const cW = new Float64Array(GRID_SIZE);
        const sW = new Float64Array(GRID_SIZE);
        const c2W = new Float64Array(GRID_SIZE);
        const s2W = new Float64Array(GRID_SIZE);
        for (let i = 0; i < GRID_SIZE; i++) {
          const w = (2.0 * Math.PI * freqGrid[i]) / fs;
          cW[i] = Math.cos(w);
          sW[i] = Math.sin(w);
          c2W[i] = Math.cos(2.0 * w);
          s2W[i] = Math.sin(2.0 * w);
        }
        calcCache.cosW = cW;
        calcCache.sinW = sW;
        calcCache.cos2W = c2W;
        calcCache.sin2W = s2W;
        calcCache.trigFs = fs;
      }
      const cosW = calcCache.cosW;
      const sinW = calcCache.sinW;
      const cos2W = calcCache.cos2W;
      const sin2W = calcCache.sin2W;

      // 3. Evaluate EffeTune Pipeline (Volume, Tilt, Crossfeed, 15Band PEQs, Stereo Balance)
      const effeLDb = new Float64Array(GRID_SIZE);
      const effeRDb = new Float64Array(GRID_SIZE);
      let leftFilterCount = 0;
      let rightFilterCount = 0;
      let balanceVal = 0;
      let hasBalance = false;
      let brirAppliedInPipeline = false;
      // Surround mode: non-commuting stages relocate post-BRIR (js/upmix71.js split).
      const surroundGraphOn = !!state.upmix71?.enabled;
      const surroundPostStages = [];

      // Prepare BRIR normalization factor
      let brirNormLinear = 1.0;
      if (state.brirLoaded && state.brirGridSpectra) {
        const sp = state.brirGridSpectra;
        let sumEnergy1k = 0.0;
        let count1k = 0;
        for (let i = 0; i < GRID_SIZE; i++) {
          if (freqGrid[i] >= 891.0 && freqGrid[i] <= 1122.0) {
            let eL = 0;
            let eR = 0;
            if (state.brirSumMode === "coherent") {
              const reL = sp.LL.re[i] + sp.RL.re[i];
              const imL = sp.LL.im[i] + sp.RL.im[i];
              const reR = sp.RR.re[i] + sp.LR.re[i];
              const imR = sp.RR.im[i] + sp.LR.im[i];
              eL = reL * reL + imL * imL;
              eR = reR * reR + imR * imR;
            } else if (state.brirSumMode === "ipsi") {
              eL = sp.LL.magSq[i];
              eR = sp.RR.magSq[i];
            } else {
              eL = sp.LL.magSq[i] + sp.RL.magSq[i];
              eR = sp.RR.magSq[i] + sp.LR.magSq[i];
            }
            sumEnergy1k += 0.5 * (eL + eR);
            count1k++;
          }
        }
        const meanEnergy1k = count1k > 0 ? sumEnergy1k / count1k : 1.0;
        if (state.brirNorm1k && meanEnergy1k > 1e-24) {
          brirNormLinear = 1.0 / Math.sqrt(meanEnergy1k);
        }
      }
      state.brirNormLinear = brirNormLinear;

      const irStageParams = getEffeTuneIrStageParams();

      const applyBrirToArrays = (arrL, arrR, stageOverride = null) => {
        // Virtual Surround (js/upmix71.js): graph shows the diffuse-field aggregate
        // of the surround BRIR set (all paths, SUM-mode weighted) instead
        // of the 4ch fold; HRIR preview / no set leaves the chain dry.
        if (state.upmix71?.enabled) {
          if (typeof applyUpmix71SurroundToArrays === "function") applyUpmix71SurroundToArrays(arrL, arrR);
          return;
        }
        if (!state.brirLoaded || !state.brirGridSpectra) return;
        const irStage = stageOverride || state.preset?.pipeline?.find((s) => s.name === "IR Reverb");
        // With an EffeTune preset loaded, the IR Reverb stage parameters are
        // authoritative (upstream kernel): dry = DryEnable ? 10^(dl/20) : 0,
        // wet = 10^(dw/20), and spectra are already EffeTune-prepared
        // (energy-normalized), so no extra 1 kHz normalization applies.
        // Without a preset stage, keep the local audition UI behavior.
        let dry, wetLin, nSq;
        if (irStageParams && (!stageOverride || stageOverride === irStageParams.stage)) {
          dry = !irStageParams.de || irStageParams.dl <= -96 ? 0.0 : Math.pow(10.0, irStageParams.dl / 20.0);
          wetLin = Math.pow(10.0, irStageParams.dw / 20.0);
          nSq = 1.0;
        } else {
          const wet = Math.max(0, Math.min(1, state.dwPercent / 100.0));
          if (wet <= 1e-6) return;
          dry = 1.0 - wet;
          const irWetGainDb =
            irStage && irStage.parameters && typeof irStage.parameters.dw === "number"
              ? Math.max(-96, Math.min(12, irStage.parameters.dw))
              : 0.0;
          const irWetGainLin = irWetGainDb <= -96 ? 0.0 : Math.pow(10.0, irWetGainDb / 20.0);
          wetLin = wet * irWetGainLin;
          nSq = brirNormLinear * brirNormLinear;
        }
        const sp = state.brirGridSpectra;

        for (let i = 0; i < GRID_SIZE; i++) {
          let wetMagSqL = 0;
          let wetMagSqR = 0;
          if (state.brirSumMode === "coherent") {
            const reL = sp.LL.re[i] + sp.RL.re[i];
            const imL = sp.LL.im[i] + sp.RL.im[i];
            const reR = sp.RR.re[i] + sp.LR.re[i];
            const imR = sp.RR.im[i] + sp.LR.im[i];
            wetMagSqL = (reL * reL + imL * imL) * nSq;
            wetMagSqR = (reR * reR + imR * imR) * nSq;
          } else if (state.brirSumMode === "ipsi") {
            wetMagSqL = sp.LL.magSq[i] * nSq;
            wetMagSqR = sp.RR.magSq[i] * nSq;
          } else {
            wetMagSqL = (sp.LL.magSq[i] + sp.RL.magSq[i]) * nSq;
            wetMagSqR = (sp.RR.magSq[i] + sp.LR.magSq[i]) * nSq;
          }
          const totalGainSqL = dry * dry + wetLin * wetLin * wetMagSqL;
          const totalGainSqR = dry * dry + wetLin * wetLin * wetMagSqR;
          arrL[i] += 10.0 * fastLog10(Math.max(1e-30, totalGainSqL));
          arrR[i] += 10.0 * fastLog10(Math.max(1e-30, totalGainSqR));
        }
      };

      if (state.preset && Array.isArray(state.preset.pipeline)) {
        let currentSectionOn = true;
        for (const stage of state.preset.pipeline) {
          if (stage.name === "Section") {
            currentSectionOn = stage.enabled !== false;
            continue;
          }
          if (!stage.enabled || !currentSectionOn) continue;
          if (surroundGraphOn && typeof isUpmix71PostStage === "function" && isUpmix71PostStage(stage)) {
            surroundPostStages.push(stage);
            continue;
          }
          const p = stage.parameters || {};

          if (stage.name === "Volume") {
            const vl = Number(p.vl) || 0;
            if (Math.abs(vl) > 1e-6) {
              for (let i = 0; i < GRID_SIZE; i++) {
                effeLDb[i] += vl;
                effeRDb[i] += vl;
              }
            }
          } else if (stage.name === "IR Reverb") {
            applyBrirToArrays(effeLDb, effeRDb, stage);
            brirAppliedInPipeline = true;
          } else if (stage.name === "Tilt EQ") {
            const tiltDb = evalTiltEqGridDb(p.f0 || 1000, p.sl || 0, fs);
            for (let i = 0; i < GRID_SIZE; i++) {
              effeLDb[i] += tiltDb[i];
              effeRDb[i] += tiltDb[i];
            }
          } else if (stage.name === "Crossfeed Filter") {
            const xfDb = evalCrossfeedGridDb(p.lv, p.dl, p.lf, fs);
            for (let i = 0; i < GRID_SIZE; i++) {
              effeLDb[i] += xfDb[i];
              effeRDb[i] += xfDb[i];
            }
          } else if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
            const ch = stage.channel === "L" || stage.channel === "R" ? stage.channel : "BOTH";
            const applyL = ch === "BOTH" || ch === "L";
            const applyR = ch === "BOTH" || ch === "R";
            const mg = Number(p.mg) || 0;
            if (applyL && mg !== 0) for (let i = 0; i < GRID_SIZE; i++) effeLDb[i] += mg;
            if (applyR && mg !== 0) for (let i = 0; i < GRID_SIZE; i++) effeRDb[i] += mg;

            for (let b = 0; b < 15; b++) {
              if (!p[`e${b}`]) continue;
              if (applyL) leftFilterCount++;
              if (applyR) rightFilterCount++;
              const rawType = (p[`t${b}`] || "pk").toLowerCase();
              const isNoGain = NON_GAIN_FILTER_TYPES.has(rawType);
              const gainVal = isNoGain ? 0.0 : (Number(p[`g${b}`]) || 0);
              // Fast-path: 0.0 dB peaking/shelf filter is exact unity (0.0 dB)
              if (!isNoGain && Math.abs(gainVal) < 1e-6) continue;
              // Upstream EffeTune kernel: shelf Q limited to 2.0, Q floor 0.1.
              let qEff = Number(p[`q${b}`]) || 1.0;
              qEff = Math.max(0.1, qEff);
              if (rawType === "ls" || rawType === "hs") qEff = Math.min(2.0, qEff);
              const c = computeBiquadCoeffs(rawType, p[`f${b}`] || 1000, gainVal, qEff, fs);
              accumulateBiquadDbGrid(c, cosW, sinW, cos2W, sin2W, [
                ...(applyL ? [effeLDb] : []),
                ...(applyR ? [effeRDb] : [])
              ]);
            }
          } else if (stage.name === "Stereo Balance") {
            const bl = Math.max(-1, Math.min(1, Number(p.bl) || 0));
            if (Math.abs(bl) > 1e-5) {
              hasBalance = true;
              balanceVal = bl;
              const gLDb = bl > 0 ? 20.0 * fastLog10(Math.max(1e-6, 1.0 - bl)) : 0.0;
              const gRDb = bl < 0 ? 20.0 * fastLog10(Math.max(1e-6, 1.0 + bl)) : 0.0;
              for (let i = 0; i < GRID_SIZE; i++) {
                effeLDb[i] += gLDb;
                effeRDb[i] += gRDb;
              }
            }
          }
        }
      }

      if (!brirAppliedInPipeline && (state.brirLoaded || state.upmix71?.enabled)) {
        const irStage = state.preset?.pipeline?.find((s) => s.name === "IR Reverb");
        if (state.upmix71?.enabled || !irStage || isPipelineStageEffectivelyEnabled(irStage)) {
          applyBrirToArrays(effeLDb, effeRDb);
        }
      }

      const needPreApo = state.visibleCurves.preEqChain;
      const preApoRDbRaw = needPreApo ? new Float64Array(GRID_SIZE) : null;
      if (needPreApo) {
        for (let i = 0; i < GRID_SIZE; i++) {
          preApoRDbRaw[i] = rawIemR[i] + effeRDb[i];
        }
      }

      // 3b. Surround post-correction stages (after BRIR aggregate, before
      // APO overlay — upstream HpCF position; mirrors js/audio-engine.js split).
      if (surroundGraphOn && surroundPostStages.length) {
        for (const stage of surroundPostStages) {
          const p = stage.parameters || {};
          if (stage.name === "Stereo Balance") {
            const bl = Math.max(-1, Math.min(1, Number(p.bl) || 0));
            if (Math.abs(bl) > 1e-5) {
              hasBalance = true;
              balanceVal = bl;
              const gLDb = bl > 0 ? 20.0 * fastLog10(Math.max(1e-6, 1.0 - bl)) : 0.0;
              const gRDb = bl < 0 ? 20.0 * fastLog10(Math.max(1e-6, 1.0 + bl)) : 0.0;
              for (let i = 0; i < GRID_SIZE; i++) { effeLDb[i] += gLDb; effeRDb[i] += gRDb; }
            }
          } else if (stage.name === "Crossfeed Filter") {
            const xfDb = evalCrossfeedGridDb(p.lv, p.dl, p.lf, fs);
            for (let i = 0; i < GRID_SIZE; i++) { effeLDb[i] += xfDb[i]; effeRDb[i] += xfDb[i]; }
          } else if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
            const ch = stage.channel === "L" || stage.channel === "R" ? stage.channel : "BOTH";
            const applyL = ch === "BOTH" || ch === "L";
            const applyR = ch === "BOTH" || ch === "R";
            const mg = Number(p.mg) || 0;
            if (applyL && mg !== 0) for (let i = 0; i < GRID_SIZE; i++) effeLDb[i] += mg;
            if (applyR && mg !== 0) for (let i = 0; i < GRID_SIZE; i++) effeRDb[i] += mg;
            for (let b = 0; b < 15; b++) {
              if (!p[`e${b}`]) continue;
              if (applyL) leftFilterCount++;
              if (applyR) rightFilterCount++;
              const rawType = (p[`t${b}`] || "pk").toLowerCase();
              const isNoGain = NON_GAIN_FILTER_TYPES.has(rawType);
              const gainVal = isNoGain ? 0.0 : (Number(p[`g${b}`]) || 0);
              if (!isNoGain && Math.abs(gainVal) < 1e-6) continue;
              let qEff = Number(p[`q${b}`]) || 1.0;
              qEff = Math.max(0.1, qEff);
              if (rawType === "ls" || rawType === "hs") qEff = Math.min(2.0, qEff);
              const c = computeBiquadCoeffs(rawType, p[`f${b}`] || 1000, gainVal, qEff, fs);
              accumulateBiquadDbGrid(c, cosW, sinW, cos2W, sin2W, [
                ...(applyL ? [effeLDb] : []),
                ...(applyR ? [effeRDb] : [])
              ]);
            }
          }
          // Stereo Blend has no magnitude-graph model (none pre-existing).
        }
      }

      // 4. Evaluate Equalizer APO Overlay
      const apoLDb = new Float64Array(GRID_SIZE);
      const apoRDb = new Float64Array(GRID_SIZE);
      if (state.apoOverlay && state.apoOverlay.enabled) {
        const pre = Number(state.apoOverlay.preampDb) || 0;
        if (Math.abs(pre) > 1e-6) {
          for (let i = 0; i < GRID_SIZE; i++) {
            apoLDb[i] += pre;
            apoRDb[i] += pre;
          }
        }
        for (const f of state.apoOverlay.filters) {
          if (!f.enabled) continue;
          const applyL = f.channel === "BOTH" || f.channel === "L";
          const applyR = f.channel === "BOTH" || f.channel === "R";
          if (applyL) leftFilterCount++;
          if (applyR) rightFilterCount++;
          const isNoGain = NON_GAIN_FILTER_TYPES.has(f.type);
          const gainVal = isNoGain ? 0.0 : (Number(f.gainDb) || 0);
          if (!isNoGain && Math.abs(gainVal) < 1e-6) continue;
          const c = computeBiquadCoeffs(f.type, f.f0, gainVal, f.q, fs);
          accumulateBiquadDbGrid(c, cosW, sinW, cos2W, sin2W, [
            ...(applyL ? [apoLDb] : []),
            ...(applyR ? [apoRDb] : [])
          ]);
        }
      }

      // 5. Combine Raw Final L & R
      const rawFinalL = new Float64Array(GRID_SIZE);
      const rawFinalR = new Float64Array(GRID_SIZE);
      const netDspL = new Float64Array(GRID_SIZE);
      const netDspR = new Float64Array(GRID_SIZE);

      for (let i = 0; i < GRID_SIZE; i++) {
        netDspL[i] = effeLDb[i] + apoLDb[i];
        netDspR[i] = effeRDb[i] + apoRDb[i];
        rawFinalL[i] = rawIemL[i] + netDspL[i];
        rawFinalR[i] = rawIemR[i] + netDspR[i];
      }

      // 6. Apply Fractional-Octave Acoustic Smoothing on active curves
      const smoothRawFinalL = applyOctaveSmoothing(rawFinalL, state.smoothOctaves, state.smoothDomain);
      const smoothRawFinalR = applyOctaveSmoothing(rawFinalR, state.smoothOctaves, state.smoothDomain);
      const smoothRawPreApoR = needPreApo ? applyOctaveSmoothing(preApoRDbRaw, state.smoothOctaves, state.smoothDomain) : null;
      const smoothNetL = state.smoothOctaves > 1e-5 ? applyOctaveSmoothing(netDspL, state.smoothOctaves, "logdb") : netDspL;
      const smoothNetR = state.smoothOctaves > 1e-5 ? applyOctaveSmoothing(netDspR, state.smoothOctaves, "logdb") : netDspR;

      // 7. Compute robust 1/3-octave band anchor around 1 kHz (891 Hz - 1122 Hz)
      const evalBand1kDb = (arr, domain) => {
        if (!arr) return 0.0;
        let sum = 0.0;
        let cnt = 0;
        for (let i = 0; i < GRID_SIZE; i++) {
          if (freqGrid[i] >= 891.0 && freqGrid[i] <= 1122.0) {
            sum += domain === "power" ? Math.pow(10.0, arr[i] * 0.1) : arr[i];
            cnt++;
          }
        }
        if (cnt === 0) return 0.0;
        return domain === "power" ? 10.0 * fastLog10(Math.max(1e-30, sum / cnt)) : sum / cnt;
      };

      const refFinalL = evalBand1kDb(smoothRawFinalL, state.smoothDomain);
      const refFinalR = evalBand1kDb(smoothRawFinalR, state.smoothDomain);
      const refPreApoR = needPreApo ? evalBand1kDb(smoothRawPreApoR, state.smoothDomain) : 0.0;
      const refBaseL = calcCache.refBaseL;
      const refBaseR = calcCache.refBaseR;

      let anchorShiftL = 0.0;
      let anchorShiftR = 0.0;
      let preApoShift = 0.0;
      let baseAnchorL = 0.0;
      let baseAnchorR = 0.0;

      if (state.anchorMode === "linked") {
        const stereoMeanFinal = 0.5 * (refFinalL + refFinalR);
        const stereoMeanBase = 0.5 * (refBaseL + refBaseR);
        anchorShiftL = -stereoMeanFinal;
        anchorShiftR = -stereoMeanFinal;
        preApoShift = -refPreApoR;
        baseAnchorL = -stereoMeanBase;
        baseAnchorR = -stereoMeanBase;
      } else if (state.anchorMode === "independent") {
        anchorShiftL = -refFinalL;
        anchorShiftR = -refFinalR;
        preApoShift = -refPreApoR;
        baseAnchorL = -refBaseL;
        baseAnchorR = -refBaseR;
      }

      const trim = state.offsetTrimDb || 0.0;
      const finalL = new Float64Array(GRID_SIZE);
      const finalR = new Float64Array(GRID_SIZE);
      const preApoR = needPreApo ? new Float64Array(GRID_SIZE) : null;
      const baseL = new Float64Array(GRID_SIZE);
      const baseR = new Float64Array(GRID_SIZE);

      for (let i = 0; i < GRID_SIZE; i++) {
        finalL[i] = smoothRawFinalL[i] + anchorShiftL + trim;
        finalR[i] = smoothRawFinalR[i] + anchorShiftR + trim;
        if (needPreApo) preApoR[i] = smoothRawPreApoR[i] + preApoShift + trim;
        baseL[i] = smoothRawBaseL[i] + baseAnchorL + trim;
        baseR[i] = smoothRawBaseR[i] + baseAnchorR + trim;
      }

      // 8. Cache Active Single-Line Speaker Target onto freqGrid & Compute Target RMSE / Adherence
      const activeTargetId = state.speakerTargetId || "olive_all";
      if (calcCache.targetId !== activeTargetId || !calcCache.targetCurve) {
        const tgtSpec = SPEAKER_TARGETS[activeTargetId] || SPEAKER_TARGETS.olive_all;
        calcCache.targetCurve = (!tgtSpec.evalAt && typeof evalPchipBatchWasm === "function" && evalPchipBatchWasm(tgtSpec.points, freqGrid))
          || (() => {
            const evalTgt = getActiveSpeakerTargetEvaluator();
            const a = new Float64Array(GRID_SIZE);
            for (let i = 0; i < GRID_SIZE; i++) a[i] = evalTgt(freqGrid[i]);
            return a;
          })();
        calcCache.targetId = activeTargetId;
      }

      const targetCurve = calcCache.targetCurve;
      let sumSqErr = 0.0;
      let withinTolCount = 0;
      for (let i = 0; i < GRID_SIZE; i++) {
        const avg = 0.5 * (finalL[i] + finalR[i]);
        const diff = avg - targetCurve[i];
        sumSqErr += diff * diff;
        if (Math.abs(diff) <= 1.5) withinTolCount++;
      }
      const targetRmseDb = Math.sqrt(sumSqErr / GRID_SIZE);
      const targetMatchPct = (withinTolCount / GRID_SIZE) * 100.0;

      // 9. Individual 4ch BRIR Paths (only computed when legend toggle is visible)
      let brirPaths = null;
      if (state.visibleCurves.brirPaths && state.brirLoaded && state.brirGridSpectra) {
        const sp = state.brirGridSpectra;
        const nSq = irStageParams ? 1.0 : brirNormLinear * brirNormLinear;
        const toDb = (magSqArr) => {
          const arr = new Float64Array(GRID_SIZE);
          for (let i = 0; i < GRID_SIZE; i++) {
            arr[i] = 10.0 * fastLog10(Math.max(1e-30, magSqArr[i] * nSq));
          }
          return applyOctaveSmoothing(arr, state.smoothOctaves, state.smoothDomain);
        };
        brirPaths = {
          LL: toDb(sp.LL.magSq),
          LR: toDb(sp.LR.magSq),
          RL: toDb(sp.RL.magSq),
          RR: toDb(sp.RR.magSq)
        };
      }

      // 9b. Virtual Surround diffuse-field average curve (js/upmix71.js): mean over
      // all active BRIR paths, drawn toggleably by js/graph-rendering.js (legend Surround DF).
      let surroundDf = null;
      if (state.upmix71?.enabled && typeof computeUpmix71AggregateSpectra === "function") {
        try {
          const agg = computeUpmix71AggregateSpectra();
          if (agg && agg.avgMagSq) {
            const arr = new Float64Array(GRID_SIZE);
            const nSqA = agg.avgNormSq ?? agg.normSq;
            for (let i = 0; i < GRID_SIZE; i++) {
              arr[i] = 10.0 * fastLog10(Math.max(1e-30, agg.avgMagSq[i] * nSqA));
            }
            surroundDf = { avg: applyOctaveSmoothing(arr, state.smoothOctaves, state.smoothDomain) };
          }
        } catch (_) { surroundDf = null; }
      }

      state.computed = {
        baseL,
        baseR,
        netDspL: smoothNetL,
        netDspR: smoothNetR,
        preApoR,
        finalL,
        finalR,
        targetCurve,
        brirPaths,
        surroundDf,
        targetRmseDb,
        targetMatchPct
      };

      syncGraphLegend();

      const isChainEmpty =
        !state.iemLoaded &&
        !state.brirLoaded &&
        leftFilterCount === 0 &&
        rightFilterCount === 0 &&
        (!state.preset || state.preset.pipeline.every((s) => !s.enabled || s.name === "Section"));

      const surroundAggOn = state.upmix71?.enabled && typeof computeUpmix71AggregateSpectra === "function"
        && (() => { try { return !!computeUpmix71AggregateSpectra(); } catch (_) { return false; } })();
      document.getElementById("complianceBadge").textContent = (isChainEmpty
        ? `Target RMSE: ${targetRmseDb.toFixed(2)} dB (flat)`
        : `Target RMSE: ${targetRmseDb.toFixed(2)} dB (±1.5dB: ${targetMatchPct.toFixed(1)}%)`)
        + (state.upmix71?.enabled ? (surroundAggOn ? " · Virtual Surround DF" : " · Virtual Surround (HRIR)") : "");

      const net1kL = evalBand1kDb(netDspL, "logdb");
      const net1kR = evalBand1kDb(netDspR, "logdb");
      document.getElementById("leftEqSummaryText").textContent =
        `LEFT (L): ${leftFilterCount} filter${leftFilterCount === 1 ? "" : "s"} | ${net1kL >= 0 ? "+" : ""}${net1kL.toFixed(2)} dB @ 1k`;
      document.getElementById("rightEqSummaryText").textContent =
        `RIGHT (R): ${rightFilterCount} filter${rightFilterCount === 1 ? "" : "s"} | ${net1kR >= 0 ? "+" : ""}${net1kR.toFixed(2)} dB @ 1k`;

      document.getElementById("leftEqDot").className =
        leftFilterCount > 0 ? "w-2 h-2 bg-chl" : "w-2 h-2 bg-mute";
      document.getElementById("rightEqDot").className =
        rightFilterCount > 0 ? "w-2 h-2 bg-chr" : "w-2 h-2 bg-mute";

      const symBadge = document.getElementById("symmetryStatusBadge");
      let maxDiff = 0;
      for (let i = 0; i < GRID_SIZE; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(netDspL[i] - netDspR[i]));
      }
      if (leftFilterCount === 0 && rightFilterCount === 0 && !hasBalance) {
        symBadge.textContent = "No Active EQ Filters";
        symBadge.className = "lg-pill inline-flex items-center gap-1.5 px-3 py-1 tabular-nums text-[11px] text-ink";
      } else if (maxDiff < 0.05) {
        symBadge.textContent = "Matched Stereo EQ (L+R Linked)";
        symBadge.className = "lg-pill inline-flex items-center gap-1.5 px-3 py-1 tabular-nums text-[11px] bg-ink/10 border-ink/40 text-ink";
      } else {
        symBadge.textContent = `Asymmetric L/R EQ Active (Δmax ${maxDiff.toFixed(2)} dB)`;
        symBadge.className = "lg-pill inline-flex items-center gap-1.5 px-3 py-1 tabular-nums text-[11px] bg-warn/20 border-warn/45 text-warn";
      }

      const balPill = document.getElementById("balanceStatusPill");
      if (hasBalance) {
        balPill.classList.remove("hidden");
        balPill.textContent = `Balance: ${balanceVal > 0 ? "+" : ""}${balanceVal.toFixed(2)} (${balanceVal > 0 ? "L attenuated" : "R attenuated"})`;
      } else {
        balPill.classList.add("hidden");
      }

      const secCount = state.preset ? state.preset.pipeline.filter((s) => s.name === "Section").length : 0;
      const peqCount = state.preset ? state.preset.pipeline.filter((s) => s.name === "15Band PEQ" || s.name === "PEQ").length : 0;
      document.getElementById("sectionCountBadge").textContent = `Sections: ${secCount} | PEQ Blocks: ${peqCount}`;
      document.getElementById("apoTabCount").textContent = String(state.apoOverlay.filters.length);

      renderCanvas();

      // opts.skipAudio: analyzer-only refresh (graph follows live param patches
      // without rebuilding the live DSP branch).
      if (!opts?.skipAudio && typeof scheduleAudioDspUpdate === "function") {
        scheduleAudioDspUpdate();
      }
    }

