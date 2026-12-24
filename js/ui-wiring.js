    /**
     * ============================================================================
     * 10. DIRECT GRAPH ZOOM/PAN, HOVER HUD, DRAG-AND-DROP & UI EVENT WIRING
     * ============================================================================
     */
    function bindDropZone(elementId, onFiles) {
      const el = document.getElementById(elementId);
      if (!el) return;
      el.addEventListener("dragover", (e) => {
        e.preventDefault();
        el.classList.add("lg-drop-active");
      });
      el.addEventListener("dragleave", () => {
        el.classList.remove("lg-drop-active");
      });
      el.addEventListener("drop", (e) => {
        e.preventDefault();
        el.classList.remove("lg-drop-active");
        if (e.dataTransfer?.files?.length) {
          onFiles(Array.from(e.dataTransfer.files));
        }
      });
    }

    // Dry/Wet audition controls removed: state.dwPercent stays at its 100%
    // default internally (preset IR Reverb stage remains authoritative).

    function setSmoothingOctaves(oct) {
      state.smoothOctaves = Math.max(0, Math.min(2.5, oct));
      document.getElementById("smoothSlider").value = String(state.smoothOctaves);
      const label = state.smoothOctaves <= 1e-5 ? "Off" : `${state.smoothOctaves.toFixed(2)} oct`;
      const pill = Array.from(document.querySelectorAll(".smooth-pill")).find((b) => Math.abs(parseFloat(b.dataset.oct) - state.smoothOctaves) < 0.005);
      const pillLabel = pill ? pill.textContent.trim() : "";
      document.getElementById("smoothBadge").textContent = pillLabel ? (pillLabel.includes("oct") || pillLabel === "Off" ? pillLabel : `${pillLabel} oct`) : label;
      document.getElementById("smoothSliderVal").textContent = label;

      document.querySelectorAll(".smooth-pill").forEach((btn) => {
        const bOct = parseFloat(btn.dataset.oct);
        const active = Math.abs(bOct - state.smoothOctaves) < 0.005;
        btn.className = active
          ? "smooth-pill lg-btn lg-btn-on py-1.5"
          : "smooth-pill lg-btn py-1.5 text-ink";
      });
      recalculateAll();
    }

    // Slot 1 Handlers: Compensated headphone FR
    async function handleIemFiles(files) {
      if (typeof persistSlotFiles === "function") persistSlotFiles("iem", files);
      try {
        if (files.length >= 2) {
          const t1 = await files[0].text();
          const t2 = await files[1].text();
          const f1Lower = files[0].name.toLowerCase();
          const isFirstRight = /\br\b|_r\.|-r\.|right/.test(f1Lower);
          parseCompensatedIemText(t1, isFirstRight ? "R" : "L", files[0].name);
          parseCompensatedIemText(t2, isFirstRight ? "L" : "R", `${files[0].name} + ${files[1].name}`);
          showToast(`Loaded stereo headphone pair: ${files[0].name} & ${files[1].name}`, "success");
        } else if (files.length === 1) {
          const text = await files[0].text();
          parseCompensatedIemText(text, "BOTH", files[0].name);
          showToast(`Loaded compensated headphone FR: ${files[0].name}`, "success");
        }
      } catch (err) {
        showToast(`Headphone FR parse error: ${err.message}`, "error");
      }
    }

    document.getElementById("iemFileInput").addEventListener("change", (e) => {
      if (e.target.files?.length) handleIemFiles(Array.from(e.target.files));
      e.target.value = "";
    });
    bindDropZone("iemDropZone", handleIemFiles);
    document.getElementById("unloadIemBtn").addEventListener("click", () => {
      if (typeof persistSlotFiles === "function") persistSlotFiles("iem", []);
      state.iemPointsL = [...UNITY_PASS_THROUGH_BASELINE];
      state.iemPointsR = [...UNITY_PASS_THROUGH_BASELINE];
      state.iemLoaded = false;
      state.iemLabel = "None loaded";
      syncSlotCardVisuals();
      recalculateAll();
      showToast("Unloaded headphone FR (reset to 0.0 dB unity).", "info");
    });

    // Slot 2 Handlers: EffeTune Preset JSON
    async function handlePresetFiles(files) {
      if (!files[0]) return;
      if (typeof persistSlotFiles === "function") persistSlotFiles("preset", files);
      try {
        const text = await files[0].text();
        loadEffeTunePresetObject(JSON.parse(text), files[0].name);
        showToast(`Loaded EffeTune preset: ${files[0].name}`, "success");
      } catch (err) {
        showToast(`Preset parse error: ${err.message}`, "error");
      }
    }

    document.getElementById("presetFileInput").addEventListener("change", (e) => {
      if (e.target.files?.length) handlePresetFiles(Array.from(e.target.files));
      e.target.value = "";
    });
    bindDropZone("presetDropZone", handlePresetFiles);
    document.getElementById("unloadPresetBtn").addEventListener("click", () => {
      if (typeof persistSlotFiles === "function") persistSlotFiles("preset", []);
      state.preset = null;
      state.presetFileName = "";
      if (state.brirLoaded) analyzeBrirSpectraAndTelemetry();
      syncSlotCardVisuals();
      renderUtilityPipelineList();
      renderPeqWorkbench();
      recalculateAll();
      showToast("Unloaded EffeTune preset.", "info");
    });

    // Slot 3 Handlers: 4-Channel BRIR WAV
    async function handleBrirFiles(files) {
      if (!files[0]) return;
      if (typeof persistSlotFiles === "function") persistSlotFiles("brir", files);
      try {
        const buf = await files[0].arrayBuffer();
        const parsed = await parseWavBuffer(buf);
        state.sampleRate = parsed.sampleRate;
        state.brirNumChannels = parsed.numChannels;
        state.brirLengthSamples = parsed.numFrames;
        state.brirRawChannels = parsed.fourCh;
        state.brirLoaded = true;
        state.brirFileName = files[0].name;
        audioEngine.brirBufferCacheKey = "";

        analyzeBrirSpectraAndTelemetry();
        syncSlotCardVisuals();
        recalculateAll();
        showToast(`Loaded 4ch BRIR: ${files[0].name} (${parsed.numFrames} samples @ ${parsed.sampleRate} Hz)`, "success");
      } catch (err) {
        showToast(`BRIR WAV error: ${err.message}`, "error");
      }
    }

    document.getElementById("brirFileInput").addEventListener("change", (e) => {
      if (e.target.files?.length) handleBrirFiles(Array.from(e.target.files));
      e.target.value = "";
    });
    bindDropZone("brirDropZone", handleBrirFiles);
    document.getElementById("unloadBrirBtn").addEventListener("click", () => {
      if (typeof persistSlotFiles === "function") persistSlotFiles("brir", []);
      state.brirLoaded = false;
      state.brirFileName = "";
      state.brirRawChannels = null;
      state.brirGridSpectra = null;
      state.brirTelemetry = null;
      audioEngine.brirBufferCacheKey = "";
      audioEngine.brirBufferCache = null;
      analyzeBrirSpectraAndTelemetry();
      syncSlotCardVisuals();
      recalculateAll();
      showToast("Unloaded BRIR WAV.", "info");
    });

    // Slot 4 Handlers: Equalizer APO Overlay
    async function handleApoFiles(files) {
      if (!files[0]) return;
      if (typeof persistSlotFiles === "function") persistSlotFiles("apo", files);
      try {
        const text = await files[0].text();
        parseEqualizerApoText(text, files[0].name);
        showToast(`Loaded Equalizer APO overlay: ${files[0].name}`, "success");
      } catch (err) {
        showToast(`APO parse error: ${err.message}`, "error");
      }
    }

    document.getElementById("apoFileInput").addEventListener("change", (e) => {
      if (e.target.files?.length) handleApoFiles(Array.from(e.target.files));
      e.target.value = "";
    });
    bindDropZone("apoDropZone", handleApoFiles);
    document.getElementById("unloadApoBtn").addEventListener("click", () => {
      if (typeof persistSlotFiles === "function") persistSlotFiles("apo", []);
      state.apoOverlay = { enabled: true, preampDb: 0.0, filters: [], fileName: "" };
      syncSlotCardVisuals();
      renderPeqWorkbench();
      recalculateAll();
      showToast("Unloaded Equalizer APO overlay.", "info");
    });

    // Global Clear All Button
    document.getElementById("clearAllBtn").addEventListener("click", () => {
      if (typeof persistClearSlotFiles === "function") persistClearSlotFiles();
      state.iemPointsL = [...UNITY_PASS_THROUGH_BASELINE];
      state.iemPointsR = [...UNITY_PASS_THROUGH_BASELINE];
      state.iemLoaded = false;
      state.iemLabel = "None loaded";
      state.preset = null;
      state.presetFileName = "";
      state.brirLoaded = false;
      state.brirFileName = "";
      state.brirRawChannels = null;
      state.brirGridSpectra = null;
      state.brirTelemetry = null;
      state.apoOverlay = { enabled: true, preampDb: 0.0, filters: [], fileName: "" };
      audioEngine.brirBufferCacheKey = "";
      audioEngine.brirBufferCache = null;

      analyzeBrirSpectraAndTelemetry();
      syncSlotCardVisuals();
      renderUtilityPipelineList();
      renderPeqWorkbench();
      recalculateAll();
      showToast("Cleared all 4 slots to clean 0.0 dB unity state.", "info");
    });

    // Quick-Paste Modal Controls
    let currentPasteMode = "iem";
    function openPasteModal(mode) {
      currentPasteMode = mode;
      const modal = document.getElementById("pasteModal");
      const title = document.getElementById("pasteModalTitle");
      const sub = document.getElementById("pasteModalSubtitle");
      const chRow = document.getElementById("pasteChannelRow");
      const ta = document.getElementById("pasteTextarea");
      ta.value = "";

      if (mode === "iem") {
        title.textContent = "Paste headphone response";
        sub.textContent = "2 columns (freq, dB) or 3 columns (freq, L, R) — e.g. Squiglink, AutoEQ, REW.";
        chRow.classList.remove("hidden");
      } else if (mode === "preset") {
        title.textContent = "Paste EffeTune preset";
        sub.textContent = "JSON with a 'pipeline' array.";
        chRow.classList.add("hidden");
      } else {
        title.textContent = "Paste APO .txt";
        sub.textContent = "Preamp, Channel and Filter lines (Equalizer APO format).";
        chRow.classList.add("hidden");
      }
      modal.classList.remove("hidden");
      ta.focus();
    }

    document.getElementById("openPasteIemBtn").addEventListener("click", () => openPasteModal("iem"));
    document.getElementById("openPastePresetBtn").addEventListener("click", () => openPasteModal("preset"));
    document.getElementById("openPasteApoBtn").addEventListener("click", () => openPasteModal("apo"));
    document.getElementById("closePasteModalBtn").addEventListener("click", () => document.getElementById("pasteModal").classList.add("hidden"));
    document.getElementById("cancelPasteBtn").addEventListener("click", () => document.getElementById("pasteModal").classList.add("hidden"));

    document.getElementById("applyPasteBtn").addEventListener("click", () => {
      const text = document.getElementById("pasteTextarea").value.trim();
      if (!text) return;
      try {
        if (currentPasteMode === "iem") {
          const ch = document.getElementById("pasteChannelTarget").value;
          parseCompensatedIemText(text, ch, "Pasted headphone FR");
          if (typeof persistSlotFiles === "function") persistSlotFiles("iem", [new File([text], "Pasted headphone FR.txt", { type: "text/plain" })], { pasteChannel: ch });
          showToast("Applied pasted compensated headphone FR.", "success");
        } else if (currentPasteMode === "preset") {
          loadEffeTunePresetObject(JSON.parse(text), "Pasted Preset");
          if (typeof persistSlotFiles === "function") persistSlotFiles("preset", [new File([text], "Pasted Preset.effetune_preset", { type: "application/json" })]);
          showToast("Applied pasted EffeTune preset JSON.", "success");
        } else {
          parseEqualizerApoText(text, "Pasted APO Overlay");
          if (typeof persistSlotFiles === "function") persistSlotFiles("apo", [new File([text], "Pasted APO Overlay.txt", { type: "text/plain" })]);
          showToast("Applied pasted Equalizer APO overlay.", "success");
        }
        document.getElementById("pasteModal").classList.add("hidden");
      } catch (err) {
        showToast(`Paste error: ${err.message}`, "error");
      }
    });

    // Workbench Add Section / Add 15-Band PEQ & Tab Switcher
    document.getElementById("tabEffeTuneWorkbench").addEventListener("click", () => {
      state.activeWorkbenchTab = "effetune";
      document.getElementById("effeTuneWorkbenchContainer").classList.remove("hidden");
      document.getElementById("apoWorkbenchContainer").classList.add("hidden");
      document.getElementById("tabEffeTuneWorkbench").className =
        "lg-seg-btn px-3.5 py-1.5 text-xs font-semibold text-ink";
      document.getElementById("tabApoWorkbench").className =
        "lg-seg-btn px-3.5 py-1.5 text-xs font-semibold text-ink-2 hover:text-ink";
      syncSegmentedThumb("workbenchTabSeg", document.getElementById("tabEffeTuneWorkbench"), "purple");
    });

    document.getElementById("tabApoWorkbench").addEventListener("click", () => {
      state.activeWorkbenchTab = "apo";
      document.getElementById("effeTuneWorkbenchContainer").classList.add("hidden");
      document.getElementById("apoWorkbenchContainer").classList.remove("hidden");
      document.getElementById("tabApoWorkbench").className =
        "lg-seg-btn px-3.5 py-1.5 text-xs font-semibold text-ink";
      document.getElementById("tabEffeTuneWorkbench").className =
        "lg-seg-btn px-3.5 py-1.5 text-xs font-semibold text-ink-2 hover:text-ink";
      syncSegmentedThumb("workbenchTabSeg", document.getElementById("tabApoWorkbench"), "amber");
    });

