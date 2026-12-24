    function streamlineMainCorrectionsToBounds(options = {}) {
      const isOptEvent = options && typeof options.preventDefault === "function";
      const opts = isOptEvent ? {} : (options || {});
      const targetBiasFn = typeof opts.targetBiasFn === "function" ? opts.targetBiasFn : null;
      const silent = !!opts.silent;
      if (!state.preset) {
        state.preset = { name: "Custom EffeTune Preset", pipeline: [] };
        state.presetFileName = "Custom EffeTune Preset";
      }
      if (!Array.isArray(state.preset.pipeline)) {
        state.preset.pipeline = [];
      }

      const pipe = state.preset.pipeline;
      let range = findMainCorrectionsRange();
      if (!range) {
        pipe.push({
          name: "Section",
          enabled: true,
          parameters: { cm: "Main Corrections" }
        });
        range = findMainCorrectionsRange();
      } else {
        pipe[range.sectionIdx].enabled = true;
      }

      let stereoPeqIndices = [];
      for (let i = range.startIdx; i < range.endIdx; i++) {
        const st = pipe[i];
        if ((st.name === "15Band PEQ" || st.name === "PEQ") && st.channel !== "L" && st.channel !== "R") {
          normalizePeqStageParameters(st);
          st.enabled = true;
          stereoPeqIndices.push(i);
        }
      }

      if (stereoPeqIndices.length === 0) {
        const newPeq = { name: "15Band PEQ", enabled: true, parameters: { mg: 0 } };
        normalizePeqStageParameters(newPeq);
        pipe.splice(range.endIdx, 0, newPeq);
        stereoPeqIndices.push(range.endIdx);
      }

      // Partition slots: preserve narrow (Q > 3.0), high-frequency HpTF (>= 4 kHz), large specific (>= 6 dB @ >= 2 kHz), and non-gain filters untouched
      let lockedCount = 0;
      const mutableSlots = [];
      const freeSlots = [];
      const broadBands = [];

      for (const sIdx of stereoPeqIndices) {
        const p = pipe[sIdx].parameters;
        for (let b = 0; b < 15; b++) {
          const enabled = !!p[`e${b}`];
          const type = (p[`t${b}`] || "pk").toLowerCase();
          const freq = Number(p[`f${b}`]) || 1000;
          const gain = Number(p[`g${b}`]) || 0;
          const q = Number(p[`q${b}`]) || 1.0;
          const isHighFreqSpecific = freq >= 4000 || (freq >= 2000 && Math.abs(gain) >= 6.0);
          if (!enabled) {
            freeSlots.push({ stageIdx: sIdx, bandIdx: b });
          } else if (q > 3.0 || isHighFreqSpecific || NON_GAIN_FILTER_TYPES.has(type)) {
            lockedCount++;
          } else {
            mutableSlots.push({ stageIdx: sIdx, bandIdx: b });
            broadBands.push({
              t: type === "ls" || type === "hs" ? type : "pk",
              f: Math.max(20, Math.min(6000, freq)),
              g: Math.max(-18, Math.min(18, gain)),
              q: Math.max(0.5, Math.min(2.5, q))
            });
            // Temporarily disable so we can measure the locked baseline
            p[`e${b}`] = false;
          }
        }
      }

      recalculateAll();
      const comp = state.computed;
      if (!comp) return;

      const fs = state.sampleRate || 48000;
      const subIndices = [];
      for (let i = 0; i < GRID_SIZE; i += 8) subIndices.push(i);
      if (subIndices[subIndices.length - 1] !== GRID_SIZE - 1) subIndices.push(GRID_SIZE - 1);

      const nSub = subIndices.length;
      const lockedAvg = new Float64Array(nSub);
      const bMid = new Float64Array(nSub);
      const subCosW = new Float64Array(nSub);
      const subSinW = new Float64Array(nSub);
      const subCos2W = new Float64Array(nSub);
      const subSin2W = new Float64Array(nSub);
      const freqWeight = new Float64Array(nSub);
      const subFreqs = new Float64Array(nSub);
      const is1kMask = new Uint8Array(nSub);
      let n1k = 0;

      for (let k = 0; k < nSub; k++) {
        const idx = subIndices[k];
        lockedAvg[k] = 0.5 * (comp.finalL[idx] + comp.finalR[idx]);
        const f = freqGrid[idx];
        subFreqs[k] = f;
        const bias = targetBiasFn ? targetBiasFn(f) : 0.0;
        bMid[k] = comp.targetCurve[idx] + bias;
        // Weight 20 Hz-4 kHz fully, 4-12 kHz at 0.65x so broad treble is steered to speaker target, roll off >16 kHz
        freqWeight[k] = f <= 4000 ? 1.0 : f <= 12000 ? 0.65 : f <= 16000 ? 0.28 : 0.04;
        const w = (2.0 * Math.PI * f) / fs;
        subCosW[k] = Math.cos(w);
        subSinW[k] = Math.sin(w);
        subCos2W[k] = Math.cos(2.0 * w);
        subSin2W[k] = Math.sin(2.0 * w);
        if (f >= 891.0 && f <= 1122.0) {
          is1kMask[k] = 1;
          n1k++;
        }
      }

      const use1kAnchor = state.anchorMode !== "raw" && n1k > 0;
      const evaluateBands = (bands) => {
        // ash-core fit_eval_bands (identical accumulation order); the JS
        // loop was deleted with the boot gate (cores awaited at boot).
        if (typeof fitEvalBandsWasm === "function") {
          const flat = new Float64Array(bands.length * 4);
          for (let b = 0; b < bands.length; b++) {
            flat[4 * b] = bands[b].f;
            flat[4 * b + 1] = bands[b].g;
            flat[4 * b + 2] = bands[b].q;
            flat[4 * b + 3] = bands[b].t === "ls" ? 1 : bands[b].t === "hs" ? 2 : 0;
          }
          const r = fitEvalBandsWasm(lockedAvg, bMid, freqWeight, subFreqs, fs, flat, is1kMask, use1kAnchor, n1k);
          if (r) return r;
        }
        throw new Error("ash-core unavailable (optimizer evaluation)");
      };

      const optimizeCoordinateDescent = (bands, passes) => {
        // Whole descent in ash-core (identical candidate order/acceptance).
        if (typeof fitOptimizeWasm === "function" && bands.length) {
          const flat = new Float64Array(bands.length * 4);
          for (let i = 0; i < bands.length; i++) {
            flat[4 * i] = bands[i].f; flat[4 * i + 1] = bands[i].g; flat[4 * i + 2] = bands[i].q;
            flat[4 * i + 3] = bands[i].t === "ls" ? 1 : bands[i].t === "hs" ? 2 : 0;
          }
          const r = fitOptimizeWasm(lockedAvg, bMid, freqWeight, subFreqs, fs, flat, is1kMask, use1kAnchor, n1k, passes);
          if (r) {
            for (let i = 0; i < bands.length; i++) {
              bands[i].f = flat[4 * i]; bands[i].g = flat[4 * i + 1]; bands[i].q = flat[4 * i + 2];
            }
            return r;
          }
        }
        throw new Error("ash-core unavailable (optimizer descent)");
      };

      const initialBroadSnapshot = broadBands.map((b) => ({ ...b }));
      const initialEval = evaluateBands(initialBroadSnapshot);

      if (broadBands.length > 0) {
        optimizeCoordinateDescent(broadBands, 5);
      }

      const maxStreamlinedBroad = Math.min(
        Math.max(broadBands.length, 8),
        mutableSlots.length + freeSlots.length
      );
      let stateEval = evaluateBands(broadBands);
      while (stateEval.outCount > 0 && broadBands.length < maxStreamlinedBroad) {
        const rawF = freqGrid[subIndices[stateEval.maxErrIdx]];
        const targetF = Math.max(25, Math.min(10500, rawF));
        const initG = Math.max(-12, Math.min(12, stateEval.maxErrSigned * 0.8));
        const initT = targetF <= 95 ? "ls" : targetF >= 8500 ? "hs" : "pk";
        const initQ = initT === "hs" ? 0.71 : (targetF >= 3800 ? 1.0 : 1.1);
        const prevLoss = stateEval.loss;
        broadBands.push({ t: initT, f: targetF, g: initG, q: initQ });
        const afterEval = optimizeCoordinateDescent(broadBands, 3);
        if (afterEval.loss > prevLoss * 0.97) {
          broadBands.pop();
          break;
        }
        stateEval = afterEval;
      }

      const finalEval = evaluateBands(broadBands);
      const chosenBands = finalEval.loss <= initialEval.loss ? broadBands : initialBroadSnapshot;
      const finalBroad = chosenBands.filter((b) => Math.abs(b.g) >= 0.25);
      const targetSlots = [...mutableSlots, ...freeSlots];
      for (let i = 0; i < targetSlots.length; i++) {
        const slot = targetSlots[i];
        const p = pipe[slot.stageIdx].parameters;
        if (i < finalBroad.length) {
          const b = finalBroad[i];
          p[`e${slot.bandIdx}`] = true;
          p[`t${slot.bandIdx}`] = b.t;
          p[`f${slot.bandIdx}`] = b.f < 100 ? Math.round(b.f * 2) / 2 : Math.round(b.f);
          p[`g${slot.bandIdx}`] = Math.round(b.g * 10) / 10;
          p[`q${slot.bandIdx}`] = Math.min(3.0, Math.round(b.q * 100) / 100);
        } else {
          p[`e${slot.bandIdx}`] = false;
        }
      }

      if (!silent) {
        syncSlotCardVisuals();
        preserveScrollDuringStructuralRender(() => {
          renderUtilityPipelineList();
          renderPeqWorkbench();
        });
        recalculateAll();

        const rmse = state.computed ? state.computed.targetRmseDb.toFixed(2) : "0.00";
        showToast(
          `Auto EQ applied ${finalBroad.length} broad filter${finalBroad.length === 1 ? "" : "s"} → ${rmse} dB RMSE vs ${getActiveSpeakerTargetLabel()}${lockedCount ? ` (${lockedCount} narrow/HF HpTF filters preserved)` : ""}.`,
          "success"
        );
      }
    }

    function consolidateAndSortMainCorrections() {
      const range = findMainCorrectionsRange();
      if (!range || !state.preset?.pipeline) {
        showToast("No Main Corrections section found to simplify.", "warn");
        return;
      }

      const pipe = state.preset.pipeline;
      const stereoPeqIndices = [];
      for (let i = range.startIdx; i < range.endIdx; i++) {
        const st = pipe[i];
        if ((st.name === "15Band PEQ" || st.name === "PEQ") && st.channel !== "L" && st.channel !== "R") {
          normalizePeqStageParameters(st);
          if (st.enabled) stereoPeqIndices.push(i);
        }
      }

      if (stereoPeqIndices.length === 0) {
        showToast("No enabled stereo 15Band PEQ blocks in Main Corrections.", "warn");
        return;
      }

      const gainBands = [];
      const nonGainBands = [];
      for (const sIdx of stereoPeqIndices) {
        const p = pipe[sIdx].parameters;
        for (let b = 0; b < 15; b++) {
          if (!p[`e${b}`]) continue;
          const t = (p[`t${b}`] || "pk").toLowerCase();
          const f = Math.max(1, Math.min(24000, Number(p[`f${b}`]) || 1000));
          const g = Number(p[`g${b}`]) || 0;
          const q = Math.max(0.05, Math.min(40, Number(p[`q${b}`]) || 1.0));
          if (NON_GAIN_FILTER_TYPES.has(t)) {
            nonGainBands.push({ t, f, g: 0, q });
          } else if (Math.abs(g) >= 0.05) {
            gainBands.push({ t: t === "ls" || t === "hs" ? t : "pk", f, g, q });
          }
        }
      }

      if (gainBands.length === 0 && nonGainBands.length === 0) {
        showToast("No active Main Corrections filters to simplify.", "warn");
        return;
      }

      const origCount = gainBands.length + nonGainBands.length;
      if (gainBands.length <= 1) {
        // Still sort by frequency and pack cleanly
        const allSorted = [...gainBands, ...nonGainBands].sort((a, b) => a.f - b.f);
        writeConsolidatedBandsToMainCorrections(pipe, range, stereoPeqIndices, allSorted);
        showToast(`Sorted ${allSorted.length} filter${allSorted.length === 1 ? "" : "s"} by frequency (exact 0.00 dB Δ).`, "success");
        return;
      }

      // High-resolution 220-point log-frequency grid (20 Hz - 20 kHz) to capture narrow Q peaks & broad shelves
      const fs = state.sampleRate || 48000;
      const N_PTS = 220;
      const evalFreqs = new Float64Array(N_PTS);
      const cosW = new Float64Array(N_PTS);
      const sinW = new Float64Array(N_PTS);
      const cos2W = new Float64Array(N_PTS);
      const sin2W = new Float64Array(N_PTS);

      for (let k = 0; k < N_PTS; k++) {
        const f = 20.0 * Math.pow(1000.0, k / (N_PTS - 1));
        evalFreqs[k] = f;
        const w = (2.0 * Math.PI * f) / fs;
        cosW[k] = Math.cos(w);
        sinW[k] = Math.sin(w);
        cos2W[k] = Math.cos(2.0 * w);
        sin2W[k] = Math.sin(2.0 * w);
      }

      const evalBandCurve = (band) => {
        const out = new Float64Array(N_PTS);
        const c = computeBiquadCoeffs(band.t, band.f, band.g, band.q, fs);
        if (typeof evalBiquadGridDbWasm === "function" && evalBiquadGridDbWasm(c, cosW, sinW, cos2W, sin2W, out, false)) return out;
        throw new Error("ash-core unavailable (band curve)");
      };

      const targetDb = new Float64Array(N_PTS);
      for (const b of gainBands) {
        const c = evalBandCurve(b);
        for (let k = 0; k < N_PTS; k++) targetDb[k] += c[k];
      }

      const measureError = (curves) => {
        let sumSq = 0.0;
        let maxAbs = 0.0;
        for (let k = 0; k < N_PTS; k++) {
          let sum = 0.0;
          for (let i = 0; i < curves.length; i++) sum += curves[i][k];
          const err = Math.abs(targetDb[k] - sum);
          sumSq += err * err;
          if (err > maxAbs) maxAbs = err;
        }
        return { rmse: Math.sqrt(sumSq / N_PTS), maxAbs };
      };

      // Fast cached coordinate descent on a subset (or all) of bands against targetDb
      const refitBands = (bands, passes = 3, onlyIndices = null) => {
        // Cached-curve descent in ash-core (fit_refit; identical candidate
        // order/acceptance to the former JS loop).
        if (typeof fitRefitWasm === "function" && bands.length) {
          const curves = bands.map(evalBandCurve);
          const curvesFlat = new Float64Array(bands.length * N_PTS);
          curves.forEach((c, i) => curvesFlat.set(c, i * N_PTS));
          const bandsFlat = new Float64Array(bands.length * 4);
          bands.forEach((b, i) => {
            bandsFlat[4 * i] = b.f; bandsFlat[4 * i + 1] = b.g; bandsFlat[4 * i + 2] = b.q;
            const code = RBJ_TYPE_CODE_MAP[(b.t || "pk").toLowerCase()];
            bandsFlat[4 * i + 3] = code === undefined ? -1 : code;
          });
          const r = fitRefitWasm(curvesFlat, targetDb, bandsFlat, onlyIndices, passes, fs, cosW, sinW, cos2W, sin2W);
          if (r) {
            bands.forEach((b, i) => {
              b.f = bandsFlat[4 * i]; b.g = bandsFlat[4 * i + 1]; b.q = bandsFlat[4 * i + 2];
              curves[i] = curvesFlat.subarray(i * N_PTS, (i + 1) * N_PTS);
            });
            return measureError(curves);
          }
        }
        throw new Error("ash-core unavailable (refit descent)");
      };

      // Sort initial bands by frequency
      let working = gainBands.map((b) => ({ ...b })).sort((a, b) => a.f - b.f);

      const MAX_RMSE = 0.12;
      const MAX_ABS = 0.35;

      // Stage 1: Merge adjacent same-type PK pairs that are close in frequency if error stays tiny
      let mergedSomething = true;
      while (mergedSomething && working.length > 1) {
        mergedSomething = false;
        let bestPairIdx = -1;
        let bestPairRmse = Infinity;
        let bestPairBand = null;

        for (let i = 0; i < working.length - 1; i++) {
          const a = working[i];
          const b = working[i + 1];
          if (a.t !== "pk" || b.t !== "pk" || b.f / a.f > 1.45) continue;

          const wA = Math.abs(a.g) + 0.1;
          const wB = Math.abs(b.g) + 0.1;
          const merged = {
            t: "pk",
            f: Math.exp((wA * Math.log(a.f) + wB * Math.log(b.f)) / (wA + wB)),
            g: Math.max(-24, Math.min(24, a.g + b.g)),
            q: Math.max(0.3, Math.min(20, 0.5 * (a.q + b.q) * 0.85))
          };
          const candList = working.slice(0, i).concat([merged], working.slice(i + 2));
          const localIdxs = [Math.max(0, i - 1), i, Math.min(candList.length - 1, i + 1)];
          const err = refitBands(candList, 3, [...new Set(localIdxs)]);
          if (err.rmse <= MAX_RMSE && err.maxAbs <= MAX_ABS && err.rmse < bestPairRmse) {
            bestPairRmse = err.rmse;
            bestPairIdx = i;
            bestPairBand = candList;
          }
        }
        if (bestPairIdx >= 0) {
          working = bestPairBand;
          mergedSomething = true;
        }
      }

      // Stage 2: Greedy backward elimination (remove redundant bands whose effect is absorbed by neighbors)
      let removedSomething = true;
      while (removedSomething && working.length > 1) {
        removedSomething = false;
        let bestDropIdx = -1;
        let bestDropErr = Infinity;
        let bestDropList = null;

        // Pre-rank candidates by individual L2 energy so we test the weakest / most redundant first
        const scores = working.map((b, idx) => {
          const c = evalBandCurve(b);
          let e = 0;
          for (let k = 0; k < N_PTS; k++) e += c[k] * c[k];
          return { idx, e };
        }).sort((a, b) => a.e - b.e);

        for (const { idx } of scores) {
          const candList = working.filter((_, j) => j !== idx);
          const nearIdxs = [];
          if (idx - 1 >= 0 && idx - 1 < candList.length) nearIdxs.push(idx - 1);
          if (idx < candList.length) nearIdxs.push(idx);
          if (idx - 2 >= 0 && idx - 2 < candList.length) nearIdxs.push(idx - 2);
          if (idx + 1 < candList.length) nearIdxs.push(idx + 1);

          const err = refitBands(candList, 3, nearIdxs.length ? nearIdxs : null);
          if (err.rmse <= MAX_RMSE && err.maxAbs <= MAX_ABS && err.rmse < bestDropErr) {
            bestDropErr = err.rmse;
            bestDropIdx = idx;
            bestDropList = candList;
            if (err.rmse < 0.03) break;
          }
        }
        if (bestDropIdx >= 0) {
          working = bestDropList;
          removedSomething = true;
        }
      }

      // Stage 3: Final global high-resolution polish & strict ascending frequency sort
      const finalErr = refitBands(working, 4, null);
      const allSorted = [...working.filter((b) => Math.abs(b.g) >= 0.08), ...nonGainBands]
        .sort((a, b) => a.f - b.f);

      writeConsolidatedBandsToMainCorrections(pipe, range, stereoPeqIndices, allSorted);

      const newCount = allSorted.length;
      showToast(
        `Simplified & sorted Main Corrections: ${origCount} → ${newCount} filter${newCount === 1 ? "" : "s"} | RMSE: ${finalErr.rmse.toFixed(2)} dB, Max Δ: ${finalErr.maxAbs.toFixed(2)} dB`,
        "success"
      );
    }

    function writeConsolidatedBandsToMainCorrections(pipe, range, stereoPeqIndices, sortedBands) {
      const neededBlocks = Math.max(1, Math.ceil(sortedBands.length / 15));
      // Ensure enough stereo 15Band PEQ blocks exist
      while (stereoPeqIndices.length < neededBlocks) {
        const newPeq = { name: "15Band PEQ", enabled: true, parameters: { mg: 0 } };
        normalizePeqStageParameters(newPeq);
        const insertPos = stereoPeqIndices[stereoPeqIndices.length - 1] + 1;
        pipe.splice(insertPos, 0, newPeq);
        stereoPeqIndices.push(insertPos);
      }

      // Populate blocks sequentially in ascending frequency order
      for (let blk = 0; blk < stereoPeqIndices.length; blk++) {
        const p = pipe[stereoPeqIndices[blk]].parameters;
        for (let b = 0; b < 15; b++) {
          const flatIdx = blk * 15 + b;
          if (flatIdx < sortedBands.length) {
            const band = sortedBands[flatIdx];
            p[`e${b}`] = true;
            p[`t${b}`] = band.t;
            p[`f${b}`] = band.f < 100 ? Math.round(band.f * 2) / 2 : Math.round(band.f);
            p[`g${b}`] = NON_GAIN_FILTER_TYPES.has(band.t) ? 0 : Math.round(band.g * 100) / 100;
            p[`q${b}`] = Math.round(band.q * 1000) / 1000;
          } else {
            p[`e${b}`] = false;
            p[`g${b}`] = 0;
          }
        }
      }

      // Remove empty trailing stereo PEQ blocks beyond neededBlocks
      for (let blk = stereoPeqIndices.length - 1; blk >= neededBlocks; blk--) {
        pipe.splice(stereoPeqIndices[blk], 1);
      }

      syncSlotCardVisuals();
      preserveScrollDuringStructuralRender(() => {
        renderUtilityPipelineList();
        renderPeqWorkbench();
      });
      recalculateAll();
    }

    document.getElementById("consolidateMainEqBtn").addEventListener("click", consolidateAndSortMainCorrections);

    document.getElementById("graphAutoEqBtn").addEventListener("click", streamlineMainCorrectionsToBounds);

    document.getElementById("addSectionBtn").addEventListener("click", () => {
      if (!state.preset) {
        state.preset = { name: "Custom EffeTune Preset", pipeline: [] };
        state.presetFileName = "Custom EffeTune Preset";
      }
      state.preset.pipeline.push({
        name: "Section",
        enabled: true,
        parameters: { cm: `Section ${state.preset.pipeline.filter((s) => s.name === "Section").length + 1}` }
      });
      syncSlotCardVisuals();
      preserveScrollDuringStructuralRender(() => renderPeqWorkbench());
      recalculateAll();
    });

    document.getElementById("addPeqBlockBtn").addEventListener("click", () => {
      if (!state.preset) {
        state.preset = { name: "Custom EffeTune Preset", pipeline: [] };
        state.presetFileName = "Custom EffeTune Preset";
      }
      const newPeq = { name: "15Band PEQ", enabled: true, parameters: { mg: 0 } };
      normalizePeqStageParameters(newPeq);
      state.preset.pipeline.push(newPeq);
      syncSlotCardVisuals();
      preserveScrollDuringStructuralRender(() => renderPeqWorkbench());
      recalculateAll();
      showToast("Added new 15-Band PEQ effect block.", "success");
    });

