    /**
     * ============================================================================
     * 20. UNDO / REDO (Ctrl/Cmd+Z) — snapshot-based history over the analyzer
     * state slices (headphone response, EffeTune preset incl. PEQ/pipeline utilities, BRIR,
     * APO overlay, and display/target settings). A 300 ms poll diffs the
     * current slices against the last captured snapshot; every distinct
     * change pushes the previous snapshot onto the undo stack, so EQ edits,
     * graph drags, file loads, synthesis and clears are all undoable without
     * instrumenting every mutation site. BRIR sample arrays are immutable
     * after load/synthesis (analysis/playback copy before transforming),
     * so snapshots reference them instead of cloning megabytes per entry.
     * Native text undo keeps priority inside text/number inputs.
     * ============================================================================
     */
    const UNDO_JSON_KEYS = [
      "iemPointsL", "iemPointsR", "iemLoaded", "iemLabel",
      "speakerTargetId", "anchorMode", "offsetTrimDb",
      "preset", "presetFileName", "apoOverlay",
      "smoothOctaves", "smoothDomain",
      "brirTimeWindow", "brirNorm1k", "brirNormLinear", "brirSumMode", "channelOrder",
      "upmix71",
      "visibleCurves"
    ];
    const UNDO_BRIR_SCALAR_KEYS = [
      "brirLoaded", "brirFileName", "brirNumChannels", "brirLengthSamples",
      "brirFftSize", "brirPreparedFromPreset", "sampleRate",
      "brirExportScale", "brirMaxAmpEst", "brirAvgMagBLf", "brirCropSamples", "brirProvenance"
    ];
    const UNDO_STACK_MAX = 30;
    const UNDO_COALESCE_MS = 1200;

    const undoStack = [];
    const redoStack = [];
    let undoLastSnap = null;
    let undoLastPushAt = 0;
    let undoApplying = false;
    let undoSuppressPoll = false;

    function undoCloneValue(v) {
      if (v === null || v === undefined) return v;
      if (typeof structuredClone === "function") {
        try { return structuredClone(v); } catch (_) {}
      }
      return JSON.parse(JSON.stringify(v));
    }

    function snapshotUndoState() {
      const j = {};
      for (const k of UNDO_JSON_KEYS) j[k] = undoCloneValue(state[k]);
      const b = {};
      for (const k of UNDO_BRIR_SCALAR_KEYS) b[k] = undoCloneValue(state[k]);
      return { j, b, chRef: state.brirRawChannels || null };
    }

    function undoSnapshotHash(snap) {
      return undoHashKey(JSON.stringify(snap.j), JSON.stringify(snap.b));
    }
    // app-core hash128 pair when ready (compact compare keys); plain
    // string concat otherwise. Both snapshot and live hashes go through
    // here, so equality semantics are identical either way.
    function undoHashKey(jStr, bStr) {
      if (typeof appHash128 === "function") {
        const a = appHash128(jStr), b = appHash128(bStr);
        if (a && b) return a + "|" + b;
      }
      return jStr + "|" + bStr;
    }

    function undoSnapshotsEqual(a, b) {
      return a.chRef === b.chRef && undoSnapshotHash(a) === undoSnapshotHash(b);
    }

    // Hash-first idle poll: stringify the live state slices once per tick
    // and only pay the structuredClone snapshot when the hash changed (the
    // common idle case). undoLastSnapHash mirrors undoLastSnap's hash;
    // chRef identity is checked alongside, and undoSnapshotsEqual remains
    // the exact arbiter on the changed path.
    let undoLastSnapHash = null;
    function undoLiveHash() {
      const j = {};
      for (const k of UNDO_JSON_KEYS) j[k] = state[k];
      const b = {};
      for (const k of UNDO_BRIR_SCALAR_KEYS) b[k] = state[k];
      return undoHashKey(JSON.stringify(j), JSON.stringify(b));
    }
    // Version-counter fast path for the idle poll: every input/change event
    // and every recalculateAll bumps the counter (js/calculation-engine.js),
    // so unchanged ticks skip the JSON.stringify hash entirely. A 5 s
    // safety tick still runs the full hash, catching any mutation path
    // that neither fires an event nor recalcs.
    let undoStateVersion = 0;
    let undoSeenVersion = -1;
    window.__undoBump = () => { undoStateVersion++; };
    document.addEventListener("input", () => { undoStateVersion++; }, true);
    document.addEventListener("change", () => { undoStateVersion++; }, true);

    function setUndoLastSnap(snap) {
      undoLastSnap = snap;
      undoLastSnapHash = snap ? undoSnapshotHash(snap) : null;
      undoSeenVersion = undoStateVersion;
    }

    function undoDiffLabel(prev, cur) {
      if (prev.chRef !== cur.chRef || prev.b.brirFileName !== cur.b.brirFileName || prev.b.brirLoaded !== cur.b.brirLoaded) {
        return cur.b.brirLoaded ? "BRIR load / synthesis" : "BRIR unload";
      }
      const pj = prev.j, cj = cur.j;
      if (pj.presetFileName !== cj.presetFileName) return "preset load";
      if (JSON.stringify(pj.preset) !== JSON.stringify(cj.preset)) return "EQ / pipeline change";
      if (pj.iemLoaded !== cj.iemLoaded || pj.iemLabel !== cj.iemLabel) return "Headphone load";
      if (JSON.stringify(pj.apoOverlay) !== JSON.stringify(cj.apoOverlay)) return "APO overlay change";
      if (JSON.stringify(pj.upmix71) !== JSON.stringify(cj.upmix71)) return "Virtual 7.1 change";
      if (JSON.stringify(pj.iemPointsL) !== JSON.stringify(cj.iemPointsL) || JSON.stringify(pj.iemPointsR) !== JSON.stringify(cj.iemPointsR)) return "Headphone change";
      return "settings change";
    }

    function syncUndoButtons() {
      const undoBtn = document.getElementById("undoBtn");
      const redoBtn = document.getElementById("redoBtn");
      const topU = undoStack[undoStack.length - 1];
      const topR = redoStack[redoStack.length - 1];
      if (undoBtn) {
        undoBtn.disabled = !topU;
        undoBtn.classList.toggle("opacity-40", !topU);
        undoBtn.classList.toggle("pointer-events-none", !topU);
        undoBtn.title = topU ? `Undo: ${topU.label} (Ctrl/Cmd+Z)` : "Undo (Ctrl/Cmd+Z) — nothing to undo";
      }
      if (redoBtn) {
        redoBtn.disabled = !topR;
        redoBtn.classList.toggle("opacity-40", !topR);
        redoBtn.classList.toggle("pointer-events-none", !topR);
        redoBtn.title = topR ? `Redo: ${topR.label} (Ctrl+Shift+Z)` : "Redo (Ctrl+Shift+Z) — nothing to redo";
      }
    }

    let undoPollTick = 0;
    function pollUndoState() {
      if (undoApplying || undoSuppressPoll || !undoLastSnap) return;
      if (document.hidden) return; // no editing happens in a hidden tab
      // 1 s tick: skip entirely while the version counter is unchanged
      // (the common idle case — no stringify, no settings build). Every
      // 5th tick runs the full hash as a safety net for mutation paths
      // that bypass both input events and recalculateAll.
      undoPollTick++;
      if (undoStateVersion === undoSeenVersion && (undoPollTick % 5) !== 0) return;
      undoSeenVersion = undoStateVersion;
      saveSettingsNow();
      let liveHash;
      try { liveHash = undoLiveHash(); } catch (_) { return; }
      if (liveHash === undoLastSnapHash
        && (state.brirRawChannels || null) === (undoLastSnap && undoLastSnap.chRef)) return;
      let cur;
      try { cur = snapshotUndoState(); } catch (_) { return; }
      if (undoSnapshotsEqual(undoLastSnap, cur)) { setUndoLastSnap(cur); return; }
      const label = undoDiffLabel(undoLastSnap, cur);
      const now = performance.now();
      const top = undoStack[undoStack.length - 1];
      // Coalesce bursts (typing, slider/graph drags) into one undo step.
      if (!(top && top.label === label && now - undoLastPushAt < UNDO_COALESCE_MS)) {
        undoStack.push({ snap: undoLastSnap, label });
        if (undoStack.length > UNDO_STACK_MAX) undoStack.shift();
        redoStack.length = 0;
        undoLastPushAt = now;
      }
      setUndoLastSnap(cur);
      syncUndoButtons();
      schedulePersistHistory();
    }

    function setValueIfExists(id, value) {
      const el = document.getElementById(id);
      if (el && value !== undefined && value !== null) el.value = String(value);
    }

    async function applyUndoSnapshot(snap) {
      undoApplying = true;
      try {
        if (!snap.chRef && snap.brirBlobId) await ensureSnapChRef(snap);
        for (const k of UNDO_JSON_KEYS) {
          if (k in snap.j) state[k] = undoCloneValue(snap.j[k]);
        }
        for (const k of UNDO_BRIR_SCALAR_KEYS) {
          if (k in snap.b) state[k] = undoCloneValue(snap.b[k]);
        }
        state.brirRawChannels = snap.chRef;
        if (typeof audioEngine !== "undefined" && audioEngine) audioEngine.brirBufferCacheKey = "";

        // Resync DOM controls that mirror the restored state.
        setValueIfExists("speakerTargetSelect", state.speakerTargetId);
        const targetLbl = getActiveSpeakerTargetLabel();
        const hdrLbl = document.getElementById("headerTargetBadge");
        if (hdrLbl) hdrLbl.textContent = targetLbl;
        const legLbl = document.getElementById("speakerTargetLegendLabel");
        if (legLbl) legLbl.textContent = targetLbl;
        const boundsBtn = document.getElementById("targetBoundsBtn");
        if (boundsBtn) boundsBtn.setAttribute("aria-pressed", state.visibleCurves?.targetBounds === false ? "false" : "true");
        document.querySelectorAll(".legend-toggle").forEach((btn) => {
          const key = btn.dataset.curve;
          if (key && state.visibleCurves) btn.classList.toggle("opacity-45", !state.visibleCurves[key]);
        });
        setValueIfExists("brirSumMode", state.brirSumMode);
        setValueIfExists("channelMapSelect", state.channelOrder);
        setValueIfExists("brirTimeWindow", state.brirTimeWindow);
        setValueIfExists("smoothDomainMode", state.smoothDomain);
        const norm1kEl = document.getElementById("brirNorm1kToggle");
        if (norm1kEl) norm1kEl.checked = Boolean(state.brirNorm1k);
        const trimEl = document.getElementById("offsetTrimSlider");
        if (trimEl) trimEl.value = String(state.offsetTrimDb ?? 0);
        const trimVal = document.getElementById("offsetTrimVal");
        if (trimVal) trimVal.textContent = `${(state.offsetTrimDb ?? 0) >= 0 ? "+" : ""}${(state.offsetTrimDb ?? 0).toFixed(1)} dB`;
        if (typeof setAnchorMode === "function") setAnchorMode(state.anchorMode);
        if (typeof setSmoothingOctaves === "function") setSmoothingOctaves(state.smoothOctaves);
        if (typeof syncUpmix71PanelFromState === "function") syncUpmix71PanelFromState();

        syncSlotCardVisuals();
        renderUtilityPipelineList();
        renderPeqWorkbench();
        analyzeBrirSpectraAndTelemetry();
        recalculateAll();
        // The restored snapshot may reference a surround BRIR set that is
        // not in memory yet (boot/undo race): load it from IDB, then
        // redraw so the surround-DF graph curve appears.
        try {
          if (state.upmix71?.brirSetMeta && typeof getUpmix71BrirSet === "function" && !getUpmix71BrirSet()
              && typeof restoreUpmix71BrirSet === "function") {
            restoreUpmix71BrirSet().then((ok) => {
              if (ok && typeof refreshUpmix71SurroundGraph === "function") refreshUpmix71SurroundGraph();
              if (typeof ensureUpmix71StageAndWire === "function") ensureUpmix71StageAndWire();
            }).catch(() => {});
          }
        } catch (_) {}
      } finally {
        undoApplying = false;
      }
      setUndoLastSnap(snapshotUndoState());
      syncUndoButtons();
    }

    async function performUndo() {
      const entry = undoStack.pop();
      if (!entry) {
        showToast("Nothing to undo.", "info");
        return;
      }
      redoStack.push({ snap: snapshotUndoState(), label: entry.label });
      if (redoStack.length > UNDO_STACK_MAX) redoStack.shift();
      try { await applyUndoSnapshot(entry.snap); } catch (err) { console.warn("Undo apply failed:", err); }
      schedulePersistHistory();
      showToast(`Undid: ${entry.label}`, "info");
    }

    async function performRedo() {
      const entry = redoStack.pop();
      if (!entry) {
        showToast("Nothing to redo.", "info");
        return;
      }
      undoStack.push({ snap: snapshotUndoState(), label: entry.label });
      if (undoStack.length > UNDO_STACK_MAX) undoStack.shift();
      try { await applyUndoSnapshot(entry.snap); } catch (err) { console.warn("Redo apply failed:", err); }
      schedulePersistHistory();
      showToast(`Redid: ${entry.label}`, "info");
    }

    function undoIsEditableTarget(t) {
      if (!t || t === document.body) return false;
      if (t.isContentEditable) return true;
      const tag = t.tagName;
      if (tag === "TEXTAREA") return true;
      if (tag === "INPUT") {
        const type = String(t.type || "text").toLowerCase();
        return ["text", "number", "search", "email", "url", "password", "tel", "date", "time", "month", "week", "datetime-local"].includes(type);
      }
      return false;
    }

    document.getElementById("undoBtn")?.addEventListener("click", performUndo);
    document.getElementById("redoBtn")?.addEventListener("click", performRedo);

    document.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = String(e.key || "").toLowerCase();
      if (key !== "z" && key !== "y") return;
      if (undoIsEditableTarget(e.target)) return; // native text undo wins in inputs
      const mushraBtn = document.getElementById("uiTabBtn-mushra");
      if (mushraBtn && mushraBtn.getAttribute("aria-selected") === "true") return;
      if (key === "y" || (key === "z" && e.shiftKey)) {
        e.preventDefault();
        performRedo();
      } else {
        e.preventDefault();
        performUndo();
      }
    });

    // =========================================================================
    // PERSISTENCE — last-used settings (localStorage), uploaded files and
    // the undo/redo history incl. BRIR buffers (IndexedDB), restored on the
    // next session so undo/redo keeps working across reloads.
    // =========================================================================
    const PERSIST_DB_NAME = "pubicBriqPersistV1";
    const PERSIST_SETTINGS_KEY = "pubic.settings.v1";
    const PERSIST_MAX_BLOB_BYTES = 64 * 1024 * 1024;
    const PERSIST_MAX_ENTRIES = 25;

    function persistDbOpen() {
      return new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
        const rq = indexedDB.open(PERSIST_DB_NAME, 1);
        rq.onupgradeneeded = () => {
          rq.result.createObjectStore("kv");
          rq.result.createObjectStore("files");
          rq.result.createObjectStore("brirBlobs");
        };
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error);
      });
    }
    async function persistIdbGet(store, key) {
      try {
        const db = await persistDbOpen();
        const v = await new Promise((resolve, reject) => {
          const tx = db.transaction(store, "readonly");
          const rq = tx.objectStore(store).get(key);
          rq.onsuccess = () => resolve(rq.result || null);
          rq.onerror = () => reject(rq.error);
        });
        db.close();
        return v;
      } catch (_) { return null; }
    }
    async function persistIdbPut(store, key, val) {
      try {
        const db = await persistDbOpen();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(store, "readwrite");
          const st = tx.objectStore(store);
          if (val === null || val === undefined) st.delete(key);
          else st.put(val, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      } catch (_) {}
    }
    async function persistIdbKeys(store) {
      try {
        const db = await persistDbOpen();
        const ks = await new Promise((resolve, reject) => {
          const tx = db.transaction(store, "readonly");
          const rq = tx.objectStore(store).getAllKeys();
          rq.onsuccess = () => resolve(rq.result || []);
          rq.onerror = () => reject(rq.error);
        });
        db.close();
        return ks;
      } catch (_) { return []; }
    }
    async function persistIdbClear(store) {
      try {
        const db = await persistDbOpen();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(store, "readwrite");
          tx.objectStore(store).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      } catch (_) {}
    }

    function persistSlotFiles(kind, files, meta) {
      const arr = files ? [...files] : [];
      const rec = arr.length
        ? { files: arr.map((f) => ({ name: f.name || kind, type: f.type || "", blob: f })), meta: meta || null, savedAt: Date.now() }
        : null;
      persistIdbPut("files", kind, rec);
    }
    function persistUploadedBlob(key, file) {
      if (file) persistIdbPut("files", key, { files: [{ name: file.name, type: file.type || "", blob: file }], savedAt: Date.now() });
    }
    function persistClearSlotFiles() {
      for (const k of ["iem", "preset", "brir", "apo"]) persistIdbPut("files", k, null);
    }
    function persistGeneratedBrir() {
      try {
        if (!state.brirLoaded || !state.brirRawChannels) return;
        const chs = state.brirRawChannels, frames = chs[0].length, sr = state.sampleRate || 44100;
        const blockAlign = 16, dataSize = frames * blockAlign;
        const buf = new ArrayBuffer(44 + dataSize);
        const dv = new DataView(buf);
        const ws = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
        ws(0, "RIFF"); dv.setUint32(4, 36 + dataSize, true); ws(8, "WAVE"); ws(12, "fmt ");
        dv.setUint32(16, 16, true); dv.setUint16(20, 3, true); dv.setUint16(22, 4, true);
        dv.setUint32(24, sr, true); dv.setUint32(28, sr * blockAlign, true);
        dv.setUint16(32, blockAlign, true); dv.setUint16(34, 32, true);
        ws(36, "data"); dv.setUint32(40, dataSize, true);
        let ptr = 44;
        for (let f = 0; f < frames; f++) for (let c = 0; c < 4; c++) { dv.setFloat32(ptr, chs[c][f] || 0, true); ptr += 4; }
        persistSlotFiles("brir", [new File([buf], state.brirFileName || "ASH_BRIR.wav", { type: "audio/wav" })]);
      } catch (_) {}
    }

    const SETTINGS_VALUE_IDS = [
      "ashSpaceCategorySelect", "ashSpaceSelect", "ashListenerTypeSelect",
      "ashDirCorrectionSelect", "ashSpeakerAngleSelect",
      "ashFlAzimSelect", "ashFrAzimSelect", "ashFlElevSelect", "ashFrElevSelect", "ashFlGainInput", "ashFrGainInput",
      "ashRoomTargetSelect", "ashDriverEarSelect", "ashLoudnessSelect", "ashLfExtSelect", "ashLfXoverSlider",
      "ashDirectGainSlider", "ashSampleRateSelect", "ashExportBitDepthSelect",
      "advGeneralFirLen", "advSpatialRes", "advCorsProxy", "advForceSymmetry", "advDirectPolarity",
      "advDfCalib", "advSuppCutoff", "advEarlyReflDelay", "advCalibMethod", "advCalibFactor",
      "advCalibSmoothN", "advCalibLowHz", "advCalibHighHz", "advTailCropDb", "advMaxOutLen",
      "liveCtxSampleRateSelect", "liveLatencyHintSelect",
      "upmix71LayoutSelect", "upmix71SourceSelect", "upmix71MethodSelect", "upmix71SideDelayInput", "upmix71RearDelayInput", "upmix71PreampInput",
      "upmix71Gain_FL", "upmix71Gain_FR", "upmix71Gain_C", "upmix71Gain_LFE", "upmix71Gain_SL", "upmix71Gain_SR", "upmix71Gain_RL", "upmix71Gain_RR",
      "upmix71Az_FL", "upmix71Az_FR", "upmix71Az_C", "upmix71Az_LFE", "upmix71Az_SL", "upmix71Az_SR", "upmix71Az_RL", "upmix71Az_RR",
      "upmix71El_FL", "upmix71El_FR", "upmix71El_C", "upmix71El_LFE", "upmix71El_SL", "upmix71El_SR", "upmix71El_RL", "upmix71El_RR"
    ];
    const SETTINGS_CHECKED_IDS = [
      "ashLfAutoCheck", "ashHpRolloffCheck", "advLfNoiseSupp", "advZeroPhaseSupp", "advZeroPhaseLfExt", "upmix71AutoPreampCheck"
    ];
    let undoLastSettingsHash = "";

    function buildPersistSettings() {
      const controls = {};
      for (const id of SETTINGS_VALUE_IDS) { const el = document.getElementById(id); if (el) controls[id] = { v: el.value }; }
      for (const id of SETTINGS_CHECKED_IDS) { const el = document.getElementById(id); if (el) controls[id] = { c: el.checked }; }
      let listener = null;
      try {
        const lt = document.getElementById("ashListenerTypeSelect")?.value || "dummy";
        const list = lt === "human" ? ashState.datasets.human : ashState.datasets.dummy;
        const ds = list?.find((d) => d.id === document.getElementById("ashDatasetSelect")?.value);
        const l = ds?.listeners?.[parseInt(document.getElementById("ashListenerSelect")?.value, 10)];
        listener = { type: lt, datasetId: ds?.id || null, listenerId: l?.id || null };
      } catch (_) {}
      return {
        v: 1, savedAt: Date.now(), controls, listener,
        viewport: { yMin: state.yMin, yMax: state.yMax, fMin: state.fMin, fMax: state.fMax }
      };
    }
    function saveSettingsNow() {
      try {
        const s = buildPersistSettings();
        const h = JSON.stringify(s.controls) + "|" + JSON.stringify(s.listener) + "|" + JSON.stringify(s.viewport);
        if (h === undoLastSettingsHash) return;
        undoLastSettingsHash = h;
        localStorage.setItem(PERSIST_SETTINGS_KEY, JSON.stringify(s));
      } catch (_) {}
    }
    function readPersistedSettings() {
      try {
        const raw = localStorage.getItem(PERSIST_SETTINGS_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (_) { return null; }
    }

    let persistTimer = null, persistDirty = false, persistInFlight = false;
    function schedulePersistHistory() {
      persistDirty = true;
      clearTimeout(persistTimer);
      persistTimer = setTimeout(() => { persistHistory().catch(() => {}); }, 800);
    }
    async function persistHistory() {
      if (persistInFlight) { schedulePersistHistory(); return; }
      if (!persistDirty) return;
      persistInFlight = true;
      persistDirty = false;
      try {
        const blobStore = new Map();
        let blobSeq = 0;
        const serializeSnap = (snap) => {
          let brirBlobId = null, chLens = null;
          if (snap.chRef) {
            let rec = blobStore.get(snap.chRef);
            if (!rec) {
              const total = snap.chRef.reduce((a, c) => a + c.length, 0);
              const buf = new ArrayBuffer(total * 4);
              const view = new Float32Array(buf);
              let off = 0;
              for (const c of snap.chRef) { view.set(c, off); off += c.length; }
              rec = { id: `b${Date.now()}_${blobSeq++}`, buf, bytes: total * 4 };
              blobStore.set(snap.chRef, rec);
            }
            brirBlobId = rec.id;
            chLens = snap.chRef.map((c) => c.length);
            snap.brirBlobId = rec.id;
            snap.chLens = chLens;
          }
          return { j: undoCloneValue(snap.j), b: undoCloneValue(snap.b), brirBlobId, chLens };
        };
        let undoSer = undoStack.slice(-PERSIST_MAX_ENTRIES).map((e) => ({ label: e.label, snap: serializeSnap(e.snap) }));
        let redoSer = redoStack.slice(-PERSIST_MAX_ENTRIES).map((e) => ({ label: e.label, snap: serializeSnap(e.snap) }));
        const currentSer = serializeSnap(snapshotUndoState());
        const usedIds = () => {
          const s = new Set();
          const add = (x) => { if (x?.snap?.brirBlobId) s.add(x.snap.brirBlobId); };
          undoSer.forEach(add); redoSer.forEach(add);
          if (currentSer.brirBlobId) s.add(currentSer.brirBlobId);
          return s;
        };
        const totalUsedBytes = () => {
          const u = usedIds();
          let t = 0;
          for (const rec of blobStore.values()) if (u.has(rec.id)) t += rec.bytes;
          return t;
        };
        while (totalUsedBytes() > PERSIST_MAX_BLOB_BYTES && undoSer.length > 1) undoSer.shift();
        while (totalUsedBytes() > PERSIST_MAX_BLOB_BYTES && redoSer.length > 1) redoSer.shift();
        const used = usedIds();
        await persistIdbClear("brirBlobs");
        for (const rec of blobStore.values()) {
          if (used.has(rec.id)) await persistIdbPut("brirBlobs", rec.id, rec.buf);
        }
        await persistIdbPut("kv", "historyV1", { undo: undoSer, redo: redoSer, current: currentSer, savedAt: Date.now() });
        trimUndoSnapChRefMemory();
      } catch (err) {
        console.warn("Undo history persist failed:", err);
      }
      persistInFlight = false;
      if (persistDirty) schedulePersistHistory();
    }
    function deserializePersistedSnap(s, blobs, chCache = null) {
      if (!s) return null;
      let chRef = null;
      if (s.brirBlobId && blobs[s.brirBlobId] && Array.isArray(s.chLens)) {
        // Share one decoded channel set per blob id across all history
        // entries (arrays are immutable by contract — see header). The
        // previous per-entry .slice() copies multiplied BRIR memory by
        // the number of surviving history entries.
        if (chCache && chCache.has(s.brirBlobId)) {
          chRef = chCache.get(s.brirBlobId);
        } else {
          const all = new Float32Array(blobs[s.brirBlobId].slice(0));
          let off = 0;
          chRef = s.chLens.map((len) => { const a = all.slice(off, off + len); off += len; return a; });
          if (!chRef.length) chRef = null;
          if (chCache && chRef) chCache.set(s.brirBlobId, chRef);
        }
      }
      return { j: s.j || {}, b: s.b || {}, chRef, brirBlobId: s.brirBlobId || null, chLens: Array.isArray(s.chLens) ? s.chLens : null };
    }
    // Idle-memory lifecycle: history snapshots persist their channels to
    // the IDB blob store, so only the newest snaps (within a byte budget)
    // keep channel arrays resident; older snaps reload from their blob
    // on undo/redo (ensureSnapChRef). The poll baseline (undoLastSnap) is
    // never trimmed — it is not part of either stack.
    const UNDO_INMEM_CHREF_MAX_BYTES = 8 * 1024 * 1024;
    function trimUndoSnapChRefMemory() {
      let used = 0;
      const visit = (stack) => {
        for (let i = stack.length - 1; i >= 0; i--) {
          const snap = stack[i]?.snap;
          if (!snap?.chRef) continue;
          const bytes = snap.chRef.reduce((a, c) => a + (c.byteLength || 0), 0);
          if (used + bytes <= UNDO_INMEM_CHREF_MAX_BYTES) used += bytes;
          else if (snap.brirBlobId) snap.chRef = null;
        }
      };
      try { visit(undoStack); visit(redoStack); } catch (_) {}
    }
    async function ensureSnapChRef(snap) {
      if (!snap || snap.chRef || !snap.brirBlobId) return snap?.chRef || null;
      try {
        const buf = await persistIdbGet("brirBlobs", snap.brirBlobId);
        if (buf && Array.isArray(snap.chLens) && snap.chLens.length) {
          const all = new Float32Array(buf.slice(0));
          const chRef = [];
          let off = 0;
          for (const len of snap.chLens) { chRef.push(all.slice(off, off + len)); off += len; }
          if (chRef.length) { snap.chRef = chRef; return chRef; }
        }
      } catch (_) {}
      return snap.chRef || null;
    }

    async function loadPersistedHistory() {
      const rec = await persistIdbGet("kv", "historyV1");
      if (!rec) return null;
      const blobs = {};
      for (const k of await persistIdbKeys("brirBlobs")) {
        const v = await persistIdbGet("brirBlobs", k);
        if (v) blobs[k] = v;
      }
      const chCache = new Map();
      const de = (e) => {
        if (!e?.snap) return null;
        if (e.snap.brirBlobId && !blobs[e.snap.brirBlobId]) return null;
        return { label: e.label || "change", snap: deserializePersistedSnap(e.snap, blobs, chCache) };
      };
      const current = rec.current && !(rec.current.brirBlobId && !blobs[rec.current.brirBlobId])
        ? deserializePersistedSnap(rec.current, blobs, chCache)
        : null;
      return {
        undo: (rec.undo || []).map(de).filter(Boolean),
        redo: (rec.redo || []).map(de).filter(Boolean),
        current
      };
    }

    async function restoreSlotFiles() {
      const handlers = { iem: handleIemFiles, preset: handlePresetFiles, brir: handleBrirFiles, apo: handleApoFiles };
      for (const kind of ["iem", "preset", "apo", "brir"]) {
        const rec = await persistIdbGet("files", kind);
        if (!rec?.files?.length) continue;
        const files = rec.files.map((f) => new File([f.blob], f.name, { type: f.type || "" }));
        try {
          if (kind === "iem" && rec.meta?.pasteChannel) {
            parseCompensatedIemText(await files[0].text(), rec.meta.pasteChannel, files[0].name);
          } else {
            await handlers[kind](files);
          }
        } catch (_) {}
      }
    }

    async function restorePersistedUploads() {
      try {
        const rtRec = await persistIdbGet("files", "userRoomTarget");
        const rtFile = rtRec?.files?.[0];
        if (rtFile) {
          const npy = parseNpyArrayBuffer(await rtFile.blob.arrayBuffer());
          const rowLen = npy.shape[npy.shape.length - 1];
          const vals = npy.values.length > rowLen && npy.shape.length > 1 ? npy.values.subarray(0, rowLen) : npy.values;
          ashState.userRoomTargetFir = Float64Array.from(vals, Number);
          const sel = document.getElementById("ashRoomTargetSelect");
          let opt = sel.querySelector('option[value="user"]');
          if (!opt) { opt = document.createElement("option"); opt.value = "user"; sel.appendChild(opt); }
          opt.textContent = `User .npy (${rtFile.name})`;
        }
      } catch (_) {}
      try {
        const subRec = await persistIdbGet("files", "userSub");
        const subFile = subRec?.files?.[0];
        if (subFile) {
          const npy = parseNpyArrayBuffer(await subFile.blob.arrayBuffer());
          const perCh = npy.shape[npy.shape.length - 1];
          let chs;
          if (npy.shape.length >= 2 && npy.values.length >= 2 * perCh) {
            chs = [0, 1].map((c) => Float64Array.from(npy.values.subarray(c * perCh, (c + 1) * perCh), Number));
          } else {
            const mono = Float64Array.from(npy.values, Number);
            chs = [mono, Float64Array.from(mono)];
          }
          ashState.userSubChs = chs;
          const sel = document.getElementById("ashLfExtSelect");
          let opt = sel.querySelector('option[value="user"]');
          if (!opt) { opt = document.createElement("option"); opt.value = "user"; sel.appendChild(opt); }
          opt.textContent = `User .npy (${subFile.name})`;
        }
      } catch (_) {}
      try {
        const sofaRec = await persistIdbGet("files", "userSofa");
        const sofaFile = sofaRec?.files?.[0];
        if (sofaFile) {
          const sofa = await parseSofaArrayBuffer(await sofaFile.blob.arrayBuffer(), sofaFile.name);
          sofa.loadedListenerKey = `user|${sofaFile.name}`;
          sofa.loadedKind = "sofa";
          ashState.loadedListenerSofa = sofa;
          document.getElementById("ashListenerStatusPill").textContent = `User SOFA (${sofa.irLen} smp)`;
          document.getElementById("ashSofaMetaBox").textContent = `User SOFA: ${sofa.name} | ${sofa.nMeasurements} dirs × ${sofa.nReceivers} ears × ${sofa.irLen} smp @ ${sofa.fs} Hz`;
        }
      } catch (_) {}
      try {
        const roomRec = await persistIdbGet("files", "customRoom");
        const roomFile = roomRec?.files?.[0];
        if (roomFile) {
          const buf = await roomFile.blob.arrayBuffer();
          if (roomFile.name.toLowerCase().endsWith(".sofa")) {
            const sofa = await parseSofaArrayBuffer(buf, roomFile.name);
            ashState.loadedRoomIr = { name: roomFile.name, fs: sofa.fs, rt60: 0.4, sofa };
            document.getElementById("ashRoomStatusPill").textContent = `Custom SOFA (${sofa.nMeasurements} pts)`;
          } else {
            const wav = await parseWavBuffer(buf);
            ashState.loadedRoomIr = { name: roomFile.name, fs: wav.sampleRate, rt60: wav.numFrames / wav.sampleRate, channels: wav.fourCh };
            document.getElementById("ashRoomStatusPill").textContent = `Custom WAV (${wav.numFrames} smp)`;
          }
        }
      } catch (_) {}
    }

    function applyPersistedSettings(s) {
      if (!s?.controls) return;
      const C = s.controls;
      const setV = (id) => { const el = document.getElementById(id); if (el && C[id] && "v" in C[id]) el.value = C[id].v; };
      const setC = (id) => { const el = document.getElementById(id); if (el && C[id] && "c" in C[id]) el.checked = !!C[id].c; };
      const dispatch = (id) => { const el = document.getElementById(id); if (el) el.dispatchEvent(new Event("change", { bubbles: true })); };
      if (C.ashSpaceCategorySelect) { setV("ashSpaceCategorySelect"); dispatch("ashSpaceCategorySelect"); }
      if (C.ashSpaceSelect) { setV("ashSpaceSelect"); dispatch("ashSpaceSelect"); }
      if (C.ashListenerTypeSelect) { setV("ashListenerTypeSelect"); dispatch("ashListenerTypeSelect"); }
      if (C.advSpatialRes) { setV("advSpatialRes"); dispatch("advSpatialRes"); }
      if (C.ashSpeakerAngleSelect) { setV("ashSpeakerAngleSelect"); dispatch("ashSpeakerAngleSelect"); }
      for (const id of SETTINGS_VALUE_IDS) setV(id);
      for (const id of SETTINGS_CHECKED_IDS) setC(id);
      const vp = s.viewport;
      if (vp) {
        if (isFinite(vp.yMin)) state.yMin = vp.yMin;
        if (isFinite(vp.yMax)) state.yMax = vp.yMax;
        if (isFinite(vp.fMin)) state.fMin = vp.fMin;
        if (isFinite(vp.fMax)) state.fMax = vp.fMax;
      }
    }

    async function restorePersistedListener(sel) {
      if (!sel || sel.type === "user_sofa") return;
      for (let i = 0; i < 120 && !ashState.catalogLoaded; i++) {
        await new Promise((r) => setTimeout(r, 500));
      }
      try {
        const list = sel.type === "human" ? ashState.datasets.human : ashState.datasets.dummy;
        const ds = list?.find((d) => d.id === sel.datasetId);
        if (!ds) return;
        const dsEl = document.getElementById("ashDatasetSelect");
        dsEl.value = ds.id;
        dsEl.dispatchEvent(new Event("change", { bubbles: true }));
        const idx = ds.listeners.findIndex((l) => l.id === sel.listenerId);
        if (idx >= 0) {
          const lsEl = document.getElementById("ashListenerSelect");
          lsEl.value = String(idx);
          lsEl.dispatchEvent(new Event("change", { bubbles: true }));
          await fetchSelectedListenerSofa();
        }
      } catch (_) {}
    }

    async function restorePersistedSession() {
      // Boot gate: cores ready before any restore-driven recalculateAll.
      try { if (typeof initAshMainCore === "function") await initAshMainCore(); } catch (_) {}
      try { if (typeof initAppCore === "function") await initAppCore(); } catch (_) {}
      undoSuppressPoll = true;
      const origToast = window.showToast;
      window.showToast = () => {};
      try {
        const settings = readPersistedSettings();
        await restoreSlotFiles();
        await restorePersistedUploads();
        applyPersistedSettings(settings);
        const hist = await loadPersistedHistory();
        if (hist) {
          undoStack.length = 0;
          redoStack.length = 0;
          for (const e of hist.undo) undoStack.push(e);
          for (const e of hist.redo) redoStack.push(e);
          if (undoStack.length > UNDO_STACK_MAX) undoStack.splice(0, undoStack.length - UNDO_STACK_MAX);
          if (redoStack.length > UNDO_STACK_MAX) redoStack.splice(0, redoStack.length - UNDO_STACK_MAX);
          trimUndoSnapChRefMemory();
          if (hist.current) await applyUndoSnapshot(hist.current);
        }
        if (settings?.listener) await restorePersistedListener(settings.listener);
      } catch (err) {
        console.warn("Session restore failed:", err);
      }
      window.showToast = origToast;
      setUndoLastSnap(snapshotUndoState());
      undoSuppressPoll = false;
      syncUndoButtons();
    }

    setUndoLastSnap(snapshotUndoState());
    syncUndoButtons();
    setInterval(pollUndoState, 1000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") { saveSettingsNow(); schedulePersistHistory(); }
    });
    window.addEventListener("beforeunload", () => { saveSettingsNow(); persistHistory().catch(() => {}); });
    restorePersistedSession().catch((err) => console.warn("Session restore failed:", err));
