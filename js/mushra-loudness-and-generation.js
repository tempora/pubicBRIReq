    /**
     * ============================================================================
     * 14. MUSHRA BLIND LISTENING STUDIO (ITU-R BS.1534)
     * ============================================================================
     */
    const mushraState = {
      mode: "eq", // "eq" (preset varies) | "brir" (room/listener varies, preset constant)
      stimulusSetId: 0,
      referenceBrir: null, // BRIR-mode descriptor for REF / anchor
      brirPoolDraft: [], // drawn combos (ASH source), pre-synthesis
      brirPoolFiles: [], // selected File objects (files source)
      fixedUserSofa: null, // { fileName, sofa } chosen in the MUSHRA panel
      brirSeedUsed: null, // seed behind the current BRIR/factorial draw (null = random)
      brirSynthCache: new Map(), // combo+constants key -> descriptor (channels shared)
      brirGenerateCancel: false,
      active: false,
      revealed: false,
      auditionKey: null, // null | "REF" | "A".."L"
      referencePreset: null,
      refLufs: null,
      refCachedBuffer: null,
      lufsMatched: false,
      lufsMatching: false,
      lufsMatchSeq: 0,
      lufsTrackName: "",
      trackCache: {},
      stimuli: []
    };

    function getMushraAuditionPreset() {
      if (!mushraState.active || !mushraState.auditionKey) return null;
      if (mushraState.auditionKey === "REF") return mushraState.referencePreset;
      const item = mushraState.stimuli.find((s) => s.key === mushraState.auditionKey);
      return item ? item.preset : null;
    }

    function getMushraAuditionGainDb() {
      if (!mushraState.active || !mushraState.auditionKey) return 0.0;
      if (mushraState.auditionKey === "REF") return 0.0;
      const item = mushraState.stimuli.find((s) => s.key === mushraState.auditionKey);
      return item && isFinite(item.lufsMatchGainDb) ? item.lufsMatchGainDb : 0.0;
    }

    // BRIR/factorial modes only: per-stimulus BRIR descriptor, or null (global path).
    function getMushraAuditionBrir() {
      if (!mushraState.active || !mushraState.auditionKey) return null;
      if (mushraState.mode !== "brir" && mushraState.mode !== "factorial") return null;
      if (mushraState.auditionKey === "REF") return mushraState.referenceBrir;
      const item = mushraState.stimuli.find((s) => s.key === mushraState.auditionKey);
      return item ? (item.brirRef || null) : null;
    }

    /**
     * Exact ITU-R BS.1770-4 K-Weighting Filter Coefficients (arbitrary sample rate).
     */
    function computeItuBs1770KWeightingCoeffs(fs) {
      const f0_1 = 1681.974450955533;
      const G_1 = 3.999843853973347;
      const Q_1 = 0.7071752369554196;
      const K1 = Math.tan((Math.PI * f0_1) / fs);
      const Vh = Math.pow(10.0, G_1 / 20.0);
      const Vb = Math.pow(Vh, 0.4996667741545416);
      const a0_1 = 1.0 + K1 / Q_1 + K1 * K1;
      const s1 = {
        b0: (Vh + (Vb * K1) / Q_1 + K1 * K1) / a0_1,
        b1: (2.0 * (K1 * K1 - Vh)) / a0_1,
        b2: (Vh - (Vb * K1) / Q_1 + K1 * K1) / a0_1,
        a1: (2.0 * (K1 * K1 - 1.0)) / a0_1,
        a2: (1.0 - K1 / Q_1 + K1 * K1) / a0_1
      };

      const f0_2 = 38.13547087602444;
      const Q_2 = 0.5003270373238773;
      const K2 = Math.tan((Math.PI * f0_2) / fs);
      const a0_2 = 1.0 + K2 / Q_2 + K2 * K2;
      const s2 = {
        b0: 1.0 / a0_2,
        b1: -2.0 / a0_2,
        b2: 1.0 / a0_2,
        a1: (2.0 * (K2 * K2 - 1.0)) / a0_2,
        a2: (1.0 - K2 / Q_2 + K2 * K2) / a0_2
      };
      return { s1, s2 };
    }

    function applyBiquadBuffer(src, dst, c) {
      let z1 = 0.0, z2 = 0.0;
      const b0 = c.b0, b1 = c.b1, b2 = c.b2, a1 = c.a1, a2 = c.a2;
      for (let i = 0; i < src.length; i++) {
        const x = src[i];
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        dst[i] = y;
      }
    }

    async function getDecodedTrackBuffer(trackIdx) {
      const track = audioEngine.tracks[trackIdx];
      if (!track) return null;
      if (track.decodedBuffer) return track.decodedBuffer;
      if (track.decodePromise) return await track.decodePromise;

      const ctx = ensureAudioContextInitialized();
      track.decodePromise = (async () => {
        const arrBuf = await track.file.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrBuf);
        track.decodedBuffer = decoded;
        // Single-decoded-buffer policy (mirrors js/audio-controls.js track switching):
        // decoded PCM is large native memory; other tracks re-decode on use.
        audioEngine.tracks.forEach((t, i) => { if (i !== trackIdx) t.decodedBuffer = null; });
        return decoded;
      })();
      try {
        return await track.decodePromise;
      } finally {
        track.decodePromise = null;
      }
    }

    async function renderPresetAndMeasureLufs(decodedBuffer, presetObj, brirOverride = null) {
      // briq WASM offline render (js/briq-worklet.js), latency-aligned.
      // briq is mandatory: failures throw to the caller's error toast.
      const rendered = await renderBriqOffline(decodedBuffer, presetObj, brirOverride);
      const chs = rendered.numberOfChannels > 1
        ? [rendered.getChannelData(0), rendered.getChannelData(1)]
        : [rendered.getChannelData(0)];
      const lufs = await computeIntegratedLufsInWorker(chs, rendered.sampleRate);
      return { lufs, buffer: rendered };
    }

    // NOTE: rendered stimulus buffers are NOT retained or gain-baked.
    // Audition re-renders live through the DSP chain with the LUFS match
    // gain applied as a gain stage (js/audio-engine.js mushraMatchDb ->
    // briq matchGainDb node), so baking gains into
    // cached AudioBuffers only cost ~66 MB per stimulus of dead RAM.

    async function loudnessMatchMushraStimuli(onProgress = null) {
      if (!mushraState.referencePreset || !mushraState.stimuli.length) return false;
      const seq = ++mushraState.lufsMatchSeq;
      const badgeEl = document.getElementById("mushraStatusBadge");

      if (!audioEngine.trackLoaded || audioEngine.activeTrackIdx < 0) {
        mushraState.lufsMatched = false;
        mushraState.lufsMatching = false;
        return false;
      }

      const trackIdx = audioEngine.activeTrackIdx;
      const track = audioEngine.tracks[trackIdx];

      // Return cached equalized tracks & LUFS values immediately if already computed for this track
      const cachedForTrack = mushraState.trackCache[trackIdx];
      if (cachedForTrack && cachedForTrack.trackName === track.name && cachedForTrack.stimulusSetId === mushraState.stimulusSetId && cachedForTrack.stimuli.length === mushraState.stimuli.length) {
        mushraState.refLufs = cachedForTrack.refLufs;
        mushraState.refCachedBuffer = cachedForTrack.refCachedBuffer;
        for (let i = 0; i < mushraState.stimuli.length; i++) {
          const s = mushraState.stimuli[i];
          const c = cachedForTrack.stimuli[i];
          s.lufsBeforeMatch = c.lufsBeforeMatch;
          s.lufsMatchGainDb = c.lufsMatchGainDb;
          s.lufsAfterMatch = c.lufsAfterMatch;
          s.cachedBuffer = c.cachedBuffer;
        }
        mushraState.lufsMatched = true;
        mushraState.lufsMatching = false;
        mushraState.lufsTrackName = track.name;
        if (badgeEl) {
          const audLabel = mushraState.auditionKey === "REF" ? "REF" : `Stimulus ${mushraState.auditionKey || "REF"}`;
          badgeEl.textContent = `Blind test — ${audLabel} · ITU-R BS.1770 (${mushraState.refLufs.toFixed(1)} LUFS)`;
        }
        if (audioEngine.ctx) await rebuildAudioDspChain();
        if (mushraState.revealed) revealAndAnalyzeMushra();
        return true;
      }

      mushraState.lufsMatching = true;
      mushraState.lufsMatched = false;
      if (badgeEl) {
        badgeEl.textContent = `Measuring LUFS (ITU-R BS.1770) on "${track.name}"...`;
      }

      try {
        const decoded = await getDecodedTrackBuffer(trackIdx);
        if (seq !== mushraState.lufsMatchSeq || !decoded) return false;

        const totalSteps = 1 + mushraState.stimuli.length;
        if (onProgress) onProgress(0, totalSteps, "REF");
        if (badgeEl) badgeEl.textContent = `Matching loudness (ITU-R BS.1770): 1/${totalSteps} (REF)...`;
        const refRes = await renderPresetAndMeasureLufs(decoded, mushraState.referencePreset, mushraState.mode === "eq" ? null : mushraState.referenceBrir);
        if (seq !== mushraState.lufsMatchSeq) return false;
        const refLufs = refRes.lufs;
        mushraState.refLufs = refLufs;
        mushraState.refCachedBuffer = null; // rendered buffer dropped (see note above)
        if (onProgress) onProgress(1, totalSteps, "REF");

        // Renders are independent per stimulus and offline rendering is
        // deterministic, so batches render concurrently (verified
        // sample-identical); match gains are recorded in stimulus order
        // and applied live at audition (no baked buffers retained).
        const bytesPerRender = Math.max(1, decoded.length * decoded.numberOfChannels * 4);
        const batchSize = Math.max(1, Math.min(4, Math.floor((256 * 1024 * 1024) / bytesPerRender)));
        for (let start = 0; start < mushraState.stimuli.length; start += batchSize) {
          const batch = mushraState.stimuli.slice(start, start + batchSize);
          if (badgeEl) badgeEl.textContent = `Matching loudness (ITU-R BS.1770): ${start + 2}/${totalSteps} (${batch[0].key})...`;
          const results = await Promise.all(batch.map((s) => renderPresetAndMeasureLufs(decoded, s.preset, s.brirRef || null)));
          if (seq !== mushraState.lufsMatchSeq) return false;

          for (let k = 0; k < batch.length; k++) {
            const s = batch[k];
            const stimLufs = results[k].lufs;
            s.lufsBeforeMatch = stimLufs;
            if (isFinite(refLufs) && isFinite(stimLufs) && refLufs > -65 && stimLufs > -65) {
              s.lufsMatchGainDb = Math.max(-24, Math.min(24, refLufs - stimLufs));
              s.lufsAfterMatch = stimLufs + s.lufsMatchGainDb;
            } else {
              s.lufsMatchGainDb = 0.0;
              s.lufsAfterMatch = stimLufs;
            }
            s.cachedBuffer = null; // gain applied live at audition, not baked
            if (onProgress) onProgress(start + k + 2, totalSteps, s.key);
          }
        }

        mushraState.trackCache[trackIdx] = {
          stimulusSetId: mushraState.stimulusSetId,
          trackName: track.name,
          refLufs,
          refCachedBuffer: mushraState.refCachedBuffer,
          stimuli: mushraState.stimuli.map((s) => ({
            lufsBeforeMatch: s.lufsBeforeMatch,
            lufsMatchGainDb: s.lufsMatchGainDb,
            lufsAfterMatch: s.lufsAfterMatch,
            cachedBuffer: s.cachedBuffer
          }))
        };

        mushraState.lufsMatched = true;
        mushraState.lufsMatching = false;
        mushraState.lufsTrackName = track.name;
        if (badgeEl) {
          const audLabel = mushraState.auditionKey === "REF" ? "REF" : `Stimulus ${mushraState.auditionKey || "REF"}`;
          badgeEl.textContent = `Blind test — ${audLabel} · ITU-R BS.1770 (${refLufs.toFixed(1)} LUFS)`;
        }

        if (audioEngine.ctx) await rebuildAudioDspChain();
        if (mushraState.revealed) revealAndAnalyzeMushra();
        return true;
      } catch (err) {
        if (seq !== mushraState.lufsMatchSeq) return false;
        mushraState.lufsMatching = false;
        console.warn("LUFS matching failed:", err);
        showToast(`LUFS matching error: ${err.message}`, "error");
        return false;
      }
    }

    function getMushraScoreBandLabel(score) {
      if (score >= 80) return { label: "Excellent", cls: "text-emerald-300" };
      if (score >= 60) return { label: "Good", cls: "text-sky-300" };
      if (score >= 40) return { label: "Fair", cls: "text-amber-300" };
      if (score >= 20) return { label: "Poor", cls: "text-orange-300" };
      return { label: "Bad", cls: "text-rose-300" };
    }

    function clonePresetClean(src) {
      if (!src) return { name: "MUSHRA Baseline", pipeline: [] };
      const c = JSON.parse(JSON.stringify(src));
      if (!Array.isArray(c.pipeline)) c.pipeline = [];
      return c;
    }

    function appendTuningSectionToPreset(presetObj, sectionTitle, bands) {
      presetObj.pipeline.push({
        name: "Section",
        enabled: true,
        parameters: { cm: sectionTitle }
      });
      const peq = { name: "15Band PEQ", enabled: true, parameters: { mg: 0 } };
      normalizePeqStageParameters(peq);
      bands.slice(0, 15).forEach((b, idx) => {
        peq.parameters[`e${idx}`] = true;
        peq.parameters[`t${idx}`] = b.t || "pk";
        peq.parameters[`f${idx}`] = b.f;
        peq.parameters[`g${idx}`] = b.g;
        peq.parameters[`q${idx}`] = b.q;
      });
      presetObj.pipeline.push(peq);
      return presetObj;
    }

    /**
     * Evaluates a candidate MUSHRA preset analytically against the current headphone + BRIR + APO chain
     * across 5 perceptual bands: Bass (20-200), Mids (200-2k), EarGain (2-3.5k), Presence (3.5-6.5k), Air (6.5-16k).
     */
    function analyzePresetMetrics(candidatePreset) {
      const fs = state.sampleRate || 48000;
      const N = 256;
      const freqs = new Float64Array(N);
      for (let i = 0; i < N; i++) freqs[i] = 20.0 * Math.pow(1000.0, i / (N - 1));
      let arrL = (typeof evalPchipBatchWasm === "function" && evalPchipBatchWasm(state.iemPointsL, freqs)) || null;
      let arrR = (typeof evalPchipBatchWasm === "function" && evalPchipBatchWasm(state.iemPointsR, freqs)) || null;
      if (!arrL) {
        const ev = createLogPchipInterpolator(state.iemPointsL);
        arrL = new Float64Array(N);
        for (let i = 0; i < N; i++) arrL[i] = ev(freqs[i]);
      }
      if (!arrR) {
        const ev = createLogPchipInterpolator(state.iemPointsR);
        arrR = new Float64Array(N);
        for (let i = 0; i < N; i++) arrR[i] = ev(freqs[i]);
      }

      if (candidatePreset?.pipeline) {
        let secOn = true;
        for (const st of candidatePreset.pipeline) {
          if (st.name === "Section") { secOn = st.enabled !== false; continue; }
          if (!st.enabled || !secOn) continue;
          const p = st.parameters || {};
          if (st.name === "Volume") {
            const vl = Number(p.vl) || 0;
            if (Math.abs(vl) > 1e-6) {
              for (let i = 0; i < N; i++) { arrL[i] += vl; arrR[i] += vl; }
            }
          } else if (st.name === "Tilt EQ") {
            const sl = Number(p.sl) || 0;
            const pivot = Math.max(1.0, Number(p.f0) || 1000.0);
            if (Math.abs(sl) > 1e-6) {
              const shelfFreqs = [28, 79, 224, 632, 1789, 5060, 14310];
              const shelfGainDb = Math.max(-24, Math.min(24, 1.5 * sl));
              const shelves = shelfFreqs.map((fc) => computeFirstOrderShelfCoeffs(fc, shelfGainDb, fs));
              let c1k = 0;
              for (const s of shelves) c1k += evalFirstOrderIirMagDb(s, 1000.0, fs);
              const trimDb = Math.max(-36, Math.min(36, sl * Math.log2(1000.0 / pivot) - c1k));
              let tiltDone = false;
              if (typeof evalTiltGridDbWasm === "function") {
                const tiltDb = new Float64Array(N);
                const coeffFlat = new Float64Array(shelves.length * 3);
                shelves.forEach((s, i) => { coeffFlat[i * 3] = s.b0; coeffFlat[i * 3 + 1] = s.b1; coeffFlat[i * 3 + 2] = s.a1; });
                tiltDone = evalTiltGridDbWasm(coeffFlat, trimDb, freqs, fs, tiltDb);
                if (tiltDone) for (let i = 0; i < N; i++) { arrL[i] += tiltDb[i]; arrR[i] += tiltDb[i]; }
              }
              if (!tiltDone) for (let i = 0; i < N; i++) {
                let db = trimDb;
                for (const s of shelves) db += evalFirstOrderIirMagDb(s, freqs[i], fs);
                arrL[i] += db; arrR[i] += db;
              }
            }
          } else if (st.name === "15Band PEQ" || st.name === "PEQ") {
            const ch = st.channel === "L" || st.channel === "R" ? st.channel : "BOTH";
            const applyL = ch === "BOTH" || ch === "L";
            const applyR = ch === "BOTH" || ch === "R";
            const mg = Number(p.mg) || 0;
            if (mg !== 0) {
              for (let i = 0; i < N; i++) {
                if (applyL) arrL[i] += mg;
                if (applyR) arrR[i] += mg;
              }
            }
            for (let b = 0; b < 15; b++) {
              if (!p[`e${b}`]) continue;
              const t = (p[`t${b}`] || "pk").toLowerCase();
              const isNoGain = NON_GAIN_FILTER_TYPES.has(t);
              const gVal = isNoGain ? 0 : (Number(p[`g${b}`]) || 0);
              if (!isNoGain && Math.abs(gVal) < 1e-6) continue;
              const c = computeBiquadCoeffs(t, p[`f${b}`] || 1000, gVal, p[`q${b}`] || 1.0, fs);
              accumulateBiquadDbGridFreqs(c, freqs, fs, [
                ...(applyL ? [arrL] : []),
                ...(applyR ? [arrR] : [])
              ]);
            }
          }
        }
      }

      flushBrirAnalysis();
      const irStage = candidatePreset?.pipeline?.find((s) => s.name === "IR Reverb");
      if (state.brirLoaded && state.brirGridSpectra && (!irStage || isPipelineStageEffectivelyEnabled(irStage, candidatePreset))) {
        const wet = Math.max(0, Math.min(1, state.dwPercent / 100.0));
        const dry = 1.0 - wet;
        const irWetDb = irStage?.parameters && typeof irStage.parameters.dw === "number" ? Math.max(-96, Math.min(12, irStage.parameters.dw)) : 0.0;
        const wetLin = wet * (irWetDb <= -96 ? 0.0 : Math.pow(10.0, irWetDb / 20.0));
        const sp = state.brirGridSpectra;
        const nSq = (state.brirNormLinear || 1.0) ** 2;
        for (let i = 0; i < N; i++) {
          const gIdx = Math.min(GRID_SIZE - 1, Math.round((i / (N - 1)) * (GRID_SIZE - 1)));
          const wL = (sp.LL.magSq[gIdx] + sp.RL.magSq[gIdx]) * nSq;
          const wR = (sp.RR.magSq[gIdx] + sp.LR.magSq[gIdx]) * nSq;
          arrL[i] += 10.0 * fastLog10(Math.max(1e-30, dry * dry + wetLin * wetLin * wL));
          arrR[i] += 10.0 * fastLog10(Math.max(1e-30, dry * dry + wetLin * wetLin * wR));
        }
      }

      let sL1k = 0, sR1k = 0, c1k = 0;
      for (let i = 0; i < N; i++) {
        if (freqs[i] >= 891 && freqs[i] <= 1122) {
          sL1k += arrL[i];
          sR1k += arrR[i];
          c1k++;
        }
      }
      const refL = c1k ? sL1k / c1k : 0;
      const refR = c1k ? sR1k / c1k : 0;
      const trim = state.offsetTrimDb || 0;

      const evalTarget = getActiveSpeakerTargetEvaluator();

      let sumSqErr = 0;
      let maxOver = 0, maxOverFreq = 0;
      let bassSum = 0, bassCnt = 0;
      let subBassSum = 0, subBassCnt = 0;
      let midBassSum = 0, midBassCnt = 0;
      let midSum = 0, midCnt = 0;
      let earSum = 0, earCnt = 0;
      let presSum = 0, presCnt = 0;
      let airSum = 0, airCnt = 0;
      const deltaFromMid = new Float64Array(N);

      for (let i = 0; i < N; i++) {
        const f = freqs[i];
        const yL = arrL[i] - (state.anchorMode === "raw" ? 0 : refL) + trim;
        const yR = arrR[i] - (state.anchorMode === "raw" ? 0 : refR) + trim;
        const avg = 0.5 * (yL + yR);
        const tgt = evalTarget(f);
        const diff = avg - tgt;
        sumSqErr += diff * diff;
        if (diff > maxOver) { maxOver = diff; maxOverFreq = f; }
        deltaFromMid[i] = diff;
        if (f <= 200) { bassSum += diff; bassCnt++; }
        if (f <= 85) { subBassSum += diff; subBassCnt++; }
        else if (f <= 200) { midBassSum += diff; midBassCnt++; }
        if (f > 200 && f <= 2000) { midSum += diff; midCnt++; }
        else if (f > 2000 && f <= 3500) { earSum += diff; earCnt++; }
        else if (f > 3500 && f <= 6500) { presSum += diff; presCnt++; }
        else if (f > 6500 && f <= 16000) { airSum += diff; airCnt++; }
      }

      return {
        freqs,
        deltaFromMid,
        targetRmseDb: Math.sqrt(sumSqErr / N),
        bassDelta: bassCnt ? bassSum / bassCnt : 0,
        subBassDelta: subBassCnt ? subBassSum / subBassCnt : 0,
        midBassDelta: midBassCnt ? midBassSum / midBassCnt : 0,
        midDelta: midCnt ? midSum / midCnt : 0,
        earDelta: earCnt ? earSum / earCnt : 0,
        presDelta: presCnt ? presSum / presCnt : 0,
        airDelta: airCnt ? airSum / airCnt : 0,
        maxOver,
        maxOverFreq
      };
    }

    function makeShelfBias(f, fc, gainDb, isHigh = false) {
      if (typeof appShelfBias === "function") {
        const w = appShelfBias(f, fc, gainDb, isHigh);
        if (w !== null && w !== undefined) return w;
      }
      const ratio = isHigh ? f / fc : fc / f;
      return gainDb / (1.0 + Math.pow(Math.max(1e-4, ratio), -2.4));
    }

    function makeBellBias(f, f0, gainDb, q = 1.1) {
      if (typeof appBellBias === "function") {
        const w = appBellBias(f, f0, gainDb, q);
        if (w !== null && w !== undefined) return w;
      }
      const oct = Math.log2(Math.max(1e-4, f) / f0);
      const bw = 1.0 / Math.max(0.25, q);
      return gainDb * Math.exp(-0.5 * (oct / (0.65 * bw)) ** 2);
    }

    function buildBiasedAutoEqVariant(refPreset, name, biasFn) {
      state.preset = clonePresetClean(refPreset);
      streamlineMainCorrectionsToBounds({ targetBiasFn: biasFn, silent: true });
      const out = clonePresetClean(state.preset);
      out.name = name;
      return out;
    }

    /**
     * Generates 12 comprehensive MUSHRA variations (A-L) by re-solving the broad
     * Main Corrections filters directly toward distinct target curves/tilts/shelves
     * while strictly enforcing all Auto EQ exemptions (Q > 3.0 resonance peaks,
     * >= 4 kHz HpTF adjustments, >= 6 dB specific tweaks, and non-gain filters).
     */
    function buildMushraEqVariantSpecs(refPreset) {
      const refMetrics = analyzePresetMetrics(refPreset);
      const peakFreq = refMetrics.maxOver > 1.0 && refMetrics.maxOverFreq >= 3500
        ? Math.round(Math.min(14000, refMetrics.maxOverFreq))
        : 7800;
      const peakCut = refMetrics.maxOver > 1.5
        ? -Math.min(5.0, Math.round(refMetrics.maxOver * 7) / 10)
        : -2.8;

      return [
        {
          id: "ref",
          name: "Hidden Reference (Current Preset)",
          description: "Unmodified preloaded EffeTune preset + BRIR + APO chain.",
          preset: refPreset,
          profile: null
        },
        {
          id: "centered",
          name: "Bounds-Centered (Auto EQ)",
          description: "Broad Main Corrections solved to active speaker target (Q > 3.0 & ≥ 4 kHz HpTF preserved).",
          biasFn: null,
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "bass_sub",
          name: "Target: Sub-Bass Shelf (60 Hz, +2.6 dB)",
          description: "Re-solved broad EQ toward a 60 Hz sub-bass shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 60, 2.6, false),
          profile: { tilt: 0, bassDb: 2.6, bassFc: 60, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "bass_mid",
          name: "Target: Mid-Bass Shelf (145 Hz, +2.4 dB)",
          description: "Re-solved broad EQ toward a 145 Hz punchy mid-bass shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 145, 2.4, false),
          profile: { tilt: 0, bassDb: 2.4, bassFc: 145, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "tilt_warm",
          name: "Target: Warm Tilt (-0.6 dB/oct)",
          description: "Re-solved broad EQ to a -0.6 dB/oct downward tilted speaker target (HpTF/peaks preserved).",
          biasFn: (f) => -0.6 * Math.log2(f / 1000.0),
          profile: { tilt: -0.6, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "tilt_bright",
          name: "Target: Bright Tilt (+0.6 dB/oct)",
          description: "Re-solved broad EQ to a +0.6 dB/oct upward tilted speaker target (HpTF/peaks preserved).",
          biasFn: (f) => 0.6 * Math.log2(f / 1000.0),
          profile: { tilt: 0.6, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "upper_mid_fwd",
          name: "Target: Forward Upper-Mid (+2.0 dB @ 2.6k)",
          description: "Re-solved broad EQ with +2.0 dB vocal/ear-gain target (HpTF/peaks preserved).",
          biasFn: (f) => makeBellBias(f, 2600, 2.0, 1.1),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 2.0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "upper_mid_relax",
          name: "Target: Relaxed Upper-Mid (-2.0 dB @ 2.8k)",
          description: "Re-solved broad EQ with -2.0 dB relaxed pinna target (HpTF/peaks preserved).",
          biasFn: (f) => makeBellBias(f, 2800, -2.0, 1.1),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: -2.0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "treble_shelf_low",
          name: "Target: Smooth Treble Shelf (-2.2 dB @ 4.8k)",
          description: "Re-solved broad EQ toward a -2.2 dB lower-treble shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 4800, -2.2, true),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: -2.2, trebFc: 4800 }
        },
        {
          id: "treble_shelf_air",
          name: "Target: Extended Air Shelf (+2.5 dB @ 9k)",
          description: "Re-solved broad EQ toward a +2.5 dB upper-air shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 9000, 2.5, true),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 2.5, trebFc: 9000 }
        },
        {
          id: "peaks_tamed",
          name: `Target: Peak Tamed (${peakCut.toFixed(1)} dB @ ${(peakFreq / 1000).toFixed(1)}k)`,
          description: `Re-solved broad EQ with ${peakCut.toFixed(1)} dB suppression around ${peakFreq} Hz while keeping reference resonance filters.`,
          biasFn: (f) => makeBellBias(f, peakFreq, peakCut, 2.2),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: peakCut * 0.4, trebFc: peakFreq }
        }
      ];
    }

    async function generateMushraVariations() {
      if (!audioEngine.trackLoaded || audioEngine.activeTrackIdx < 0) {
        showToast("Load a test track first — stimuli are matched to ITU-R BS.1770.", "warn");
        return;
      }
      if (mushraState.lufsMatching) return;
      const refPreset = clonePresetClean(state.preset);
      refPreset.name = `${refPreset.name || "Preset"} (Reference)`;
      const savedPreset = clonePresetClean(state.preset);
      const specs = buildMushraEqVariantSpecs(refPreset);

      // Build each biased variant cleanly with Auto EQ exemptions
      const rawList = specs.map((sp) => {
        if (sp.preset) return sp;
        return {
          ...sp,
          preset: buildBiasedAutoEqVariant(refPreset, sp.name, sp.biasFn)
        };
      });

      // Restore user's live UI preset immediately
      state.preset = savedPreset;
      syncSlotCardVisuals();
      renderUtilityPipelineList();
      renderPeqWorkbench();
      recalculateAll();

      // 12. Anchor
      const anchorMode = document.getElementById("mushraAnchorMode").value;
      let anchorPreset;
      let anchorDesc;
      if (anchorMode === "dry") {
        anchorPreset = { name: "Dry Un-EQ'd Anchor", pipeline: [] };
        anchorDesc = "Dry un-equalized pass-through anchor (no EffeTune PEQ/reverb).";
      } else {
        const cutoff = anchorMode === "lp7000" ? 7000 : 3500;
        anchorPreset = clonePresetClean(refPreset);
        anchorPreset.name = `ITU Anchor (${cutoff / 1000} kHz LP)`;
        appendTuningSectionToPreset(anchorPreset, "MUSHRA ITU Anchor", [
          { t: "lp", f: cutoff, g: 0, q: 0.707 },
          { t: "pk", f: 1200, g: -3.2, q: 0.9 }
        ]);
        anchorDesc = `ITU-R BS.1534 bandwidth-limited (${cutoff} Hz LP + mid-scoop) low-anchor.`;
      }
      rawList.push({
        id: "anchor",
        name: anchorPreset.name,
        description: anchorDesc,
        preset: anchorPreset,
        profile: null
      });

      for (let i = rawList.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rawList[i], rawList[j]] = [rawList[j], rawList[i]];
      }

      const keys = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"];
      mushraState.mode = "eq";
      mushraState.stimulusSetId++;
      mushraState.referenceBrir = null;
      mushraState.referencePreset = refPreset;
      mushraState.active = false;
      mushraState.revealed = false;
      mushraState.auditionKey = null;
      mushraState.refLufs = null;
      mushraState.refCachedBuffer = null;
      mushraState.lufsMatched = false;
      mushraState.trackCache = {};
      mushraState.stimuli = rawList.map((item, i) => ({
        key: keys[i],
        id: item.id,
        name: item.name,
        description: item.description,
        preset: item.preset,
        profile: item.profile,
        lufsBeforeMatch: null,
        lufsMatchGainDb: 0.0,
        lufsAfterMatch: null,
        cachedBuffer: null,
        score: 50
      }));

      const genBtn = document.getElementById("mushraGenerateBtn");
      const emptyState = document.getElementById("mushraEmptyState");
      const emptyTitle = document.getElementById("mushraEmptyTitle");
      const emptySub = document.getElementById("mushraEmptySub");
      const progWrap = document.getElementById("mushraPrepProgressWrap");
      const progBar = document.getElementById("mushraPrepProgressBar");
      const progText = document.getElementById("mushraPrepProgressText");

      genBtn.disabled = true;
      genBtn.textContent = "Calculating LUFS (0/13)...";
      emptyState.classList.remove("hidden");
      document.getElementById("mushraDeckGrid").classList.add("hidden");
      document.getElementById("mushraResultsPanel").classList.add("hidden");
      document.getElementById("mushraListenRefBtn").classList.add("hidden");
      document.getElementById("mushraRevealBtn").classList.add("hidden");
      document.getElementById("mushraExitAuditionBtn").classList.add("hidden");
      emptyTitle.textContent = "Rendering & matching loudness...";
      emptySub.textContent = "Measuring ITU-R BS.1770 LUFS and caching tracks — the test starts when this finishes.";
      progWrap.classList.remove("hidden");
      progBar.style.width = "0%";
      progText.textContent = "0/13 rendered";

      const ok = await loudnessMatchMushraStimuli((done, total, label) => {
        const pct = Math.round((done / total) * 100);
        genBtn.textContent = `Calculating LUFS (${done}/${total})...`;
        progBar.style.width = `${pct}%`;
        progText.textContent = `${done}/${total} rendered (${label})`;
      });

      genBtn.disabled = false;
      genBtn.textContent = "Generate & Shuffle Variations";
      progWrap.classList.add("hidden");

      if (!ok) {
        emptyTitle.textContent = "Ready to generate";
        emptySub.textContent = "Load a track (preset, headphone FR and BRIR are optional), then press Generate. Stimuli are loudness-matched (ITU-R BS.1770).";
        return;
      }

      mushraState.active = true;
      mushraState.auditionKey = "REF";
      emptyState.classList.add("hidden");
      document.getElementById("mushraDeckGrid").classList.remove("hidden");
      document.getElementById("mushraListenRefBtn").classList.remove("hidden");
      document.getElementById("mushraRevealBtn").classList.remove("hidden");
      document.getElementById("mushraExitAuditionBtn").classList.remove("hidden");
      document.getElementById("mushraStatusBadge").textContent = `Blind test (12 stimuli A–L) — REF · ITU-R BS.1770 (${mushraState.refLufs.toFixed(1)} LUFS)`;

      renderMushraDeck();
      if (audioEngine.ctx) await rebuildAudioDspChain();
      showToast(`12 stimuli ready (matched to ${mushraState.refLufs.toFixed(2)} LUFS).`, "success");
    }

    /* ========================================================================
       MUSHRA MODE 2: ROOM/LISTENER VARIATIONS (preset constant, BRIR varies)
       ======================================================================== */

    function mushraShuffleInPlace(arr, rng) {
      const rand = rng || Math.random;
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    }

    function mushraSample(pool, n, rng) {
      return mushraShuffleInPlace([...pool], rng).slice(0, Math.max(0, n));
    }

    // FNV-1a hash -> mulberry32 stream. Same seed string = same stream.
    function mushraSeededRng(seedStr) {
      let h = 2166136261;
      const s = String(seedStr);
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      let a = h >>> 0;
      return function () {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    function mushraRngFromInput(suffix = "") {
      const v = document.getElementById("mushraBrirSeed")?.value?.trim();
      return v ? mushraSeededRng(v + suffix) : Math.random;
    }

    function mushraSeedFromInput() {
      const v = document.getElementById("mushraBrirSeed")?.value?.trim();
      return v || null;
    }

    function mushraUserSofaListenerRef(sofa) {
      if (!sofa) return null;
      const baseKey = sofa.loadedListenerKey || `user|${sofa.name || "sofa"}`;
      return {
        type: "user_sofa",
        datasetId: "user_sofa",
        datasetName: "User SOFA (local)",
        listenerId: `${baseKey}|${sofa.nMeasurements ?? "?"}x${sofa.irLen ?? "?"}@${sofa.fs ?? "?"}`,
        listenerName: sofa.name || baseKey,
        sofaData: sofa
      };
    }

    // Current ASH-tab listener as a fixed-listener reference. A User SOFA is
    // accepted only when the uploaded SOFA object is actually loaded.
    function mushraCurrentAshListenerRef() {
      const ltEl = document.getElementById("ashListenerTypeSelect");
      if (!ltEl) return null;
      if (ltEl.value === "user_sofa") {
        const sofa = ashState.loadedListenerSofa;
        return sofa && String(sofa.loadedListenerKey || "").startsWith("user|")
          ? mushraUserSofaListenerRef(sofa)
          : null;
      }
      const list = ltEl.value === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const ds = (list || []).find((d) => d.id === document.getElementById("ashDatasetSelect")?.value) || list?.[0];
      const listener = ds?.listeners?.[parseInt(document.getElementById("ashListenerSelect")?.value, 10)];
      if (!ds || !listener) return null;
      return { type: ltEl.value, datasetId: ds.id, datasetName: ds.name, listenerId: listener.id, listenerName: listener.name };
    }

    // Effective fixed listener: MUSHRA-panel local SOFA file when selected,
    // otherwise the current ASH-tab listener (catalog or User SOFA).
    function mushraFixedListenerRef() {
      const src = document.getElementById("mushraFixedListenerSource")?.value;
      if (src === "file") {
        return mushraState.fixedUserSofa ? mushraUserSofaListenerRef(mushraState.fixedUserSofa.sofa) : null;
      }
      return mushraCurrentAshListenerRef();
    }

    function mushraCurrentAshSpace() {
      const id = document.getElementById("ashSpaceSelect")?.value;
      return ashState.spaces.find((s) => s.id === id) || ashState.spaces[0] || null;
    }

    const MUSHRA_ASH_CONSTANT_IDS = [
      "ashSampleRateSelect", "ashDirectGainSlider", "ashFlAzimSelect", "ashFlElevSelect", "ashFlGainInput",
      "ashFrAzimSelect", "ashFrElevSelect", "ashFrGainInput", "ashSpeakerAngleSelect", "ashRoomTargetSelect",
      "ashDriverEarSelect", "ashLoudnessSelect", "ashHpRolloffCheck", "ashLfExtSelect", "ashDirCorrectionSelect",
      "advGeneralFirLen", "advSpatialRes", "advForceSymmetry", "advDirectPolarity", "advLfNoiseSupp",
      "advSuppCutoff", "advZeroPhaseSupp", "advEarlyReflDelay", "advCalibMethod", "advCalibFactor",
      "advCalibSmoothN", "advCalibLowHz", "advCalibHighHz", "advTailCropDb", "advMaxOutLen", "advZeroPhaseLfExt",
      "channelMapSelect"
    ];

    function mushraAshConstantsKey() {
      return MUSHRA_ASH_CONSTANT_IDS.map((id) => {
        const el = document.getElementById(id);
        if (!el) return "";
        return el.type === "checkbox" ? (el.checked ? "1" : "0") : String(el.value ?? "");
      }).join("|");
    }

    function mushraBrirComboKey(spaceId, listenerRef) {
      return `${spaceId}|${listenerRef.type}|${listenerRef.datasetId}|${listenerRef.listenerId}`;
    }

    function mushraRoomPool() {
      const cat = document.getElementById("mushraRoomCategory")?.value || "all";
      const rtMin = parseFloat(document.getElementById("mushraRoomRt60Min")?.value);
      const rtMax = parseFloat(document.getElementById("mushraRoomRt60Max")?.value);
      const lo = isFinite(rtMin) ? rtMin : 0;
      const hi = isFinite(rtMax) ? rtMax : 3;
      return ashState.spaces.filter((sp) => {
        if (cat.startsWith("col:")) {
          const want = cat.slice(4);
          if (!(sp.col1 === want || sp.col2 === want)) return false;
        } else if (cat.startsWith("cat:")) {
          if (sp.category !== cat.slice(4)) return false;
        }
        const rt = sp.rt60 || 0;
        return rt >= lo && rt <= hi;
      });
    }

    // Local SOFA available as a variable candidate: panel picker first, else
    // an ASH-tab User SOFA when that type is active.
    function mushraAvailableUserSofaRef() {
      if (mushraState.fixedUserSofa?.sofa) return mushraUserSofaListenerRef(mushraState.fixedUserSofa.sofa);
      const lt = document.getElementById("ashListenerTypeSelect")?.value;
      if (lt === "user_sofa") {
        const sofa = ashState.loadedListenerSofa;
        if (sofa && String(sofa.loadedListenerKey || "").startsWith("user|")) return mushraUserSofaListenerRef(sofa);
      }
      return null;
    }

    // Listeners with at least one plausible fetch path (SOFA URL / alt / repo NPY).
    function mushraListenerPool() {
      const type = document.getElementById("mushraListenerType")?.value || "dummy";
      const dsFilter = document.getElementById("mushraListenerDataset")?.value || "all";
      const list = type === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const out = [];
      for (const ds of list || []) {
        if (dsFilter !== "all" && ds.id !== dsFilter) continue;
        for (const l of ds.listeners || []) {
          if (l.url || l.urlAlt || l.npyPath) {
            out.push({ type, datasetId: ds.id, datasetName: ds.name, listenerId: l.id, listenerName: l.name });
          }
        }
      }
      if (document.getElementById("mushraIncludeUserSofa")?.checked) {
        const sofaRef = mushraAvailableUserSofaRef();
        if (sofaRef && !out.some((l) => l.listenerId === sofaRef.listenerId)) out.push(sofaRef);
      }
      return out;
    }

    function mushraMakeRandomCombo(dimension, fixedSpace, fixedListener, roomPool, listenerPool, excludeKeys, rng) {
      const rand = rng || Math.random;
      for (let attempt = 0; attempt < 200; attempt++) {
        const space = dimension === "listeners" ? fixedSpace : roomPool[Math.floor(rand() * roomPool.length)];
        const listener = dimension === "rooms" ? fixedListener : listenerPool[Math.floor(rand() * listenerPool.length)];
        if (!space || !listener) return null;
        const key = mushraBrirComboKey(space.id, listener);
        if (excludeKeys.has(key)) continue;
        excludeKeys.add(key);
        return { space, listener, comboKey: key };
      }
      return null;
    }

    function drawMushraBrirPoolDraft() {
      const preview = document.getElementById("mushraBrirPoolPreview");
      const source = document.getElementById("mushraBrirSource")?.value || "ash";
      mushraState.brirPoolDraft = [];
      if (source === "files") {
        const files = mushraState.brirPoolFiles || [];
        if (preview) {
          preview.innerHTML = files.length
            ? files.map((f) => `<div>• ${f.name}</div>`).join("")
            : `<div class="text-slate-400/80">No BRIR files added yet.</div>`;
        }
        return [];
      }
      const dimension = document.getElementById("mushraBrirDimension")?.value || "rooms";
      const count = parseInt(document.getElementById("mushraBrirCount")?.value, 10) || 8;
      const fixedSpace = mushraCurrentAshSpace();
      const fixedListener = mushraFixedListenerRef();
      const fail = (msg) => {
        if (preview) preview.innerHTML = `<div class="text-rose-300">${msg}</div>`;
        return [];
      };
      if (!fixedSpace) return fail("No acoustic space selected in the ASH tab.");
      if (!fixedListener) return fail("Fixed listener unavailable: pick a Dummy/Human listener in the ASH tab, upload a User SOFA there, or choose a local SOFA file above.");
      const roomPool = mushraRoomPool();
      const listenerPool = mushraListenerPool();
      if (dimension !== "listeners" && !roomPool.length) return fail("Room pool is empty for the selected filters/RT60 range.");
      if (dimension !== "rooms" && !listenerPool.length) return fail("Listener pool is empty for the selected type/dataset.");
      const refKey = mushraBrirComboKey(fixedSpace.id, fixedListener);
      const exclude = new Set([refKey]);
      const combos = [];
      const need = Math.max(0, count - 2); // REF + anchor occupy two slots
      const drawRng = mushraRngFromInput();
      mushraState.brirSeedUsed = mushraSeedFromInput();
      for (let i = 0; i < need; i++) {
        const c = mushraMakeRandomCombo(dimension, fixedSpace, fixedListener, roomPool, listenerPool, exclude, drawRng);
        if (!c) break;
        combos.push(c);
      }
      if (combos.length < need) return fail(`Pool too small: drew ${combos.length}/${need} combos — widen the filters.`);
      mushraState.brirPoolDraft = combos;
      if (preview) {
        const refLine = `<div class="text-sky-300">REF: ${fixedSpace.id} × ${fixedListener.listenerName || fixedListener.listenerId}</div>`;
        preview.innerHTML = refLine + combos.map((c) =>
          `<div>• ${c.space.id} ${c.space.name} (RT60 ${(c.space.rt60 || 0).toFixed(2)}s) × ${c.listener.listenerName || c.listener.listenerId} <span class="text-slate-500">[${c.listener.datasetName}]</span></div>`
        ).join("");
      }
      return combos;
    }

    function populateMushraBrirFilterOptions() {
      try { void ashState; } catch (_) { return; } // ASH scripts not loaded yet
      const catSel = document.getElementById("mushraRoomCategory");
      if (catSel && catSel.dataset.populated !== "1") {
        catSel.dataset.populated = "1";
        const cols = new Set();
        const cats = new Set();
        for (const sp of ashState.spaces) {
          if (sp.col1) cols.add(sp.col1);
          if (sp.col2) cols.add(sp.col2);
          if (sp.category) cats.add(sp.category);
        }
        catSel.innerHTML = `<option value="all">All spaces</option>`
          + [...cols].sort().map((c) => `<option value="col:${c}">Collection: ${c}</option>`).join("")
          + [...cats].sort().map((c) => `<option value="cat:${c}">Category: ${c}</option>`).join("");
      }
      const lt = document.getElementById("mushraListenerType")?.value || "dummy";
      const dsSel = document.getElementById("mushraListenerDataset");
      if (dsSel) {
        const list = lt === "human" ? ashState.datasets.human : ashState.datasets.dummy;
        const prev = dsSel.value;
        dsSel.innerHTML = `<option value="all">All datasets (${lt === "human" ? "human" : "dummy"})</option>`
          + (list || []).map((d) => `<option value="${d.id}">${d.name}</option>`).join("");
        if (prev && [...dsSel.options].some((o) => o.value === prev)) dsSel.value = prev;
      }
    }

    /**
     * Synthesize one ASH combo by driving the existing UI synth, then restoring
     * every piece of global state it touches. Bit-identical to pressing the
     * ASH Synthesize button with these selections (no DSP code is duplicated).
     * Returns { channels, fs, fileName } or null on failure.
     */
    async function synthesizeAshComboBrir(space, listenerRef) {
      const STATE_KEYS = ["sampleRate", "brirNumChannels", "brirLengthSamples", "brirRawChannels", "brirLoaded",
        "brirFileName", "brirExportScale", "brirMaxAmpEst", "brirAvgMagBLf", "brirCropSamples", "brirProvenance",
        "brirGridSpectra", "brirTelemetry", "brirNormLinear", "brirFftSize", "brirPreparedFromPreset", "brirTimeWindow"];
      const SELECT_IDS = ["ashSpaceCategorySelect", "ashSpaceSelect", "ashListenerTypeSelect", "ashDatasetSelect", "ashListenerSelect"];
      const savedState = {};
      for (const k of STATE_KEYS) savedState[k] = state[k];
      const savedAsh = { room: ashState.loadedRoomIr, listener: ashState.loadedListenerSofa };
      const savedCache = { key: audioEngine.brirBufferCacheKey, buf: audioEngine.brirBufferCache };
      const savedDom = {};
      for (const id of SELECT_IDS) savedDom[id] = document.getElementById(id)?.value;
      const lfSlider = document.getElementById("ashLfXoverSlider");
      const lfVal = document.getElementById("ashLfXoverVal");
      const lfAuto = document.getElementById("ashLfAutoCheck");
      const savedLf = { v: lfSlider?.value, t: lfVal?.textContent, c: lfAuto?.checked };
      const pillRoom = document.getElementById("ashRoomStatusPill");
      const pillListener = document.getElementById("ashListenerStatusPill");
      const metaBox = document.getElementById("ashSofaMetaBox");
      const savedText = { room: pillRoom?.textContent, listener: pillListener?.textContent, meta: metaBox?.textContent };
      const origToast = window.showToast;
      const origPersist = window.persistGeneratedBrir;
      let result = null;
      try { undoSuppressPoll = true; } catch (_) {}
      window.showToast = () => {};
      if (typeof origPersist === "function") window.persistGeneratedBrir = () => {};
      try {
        const catSel = document.getElementById("ashSpaceCategorySelect");
        if (catSel) catSel.value = "all";
        populateAshSpaceSelect();
        const spaceSel = document.getElementById("ashSpaceSelect");
        spaceSel.value = space.id;
        if (spaceSel.value !== space.id) throw new Error(`Space ${space.id} not selectable`);
        const ltSel = document.getElementById("ashListenerTypeSelect");
        ltSel.value = listenerRef.type;
        populateAshDatasetSelect();
        if (listenerRef.type === "user_sofa") {
          if (listenerRef.sofaData) ashState.loadedListenerSofa = listenerRef.sofaData;
          if (!ashState.loadedListenerSofa) throw new Error("User SOFA listener not loaded");
        } else {
          const dsSel = document.getElementById("ashDatasetSelect");
          dsSel.value = listenerRef.datasetId;
          populateAshListenerSelect();
          const list = listenerRef.type === "human" ? ashState.datasets.human : ashState.datasets.dummy;
          const ds = (list || []).find((d) => d.id === listenerRef.datasetId);
          const idx = ds?.listeners?.findIndex((l) => l.id === listenerRef.listenerId) ?? -1;
          if (idx < 0) throw new Error(`Listener ${listenerRef.listenerId} not found`);
          document.getElementById("ashListenerSelect").value = String(idx);
        }

        const beforeChannels = state.brirRawChannels;
        await synthesizeAsh4chBrir({ background: true });
        if (state.brirLoaded && state.brirRawChannels && state.brirRawChannels !== beforeChannels) {
          result = { channels: state.brirRawChannels, fs: state.sampleRate, fileName: state.brirFileName };
        }
      } catch (err) {
        console.warn("ASH combo synthesis failed:", err);
        result = null;
      } finally {
        for (const k of STATE_KEYS) state[k] = savedState[k];
        ashState.loadedRoomIr = savedAsh.room;
        ashState.loadedListenerSofa = savedAsh.listener;
        audioEngine.brirBufferCacheKey = savedCache.key;
        audioEngine.brirBufferCache = savedCache.buf;
        const catSel = document.getElementById("ashSpaceCategorySelect");
        if (catSel && savedDom.ashSpaceCategorySelect !== undefined) catSel.value = savedDom.ashSpaceCategorySelect;
        populateAshSpaceSelect();
        const spaceSel = document.getElementById("ashSpaceSelect");
        if (spaceSel && savedDom.ashSpaceSelect !== undefined) spaceSel.value = savedDom.ashSpaceSelect;
        const ltSel = document.getElementById("ashListenerTypeSelect");
        if (ltSel && savedDom.ashListenerTypeSelect !== undefined) ltSel.value = savedDom.ashListenerTypeSelect;
        populateAshDatasetSelect();
        const dsSel = document.getElementById("ashDatasetSelect");
        if (dsSel && savedDom.ashDatasetSelect !== undefined) dsSel.value = savedDom.ashDatasetSelect;
        populateAshListenerSelect();
        const lsSel = document.getElementById("ashListenerSelect");
        if (lsSel && savedDom.ashListenerSelect !== undefined) lsSel.value = savedDom.ashListenerSelect;
        if (lfSlider && savedLf.v !== undefined) lfSlider.value = savedLf.v;
        if (lfVal && savedLf.t !== undefined) lfVal.textContent = savedLf.t;
        if (lfAuto && savedLf.c !== undefined) lfAuto.checked = savedLf.c;
        if (pillRoom && savedText.room !== undefined) pillRoom.textContent = savedText.room;
        if (pillListener && savedText.listener !== undefined) pillListener.textContent = savedText.listener;
        if (metaBox && savedText.meta !== undefined) metaBox.textContent = savedText.meta;
        window.showToast = origToast;
        if (typeof origPersist === "function") window.persistGeneratedBrir = origPersist;
        try { undoSuppressPoll = false; } catch (_) {}
      }
      return result;
    }

    function mushraBrirDescLabel(space, listenerRef) {
      return `${space.id} ${space.name} × ${listenerRef.listenerName || listenerRef.listenerId}`;
    }

    async function synthesizeAshComboDescriptor(space, listenerRef, constantsKey) {
      const comboKey = mushraBrirComboKey(space.id, listenerRef);
      const cacheId = `ash:${comboKey}`;
      const cacheKey = `${cacheId}|${constantsKey}`;
      const hit = mushraState.brirSynthCache.get(cacheKey);
      if (hit) return hit;
      const idbKey = `mushraBrirV1:${cacheKey}`;
      // Cross-session cache: exact float32 WAV + JSON sidecar in IndexedDB.
      try {
        const cachedBuf = await ashCacheGet(idbKey);
        if (cachedBuf) {
          const parsed = await parseWavBuffer(cachedBuf);
          let meta = {};
          try {
            const metaBuf = await ashCacheGet(`${idbKey}:meta`);
            if (metaBuf) meta = JSON.parse(new TextDecoder().decode(metaBuf));
          } catch (_) {}
          const sofaRef = mushraAvailableUserSofaRef();
          const desc = {
            id: cacheId,
            label: meta.label || mushraBrirDescLabel(space, listenerRef),
            channels: parsed.fourCh,
            fs: parsed.sampleRate,
            fileName: meta.fileName || `${cacheId.replace(/[^a-z0-9]+/gi, "_")}.wav`,
            spaceId: space.id,
            spaceName: space.name,
            rt60: space.rt60 || 0,
            listenerType: listenerRef.type,
            datasetId: listenerRef.datasetId,
            listenerId: listenerRef.listenerId,
            listenerName: listenerRef.listenerName || listenerRef.listenerId,
            datasetName: listenerRef.datasetName || listenerRef.datasetId,
            sofaData: (sofaRef && sofaRef.listenerId === listenerRef.listenerId ? sofaRef.sofaData : null)
          };
          mushraState.brirSynthCache.set(cacheKey, desc);
          return desc;
        }
      } catch (_) {}
      const res = await synthesizeAshComboBrir(space, listenerRef);
      if (!res) return null;
      const desc = {
        id: cacheId,
        label: mushraBrirDescLabel(space, listenerRef),
        channels: res.channels,
        fs: res.fs,
        fileName: res.fileName || `${cacheId.replace(/[^a-z0-9]+/gi, "_")}.wav`,
        spaceId: space.id,
        spaceName: space.name,
        rt60: space.rt60 || 0,
        listenerType: listenerRef.type,
        datasetId: listenerRef.datasetId,
        listenerId: listenerRef.listenerId,
        listenerName: listenerRef.listenerName || listenerRef.listenerId,
        datasetName: listenerRef.datasetName || listenerRef.datasetId,
        sofaData: listenerRef.sofaData || null
      };
      mushraState.brirSynthCache.set(cacheKey, desc);
      try {
        const wavBuf = await encode4chWavBuffer(res.channels, res.fs, "32f", false);
        if (wavBuf) {
          await ashCachePut(idbKey, wavBuf);
          const { channels: _chs, sofaData: _sofa, ...meta } = desc;
          await ashCachePut(`${idbKey}:meta`, new TextEncoder().encode(JSON.stringify(meta)).buffer);
        }
      } catch (_) {}
      return desc;
    }

    async function generateMushraBrirVariations(targetMode) {
      const genMode = targetMode === "factorial" ? "factorial" : "brir";
      if (!audioEngine.trackLoaded || audioEngine.activeTrackIdx < 0) {
        showToast("Load a test track first — stimuli are matched to ITU-R BS.1770.", "warn");
        return;
      }
      if (mushraState.lufsMatching) return;
      const source = document.getElementById("mushraBrirSource")?.value || "ash";
      const count = Math.max(4, Math.min(12, parseInt(document.getElementById("mushraBrirCount")?.value, 10) || 8));
      const constPreset = clonePresetClean(state.preset);
      constPreset.name = `${constPreset.name || "Preset"} (Constant)`;

      const genBtn = document.getElementById("mushraGenerateBrirBtn");
      const cancelBtn = document.getElementById("mushraBrirCancelBtn");
      const emptyState = document.getElementById("mushraEmptyState");
      const emptyTitle = document.getElementById("mushraEmptyTitle");
      const emptySub = document.getElementById("mushraEmptySub");
      const progWrap = document.getElementById("mushraPrepProgressWrap");
      const progBar = document.getElementById("mushraPrepProgressBar");
      const progText = document.getElementById("mushraPrepProgressText");
      const setProgress = (pct, txt) => {
        progBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
        progText.textContent = txt;
      };

      const lockables = [...document.querySelectorAll(
        "#mushraBrirConfig input, #mushraBrirConfig select, #mushraBrirConfig button, #mushraModeEqBtn, #mushraModeBrirBtn, #mushraModeFactBtn"
      )].filter((el) => el.id !== "mushraBrirCancelBtn" && el.id !== "mushraGenerateBrirBtn");
      for (const el of lockables) {
        el.dataset.prevDisabled = el.disabled ? "1" : "";
        el.disabled = true;
      }

      mushraState.brirGenerateCancel = false;
      mushraState.active = false;
      mushraState.revealed = false;
      mushraState.auditionKey = null;
      genBtn.disabled = true;
      cancelBtn.classList.remove("hidden");
      emptyState.classList.remove("hidden");
      document.getElementById("mushraDeckGrid").classList.add("hidden");
      document.getElementById("mushraResultsPanel").classList.add("hidden");
      document.getElementById("mushraListenRefBtn").classList.add("hidden");
      document.getElementById("mushraRevealBtn").classList.add("hidden");
      document.getElementById("mushraExitAuditionBtn").classList.add("hidden");
      emptyTitle.textContent = source === "files" ? "Preparing Uploaded BRIR Pool..." : "Synthesizing Room/Listener Pool...";
      emptySub.textContent = source === "files"
        ? "Parsing BRIRs, then rendering & matching loudness..."
        : "Synthesizing BRIRs, then rendering & matching loudness...";
      progWrap.classList.remove("hidden");
      setProgress(0, "0%");

      const failOut = (msg) => {
        emptyTitle.textContent = "Room/Listener MUSHRA Generation Did Not Complete";
        emptySub.textContent = msg;
        showToast(msg, "error");
      };

      let ok = false;
      try {
        let refDesc = null;
        const drawnDescs = [];
        if (source === "files") {
          const files = mushraState.brirPoolFiles || [];
          if (!files.length) { failOut("Add at least one 4-channel BRIR WAV file to the pool first."); return; }
          const pool = [];
          for (let i = 0; i < files.length; i++) {
            if (mushraState.brirGenerateCancel) { failOut("Generation cancelled."); return; }
            setProgress(Math.round(((i + 1) / (files.length + 1)) * 40), `Parsing BRIR ${i + 1}/${files.length}: ${files[i].name}`);
            try {
              const parsed = await parseWavBuffer(await files[i].arrayBuffer());
              pool.push({
                id: `file:${files[i].name}|${parsed.numFrames}|${parsed.sampleRate}`,
                label: files[i].name,
                channels: parsed.fourCh,
                fs: parsed.sampleRate,
                fileName: files[i].name,
                spaceId: null, spaceName: files[i].name, rt60: null,
                listenerType: null, datasetId: null, listenerId: null, listenerName: "— (uploaded BRIR)", datasetName: null
              });
            } catch (err) {
              console.warn("BRIR pool file failed to parse:", files[i].name, err);
            }
          }
          if (!pool.length) { failOut("No parseable 4-channel BRIR WAVs in the pool."); return; }
          if (state.brirLoaded && state.brirRawChannels) {
            refDesc = {
              id: "current", label: state.brirFileName || "Current BRIR", channels: state.brirRawChannels,
              fs: state.sampleRate, fileName: state.brirFileName || "current_brir.wav",
              spaceId: null, spaceName: state.brirFileName || "Current BRIR", rt60: null,
              listenerType: null, datasetId: null, listenerId: null, listenerName: "— (currently loaded)", datasetName: null
            };
          } else {
            refDesc = pool.shift();
          }
          mushraState.brirSeedUsed = mushraSeedFromInput();
          drawnDescs.push(...mushraSample(pool, count - 2, mushraRngFromInput()));
          if (!drawnDescs.length) { failOut("Pool needs at least one candidate BRIR beyond the reference. Add more files."); return; }
        } else {
          const dimension = document.getElementById("mushraBrirDimension")?.value || "rooms";
          const fixedSpace = mushraCurrentAshSpace();
          const fixedListener = mushraFixedListenerRef();
          if (!fixedSpace || !fixedListener) { failOut("Pick a space and a fixed listener first (ASH-tab Dummy/Human listener, ASH-tab User SOFA, or a local SOFA file above) — they anchor the reference combo."); return; }
          let combos = (mushraState.brirPoolDraft || []).filter((c) => c.space && c.listener);
          if (!combos.length) combos = drawMushraBrirPoolDraft();
          if (!combos.length) { failOut("Could not draw a pool — check the filters and the fixed ASH-tab selections."); return; }
          const constantsKey = mushraAshConstantsKey();
          const roomPool = mushraRoomPool();
          const listenerPool = mushraListenerPool();
          const exclude = new Set([mushraBrirComboKey(fixedSpace.id, fixedListener), ...combos.map((c) => c.comboKey)]);
          const totalSynth = 1 + combos.length;
          const synthT0 = performance.now();
          let synthIdx = 0;
          const synthOne = async (space, listenerRef) => {
            synthIdx++;
            const etaTxt = synthIdx > 1
              ? ` · ~${Math.ceil(((performance.now() - synthT0) / 1000 / (synthIdx - 1)) * (totalSynth - synthIdx + 1))}s left`
              : "";
            setProgress(Math.round((synthIdx / (totalSynth + count)) * 45), `Synthesizing ${synthIdx} (${space.id} × ${listenerRef.listenerName || listenerRef.listenerId})…${etaTxt}`);
            genBtn.textContent = `Synthesizing ${synthIdx}/${totalSynth}…`;
            return synthesizeAshComboDescriptor(space, listenerRef, constantsKey);
          };
          refDesc = await synthOne(fixedSpace, fixedListener);
          if (!refDesc) { failOut("Reference combo synthesis failed (room/listener fetch?). Check the ASH tab selection and network/CORS proxy, then retry."); return; }
          for (const c of combos) {
            if (mushraState.brirGenerateCancel) { failOut("Generation cancelled."); return; }
            const d = await synthOne(c.space, c.listener);
            if (d) drawnDescs.push(d);
          }
          let guard = 0;
          while (drawnDescs.length < count - 2 && guard++ < (count - 2) * 3) {
            if (mushraState.brirGenerateCancel) { failOut("Generation cancelled."); return; }
            const c = mushraMakeRandomCombo(dimension, fixedSpace, fixedListener, roomPool, listenerPool, exclude, mushraRngFromInput(":repair"));
            if (!c) break;
            const d = await synthOne(c.space, c.listener);
            if (d) drawnDescs.push(d);
          }
          if (!drawnDescs.length) { failOut("All drawn room/listener combinations failed to synthesize/fetch. Check network or CORS proxy settings."); return; }
        }

        // Anchor: ITU/dry preset clone heard through the reference BRIR.
        const anchorMode = document.getElementById("mushraAnchorMode").value;
        let anchorPreset;
        let anchorDesc;
        if (anchorMode === "dry") {
          anchorPreset = { name: "Dry Un-EQ'd Anchor", pipeline: [] };
          anchorDesc = "Dry un-equalized pass-through anchor (no EffeTune PEQ/reverb).";
        } else {
          const cutoff = anchorMode === "lp7000" ? 7000 : 3500;
          anchorPreset = clonePresetClean(constPreset);
          anchorPreset.name = `ITU Anchor (${cutoff / 1000} kHz LP)`;
          appendTuningSectionToPreset(anchorPreset, "MUSHRA ITU Anchor", [
            { t: "lp", f: cutoff, g: 0, q: 0.707 },
            { t: "pk", f: 1200, g: -3.2, q: 0.9 }
          ]);
          anchorDesc = `ITU-R BS.1534 bandwidth-limited (${cutoff} Hz LP + mid-scoop) low-anchor on the reference BRIR.`;
        }

        const descDetail = (d) => d.spaceId
          ? `Room ${d.spaceId} — ${d.spaceName} (RT60 ${(d.rt60 || 0).toFixed(2)}s) × Listener ${d.listenerId} [${d.datasetName || d.listenerType}]`
          : (d.id === "current" ? "Currently loaded BRIR (hidden reference)." : `Uploaded BRIR: ${d.label} (${d.channels?.[0]?.length?.toLocaleString()} smp @ ${d.fs} Hz)`);

        const refItem = { id: "ref", name: refDesc.label, description: `Hidden reference combo. ${descDetail(refDesc)}`, preset: constPreset, brirRef: refDesc };
        const anchorItem = { id: "anchor", name: anchorPreset.name, description: anchorDesc, preset: anchorPreset, brirRef: refDesc };
        let items;
        if (genMode === "factorial") {
          const savedPresetFact = clonePresetClean(state.preset);
          const refPresetFact = clonePresetClean(constPreset);
          const selectedIds = [...document.querySelectorAll(".mushra-fact-eq:checked")].map((el) => el.value);
          const variantSpecs = buildMushraEqVariantSpecs(refPresetFact).filter((sp) => sp.id !== "ref" && selectedIds.includes(sp.id));
          if (!variantSpecs.length) { failOut("Select at least one EQ variant for factorial mode."); return; }
          const variantPresets = variantSpecs.map((sp) => ({
            id: sp.id,
            name: sp.name,
            description: sp.description,
            preset: buildBiasedAutoEqVariant(refPresetFact, sp.name, sp.biasFn)
          }));
          state.preset = savedPresetFact;
          syncSlotCardVisuals();
          renderUtilityPipelineList();
          renderPeqWorkbench();
          recalculateAll();
          const sampling = document.getElementById("mushraFactSampling")?.value || "cells";
          const cells = [];
          const addCell = (presetId, presetName, presetDesc, presetObj, desc) => {
            cells.push({
              id: `fact:${presetId}|${desc.id}`,
              name: `${presetName} × ${desc.label}`,
              description: `EQ: ${presetDesc} · BRIR: ${descDetail(desc)}`,
              preset: clonePresetClean(presetObj),
              brirRef: desc
            });
          };
          if (sampling === "ofat") {
            for (const v of variantPresets) addCell(v.id, v.name, v.description, v.preset, refDesc);
            for (const d of drawnDescs) addCell("base", refPresetFact.name, "Current preset (constant)", refPresetFact, d);
          } else {
            for (const v of variantPresets) for (const d of [refDesc, ...drawnDescs]) addCell(v.id, v.name, v.description, v.preset, d);
          }
          const picked = mushraSample(cells, count - 2, mushraRngFromInput(":cells"));
          if (!picked.length) { failOut("No factorial cells available — widen the BRIR pool or select more EQ variants."); return; }
          items = [refItem, ...picked, anchorItem];
        } else {
          items = [
            refItem,
            ...drawnDescs.map((d) => ({ id: `brir:${d.id}`, name: d.label, description: descDetail(d), preset: clonePresetClean(constPreset), brirRef: d })),
            anchorItem
          ];
        }
        mushraShuffleInPlace(items, mushraRngFromInput(":shuffle"));

        const keys = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"];
        mushraState.mode = genMode;
        mushraState.stimulusSetId++;
        mushraState.referencePreset = constPreset;
        mushraState.referenceBrir = refDesc;
        mushraState.refLufs = null;
        mushraState.refCachedBuffer = null;
        mushraState.lufsMatched = false;
        mushraState.trackCache = {};
        mushraState.stimuli = items.map((item, i) => ({
          key: keys[i],
          id: item.id,
          name: item.name,
          description: item.description,
          preset: item.preset,
          brirRef: item.brirRef,
          roomName: item.brirRef?.spaceName || null,
          listenerName: item.brirRef?.listenerName || null,
          rt60: item.brirRef?.rt60 ?? null,
          profile: null,
          lufsBeforeMatch: null,
          lufsMatchGainDb: 0.0,
          lufsAfterMatch: null,
          cachedBuffer: null,
          score: 50
        }));

        emptyTitle.textContent = "Rendering & matching loudness...";
        emptySub.textContent = "Measuring ITU-R BS.1770 LUFS and caching tracks — the test starts when this finishes.";
        setProgress(50, "LUFS matching…");
        ok = await loudnessMatchMushraStimuli((done, total, label) => {
          setProgress(50 + Math.round((done / total) * 50), `LUFS matching ${done}/${total} (${label})`);
        });
        if (!ok) { failOut("LUFS matching did not complete (generation cancelled or track render failed)."); return; }

        mushraState.active = true;
        mushraState.auditionKey = "REF";
        emptyState.classList.add("hidden");
        document.getElementById("mushraDeckGrid").classList.remove("hidden");
        document.getElementById("mushraListenRefBtn").classList.remove("hidden");
        document.getElementById("mushraRevealBtn").classList.remove("hidden");
        document.getElementById("mushraExitAuditionBtn").classList.remove("hidden");
        const modeLabel = genMode === "factorial" ? "EQ × Room/Listener" : "Room/Listener";
        document.getElementById("mushraStatusBadge").textContent = `Blind test (${modeLabel}, ${mushraState.stimuli.length} stimuli) — REF · ITU-R BS.1770 (${mushraState.refLufs.toFixed(1)} LUFS)`;
        renderMushraDeck();
        if (audioEngine.ctx) await rebuildAudioDspChain();
        showToast(`${mushraState.stimuli.length} stimuli ready (matched to ${mushraState.refLufs.toFixed(2)} LUFS).`, "success");
      } catch (err) {
        console.error("BRIR-mode MUSHRA generation failed:", err);
        failOut(`Generation failed: ${err.message || err}`);
      } finally {
        genBtn.disabled = false;
        genBtn.textContent = "Synthesize, Shuffle & Generate";
        cancelBtn.classList.add("hidden");
        progWrap.classList.add("hidden");
        for (const el of lockables) el.disabled = el.dataset.prevDisabled === "1";
      }
    }

