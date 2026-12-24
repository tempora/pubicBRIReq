    /**
     * ============================================================================
     * 29. EXPERIMENTAL VIRTUAL-7.1 ROOM BRIR SET SYNTHESIS
     * ============================================================================
     * Generates the 16-path (8 virtual speakers x 2 ears) room BRIR set by
     * capturing speaker pairs from the existing upstream-1:1 synthesiser
     * (js/ash-synthesis.js synthesizeAsh4chBrir) — the same combo pattern MUSHRA uses
     * (js/mushra-loudness-and-generation.js synthesizeAshComboBrir). No DSP is duplicated: DF calibration,
     * room/sector/SOFA handling, EQ chain, crop and export scaling are
     * literally the 4ch path's, and speaker-independent stages (DF grid,
     * max_amp, crop) make the four captures mutually coherent. Deviation:
     * panel speaker gains stay realtime (not baked like fde_gain_*).
     * ============================================================================ */
    let upmix71BrirSetData = null; // { floats: Float32Array(16*taps), fs, taps }

    function getUpmix71BrirSet() {
      return upmix71BrirSetData;
    }

    function setUpmix71BrirSetData(floats, fs) {
      const taps = Math.floor(floats.length / 16);
      upmix71BrirSetData = { floats: Float32Array.from(floats.subarray(0, 16 * taps)), fs: fs || 48000, taps };
      return upmix71BrirSetData;
    }

    // Idle-memory lifecycle: the set is persisted to IDB at generation
    // (persistUpmix71BrirSet), so the resident floats can be dropped while
    // surround is off and restored on intent (js/upmix71.js enable path).
    function releaseUpmix71BrirSetData() {
      upmix71BrirSetData = null;
    }

    // Stable listener identity from the selects (sofa loadedListenerKey
    // formats vary by fetch path and caused false STALE reports).
    function upmix71ListenerIdentity() {
      const lt = document.getElementById("ashListenerTypeSelect")?.value || "";
      if (lt === "user_sofa") {
        const s = ashState.loadedListenerSofa;
        return `user:${s?.name || ""}|${s?.nMeasurements || ""}|${s?.fs || ""}`;
      }
      const list = lt === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const ds = list?.find((d) => d.id === document.getElementById("ashDatasetSelect")?.value) || list?.[0];
      const idx = parseInt(document.getElementById("ashListenerSelect")?.value, 10);
      const l = ds?.listeners?.[idx];
      return `${lt}:${ds?.id || ""}:${l?.id || idx}`;
    }

    function upmix71BrirKeyNow() {
      const cfg = state.upmix71;
      const dirs = UPMIX71_SPEAKERS.map((id) => `${cfg.channels[id].azimuthDeg},${cfg.channels[id].elevationDeg}`).join(";");
      const parts = [
        document.getElementById("ashSpaceSelect")?.value || "",
        upmix71ListenerIdentity(),
        dirs,
        document.getElementById("ashDirectGainSlider")?.value || "",
        document.getElementById("ashRoomTargetSelect")?.value || "",
        document.getElementById("ashDriverEarSelect")?.value || "",
        document.getElementById("ashLoudnessSelect")?.value || "",
        document.getElementById("ashLfExtSelect")?.value || "",
        document.getElementById("ashLfXoverSlider")?.value || "",
        document.getElementById("ashDirCorrectionSelect")?.value || "",
        document.getElementById("ashSampleRateSelect")?.value || "",
        document.getElementById("advSpatialRes")?.value || "",
        document.getElementById("ashFlGainInput")?.value || "",
        document.getElementById("ashFrGainInput")?.value || "",
        String(audioEngine.ctx?.sampleRate || ""),
        cfg.profile || "enhanced",
        cfg.centerSymmetrize ? "symC" : "rawC",
        "v5"
      ];
      return parts.join("|");
    }

    async function persistUpmix71BrirSet() {
      try {
        if (!upmix71BrirSetData || !state.upmix71.brirSetMeta) return;
        if (typeof persistIdbPut !== "function") return;
        const { floats, fs, taps } = upmix71BrirSetData;
        await persistIdbPut("kv", "upmix71BrirV5", {
          key: state.upmix71.brirSetMeta.key, fs, taps,
          data: floats.buffer.slice(0)
        });
      } catch (_) {}
    }

    let upmix71RestorePromise = null;
    function restoreUpmix71BrirSet() {
      // Guarded: boot restore races js/undo-redo.js undo-history restore (which is what
      // populates brirSetMeta), so callers may retry; one flight at a time.
      if (upmix71RestorePromise) return upmix71RestorePromise;
      const flight = (async () => {
        try {
          const meta = state.upmix71.brirSetMeta;
          if (!meta?.key || typeof persistIdbGet !== "function") { console.warn("upmix71 restore: no meta/key", { meta: !!meta, fn: typeof persistIdbGet }); return false; }
          const rec = await persistIdbGet("kv", "upmix71BrirV5");
          if (!rec || rec.key !== meta.key || !rec.data) {
            console.warn("upmix71 restore: rec mismatch", { hasRec: !!rec, recKey: rec?.key, metaKey: meta.key, hasData: !!rec?.data });
            state.upmix71.brirSetMeta = null; // stale/mirrored-era set: force regenerate
            return false;
          }
          const floats = new Float32Array(rec.data);
          if (floats.length < 16) return false;
          setUpmix71BrirSetData(floats, rec.fs || meta.fs || 48000);
          return true;
        } catch (e) {
          console.warn("upmix71 restore threw:", e);
          return false;
        }
      })();
      // Clear AFTER assignment: an async-IIFE finally would run before the
      // assignment on synchronous early returns, stranding a resolved promise.
      upmix71RestorePromise = flight;
      flight.then(() => { if (upmix71RestorePromise === flight) upmix71RestorePromise = null; });
      return flight;
    }

    async function generateUpmix71BrirSet(onStatus = null) {
      const cfg = state.upmix71;
      // Single-pass capture (js/ash-synthesis.js opts.captureDirs): grid/DF/EQ/crop/peak
      // run once; all 7 directions are captured from that shared pipeline.
      const dirOf = (id) => ({
        azimDeg: Math.round(upmix71SignedToAshAzimuth(cfg.channels[id].azimuthDeg) / 5) * 5 % 360,
        elevDeg: Math.max(-60, Math.min(60, Math.round((Number(cfg.channels[id].elevationDeg) || 0) / 5) * 5))
      });
      const captureDirs = ["FL", "FR", "C", "SL", "SR", "RL", "RR"].map(dirOf);
      // Direction interpolation plan: if the nearest *measured* SOFA direction
      // is >=1.5 deg off a requested grid direction, also capture the grid
      // neighbor on the other side and blend (js/upmix71.js blendNeighborPair).
      // Exact measured directions (common) plan w=0 and capture is unchanged.
      const interpPlan = captureDirs.map((d, i) => {
        const plan = { idx: i, w: 0, offsetDeg: 0, neighborAzimDeg: d.azimDeg };
        try {
          const sofa = ashState.loadedListenerSofa;
          if (sofa && sofa.sourcePositions && typeof sofaFindNearestDirectionAsh === "function") {
            const dirFix = typeof ashDirFixFromUi === "function"
              ? ashDirFixFromUi(document.getElementById("ashDirCorrectionSelect")?.value || "none") : null;
            const idx = sofaFindNearestDirectionAsh(sofa.sourcePositions, sofa.nMeasurements, d.azimDeg, d.elevDeg, dirFix);
            const actualAz = Number(sofa.sourcePositions[idx * 3]) || 0;
            const off = ((actualAz - d.azimDeg + 540) % 360) - 180;
            plan.offsetDeg = off;
            if (Math.abs(off) >= 1.5) {
              plan.w = Math.min(Math.abs(off) / 5, 0.5);
              plan.neighborAzimDeg = ((d.azimDeg - Math.sign(off) * 5) % 360 + 360) % 360;
            }
          }
        } catch (_) {}
        return plan;
      });
      const anyInterp = interpPlan.some((p) => p.w > 0);
      const captureDirsAll = anyInterp
        ? [...captureDirs, ...interpPlan.map((p, i) => ({ azimDeg: p.w > 0 ? p.neighborAzimDeg : captureDirs[i].azimDeg, elevDeg: captureDirs[i].elevDeg }))]
        : captureDirs;
      const STATE_KEYS = ["sampleRate", "brirNumChannels", "brirLengthSamples", "brirRawChannels", "brirLoaded",
        "brirFileName", "brirExportScale", "brirMaxAmpEst", "brirAvgMagBLf", "brirCropSamples", "brirProvenance",
        "brirGridSpectra", "brirTelemetry", "brirNormLinear", "brirFftSize", "brirPreparedFromPreset", "brirTimeWindow"];
      const SELECT_IDS = ["ashSampleRateSelect"];
      const savedState = {};
      for (const k of STATE_KEYS) savedState[k] = state[k];
      const savedAsh = { room: ashState.loadedRoomIr, listener: ashState.loadedListenerSofa };
      const savedCache = { key: audioEngine.brirBufferCacheKey, buf: audioEngine.brirBufferCache };
      const savedDom = {};
      for (const id of SELECT_IDS) savedDom[id] = document.getElementById(id)?.value;
      const pillRoom = document.getElementById("ashRoomStatusPill");
      const pillListener = document.getElementById("ashListenerStatusPill");
      const metaBox = document.getElementById("ashSofaMetaBox");
      const savedText = { room: pillRoom?.textContent, listener: pillListener?.textContent, meta: metaBox?.textContent };
      const origToast = window.showToast;
      const origPersist = window.persistGeneratedBrir;
      const origRes = savedDom.advSpatialRes;
      let pairOf = null;
      let genFs = 0;
      let genCapture = null;
      try { undoSuppressPoll = true; } catch (_) {}
      window.showToast = () => {};
      if (typeof origPersist === "function") window.persistGeneratedBrir = () => {};
      try {
        // Spatial res is honored as selected (upstream E-APO sets are
        // generated at the chosen res; panel dirs outside the post grid
        // export as silence there too). Export rate is forced to the ctx
        // rate when available as an option: E-APO requires IR rate ==
        // device rate, and this avoids a playback resample entirely.
        const rateSel = document.getElementById("ashSampleRateSelect");
        const ctxRate = audioEngine.ctx?.sampleRate || 0;
        if (rateSel && ctxRate && [...rateSel.options].some((o) => Number(o.value) === ctxRate)) {
          rateSel.value = String(ctxRate);
        }
        if (onStatus) onStatus("Synthesizing 7-speaker BRIR set (full ASH pipeline)…");
        // Never overlap the background HRIR-grid build (js/upmix71.js): both share
        // the worker pool, whose session reset would corrupt the other.
        try { if (typeof upmix71GridBuildPromise !== "undefined" && upmix71GridBuildPromise) await upmix71GridBuildPromise; } catch (_) {}
        const capture = await synthesizeAsh4chBrir({
          background: true,
          captureDirs: captureDirsAll,
          // Bake the ASH-studio fde FL/FR gains into the captured fronts so
          // they match the 4ch channels (upstream E-APO applies its own
          // per-channel gains on top at playback, here the panel gains).
          capturePairGainsDb: [
            parseFloat(document.getElementById("ashFlGainInput")?.value) || 0,
            parseFloat(document.getElementById("ashFrGainInput")?.value) || 0,
            0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0
          ],
          onProgress: (frac, label) => { if (onStatus) onStatus(label || "Synthesizing…"); }
        });
        if (!capture || !Array.isArray(capture.pairs) || capture.pairs.length < 7) {
          throw new Error("ASH synthesis produced no surround capture (check listener/room fetch above).");
        }
        genFs = capture.fs;
        genCapture = capture;
        if (anyInterp && capture.pairs.length >= 14 && typeof blendNeighborPair === "function") {
          for (const p of interpPlan) {
            if (p.w > 0) capture.pairs[p.idx] = blendNeighborPair(capture.pairs[p.idx], capture.pairs[7 + p.idx], p.w, capture.fs);
          }
        }
        // Speaker order FL FR C LFE SL SR RL RR; LFE reuses the C pair.
        const P = capture.pairs;
        pairOf = [P[0], P[1], P[2], P[2], P[3], P[4], P[5], P[6]];
      } finally {
        for (const k of STATE_KEYS) state[k] = savedState[k];
        ashState.loadedRoomIr = savedAsh.room;
        ashState.loadedListenerSofa = savedAsh.listener;
        audioEngine.brirBufferCacheKey = savedCache.key;
        audioEngine.brirBufferCache = savedCache.buf;
        for (const id of SELECT_IDS) {
          const el = document.getElementById(id);
          if (el && savedDom[id] !== undefined) el.value = savedDom[id];
        }
        if (typeof populateAshElevSelects === "function") populateAshElevSelects();
        if (typeof syncSpeakerPresetFromIndependent === "function") syncSpeakerPresetFromIndependent();
        if (pillRoom && savedText.room !== undefined) pillRoom.textContent = savedText.room;
        if (pillListener && savedText.listener !== undefined) pillListener.textContent = savedText.listener;
        if (metaBox && savedText.meta !== undefined) metaBox.textContent = savedText.meta;
        window.showToast = origToast;
        if (typeof origPersist === "function") window.persistGeneratedBrir = origPersist;
        try { undoSuppressPoll = false; } catch (_) {}
      }
      if (!pairOf) throw new Error("Surround BRIR capture incomplete.");
      let taps = Infinity;
      for (const pair of pairOf) for (const ch of pair) taps = Math.min(taps, ch.length);
      if (!isFinite(taps) || taps < 16) throw new Error("Captured BRIR set too short.");
      const floats = new Float32Array(16 * taps);
      pairOf.forEach((pair, s) => {
        floats.set(pair[0].subarray(0, taps), (s * 2) * taps);
        floats.set(pair[1].subarray(0, taps), (s * 2 + 1) * taps);
      });
      // Enhanced profile: bake center symmetrization into the stored set
      // (graph spectra and playback prep then agree; prep repeats it
      // idempotently for HRIR mode). Key above includes the profile.
      const centerSym = !!cfg.centerSymmetrize && cfg.profile !== "exact";
      if (centerSym && typeof symmetrizeCenterPairInFloats === "function") {
        symmetrizeCenterPairInFloats(floats, taps);
      }
      setUpmix71BrirSetData(floats, genFs);
      const sofa = ashState.loadedListenerSofa;
      const sectorOf = (id) => {
        try {
          const nSrc = ashState.loadedRoomIr?.sectors?.length || 7;
          return ashRoomSectorIdx(upmix71SignedToAshAzimuth(cfg.channels[id].azimuthDeg), nSrc);
        } catch (_) { return null; }
      };
      state.upmix71.brirSetMeta = {
        key: upmix71BrirKeyNow(), fs: genFs, taps,
        spaceId: document.getElementById("ashSpaceSelect")?.value || savedState.brirFileName || "",
        listenerName: sofa?.name || sofa?.loadedListenerKey || "",
        generatedAt: Date.now(),
        spatialRes: parseInt(document.getElementById("advSpatialRes")?.value, 10) || 0,
        profile: cfg.profile || "enhanced",
        centerSymmetrized: centerSym,
        exportScale: genCapture?.exportScale ?? null,
        peakGlobal: genCapture?.peakGlobal ?? null,
        fdeGainsDb: {
          fl: parseFloat(document.getElementById("ashFlGainInput")?.value) || 0,
          fr: parseFloat(document.getElementById("ashFrGainInput")?.value) || 0
        },
        interpolation: Object.fromEntries(interpPlan.filter((p) => p.w > 0).map((p) => [["FL", "FR", "C", "SL", "SR", "RL", "RR"][p.idx], { offsetDeg: p.offsetDeg, w: p.w, neighborAzimDeg: p.neighborAzimDeg }])),
        dirsActual: Object.fromEntries(UPMIX71_SPEAKERS.map((id) => [id, {
          azimDeg: Math.round(upmix71SignedToAshAzimuth(cfg.channels[id].azimuthDeg) / 5) * 5 % 360,
          elevDeg: Math.max(-60, Math.min(60, Math.round((Number(cfg.channels[id].elevationDeg) || 0) / 5) * 5)),
          sector: sectorOf(id)
        }]))
      };
      state.upmix71.source = "brir";
      await persistUpmix71BrirSet();
      try { if (typeof releaseRoomSectors === "function") releaseRoomSectors(ashState.loadedRoomIr); } catch (_) {}
      return upmix71BrirSetData;
    }

    // Boot restore (js/upmix71.js panel sync happens on its own init; re-sync after,
    // and redraw the graph: the set may arrive after js/undo-redo.js's boot recalc).
    restoreUpmix71BrirSet().then((ok) => {
      if (!ok) return;
      if (typeof syncUpmix71PanelFromState === "function") syncUpmix71PanelFromState();
      if (typeof refreshUpmix71SurroundGraph === "function") refreshUpmix71SurroundGraph();
    }).catch(() => {});
