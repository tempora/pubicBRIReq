    async function setMushraAudition(key) {
      if (!mushraState.active) return;
      if (!audioEngine.trackLoaded) {
        showToast("Load at least one audio test track first to audition MUSHRA stimuli.", "warn");
        return;
      }
      if (key !== "REF" && mushraState.auditionKey === key) {
        key = "REF";
      }
      mushraState.auditionKey = key;
      const lufsSuffix = mushraState.lufsMatched && isFinite(mushraState.refLufs)
        ? ` · ITU-R BS.1770 (${mushraState.refLufs.toFixed(1)} LUFS)`
        : mushraState.lufsMatching
          ? " · measuring LUFS..."
          : "";
      document.getElementById("mushraStatusBadge").textContent = (key === "REF"
        ? "Blind test — REF"
        : `Blind test — ${key}`) + lufsSuffix;
      renderMushraDeck();

      const ctx = ensureAudioContextInitialized();
      if (ctx.state === "suspended") {
        try { await ctx.resume(); } catch (_) {}
      }
      if (!audioEngine.dspActive) {
        document.getElementById("audioDspToggleBtn").click();
      }
      await rebuildAudioDspChain();
      if (audioEl.paused || audioEl.ended) {
        try {
          await audioEl.play();
        } catch (err) {
          showToast(`Audio playback error: ${err.message}`, "error");
        }
      }
      syncPlayPauseIcons();
    }

    function renderMushraDeck() {
      const grid = document.getElementById("mushraDeckGrid");
      if (!grid || !mushraState.active) return;

      const refBtn = document.getElementById("mushraListenRefBtn");
      refBtn.className = mushraState.auditionKey === "REF"
        ? "lg-btn lg-btn-on px-3.5 py-2 text-xs font-semibold"
        : "lg-btn px-3.5 py-2 text-xs font-semibold text-ink";

      grid.innerHTML = mushraState.stimuli.map((s) => {
        const isPlayingThis = mushraState.auditionKey === s.key;
        const band = getMushraScoreBandLabel(s.score);
        const titleText = mushraState.revealed ? s.name : `Blind Stimulus ${s.key}`;

        return `
          <div class="lg-subcard p-3.5 space-y-2.5 transition ${isPlayingThis ? "border-ink/40" : ""}">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="lg-pill px-2.5 py-0.5 text-xs tabular-nums font-bold ${isPlayingThis ? "bg-ink/10 text-ink border-ink/40" : "bg-ink/10 text-ink border-ink/40"}">${s.key}</span>
                  <span class="text-xs font-semibold text-ink truncate">${titleText}</span>
                </div>
                ${mushraState.revealed ? `<p class="text-[10.5px] text-ink-2 mt-1 leading-snug">${s.description}</p>` : ""}
              </div>
              <button type="button" onclick="window.setMushraAudition('${s.key}')" class="lg-btn ${isPlayingThis ? "lg-btn-on" : ""} px-2.5 py-1 text-xs font-semibold shrink-0" title="${isPlayingThis ? "Playing — click again to play Reference (REF)" : `Listen to Stimulus ${s.key}`}">
                ${isPlayingThis ? "Playing" : "Listen"}
              </button>
            </div>

            <div>
              <div class="flex items-center justify-between text-[11px] mb-0.5">
                <span class="text-ink-2">Rating</span>
                <span data-mushra-score-label="${s.key}" class="text-xs tabular-nums font-semibold ${band.cls}">${s.score} / 100 (${band.label})</span>
              </div>
              <input type="range" min="0" max="100" step="1" value="${s.score}" aria-label="Rating for stimulus ${s.key}" style="--mushra-fill:${s.score}%" oninput="window.updateMushraRating('${s.key}', parseInt(this.value, 10), this)" onchange="window.commitMushraRating('${s.key}')" class="lg-range mushra-range w-full" />
              <div class="flex items-center justify-between text-[11px] leading-none text-mute -mt-1 px-0.5" aria-hidden="true"><span>0</span><span>100</span></div>
            </div>
          </div>
        `;
      }).join("");
    }

    window.setMushraAudition = setMushraAudition;

    // Live drag updates state + label in place only: re-rendering the deck here
    // would destroy the dragged <input> and kill the gesture/focus.
    window.updateMushraRating = function (key, fieldOrValue, valueOrEl, maybeEl) {
      const value = typeof fieldOrValue === "string" ? valueOrEl : fieldOrValue;
      const el = typeof fieldOrValue === "string" ? maybeEl : valueOrEl;
      const item = mushraState.stimuli.find((s) => s.key === key);
      if (!item) return;
      item.score = value;
      if (el && el.style) el.style.setProperty("--mushra-fill", `${value}%`);
      const label = document.querySelector(`[data-mushra-score-label="${key}"]`);
      if (label) {
        const band = getMushraScoreBandLabel(value);
        label.textContent = `${value} / 100 (${band.label})`;
        label.classList.remove("text-ink-2", "text-ink-2", "text-warn", "text-chr", "text-accent");
        label.classList.add(...band.cls.split(" "));
      }
    };

    // Fires when the drag/keyboard value is committed: refresh results only.
    window.commitMushraRating = function (key) {
      if (!mushraState.revealed) return;
      if (!mushraState.stimuli.some((s) => s.key === key)) return;
      renderMushraResults();
    };

    function revealAndAnalyzeMushra() {
      if (!mushraState.active) return;
      mushraState.revealed = true;
      document.getElementById("mushraStatusBadge").textContent = "Results Revealed — Ranking by Score";
      renderMushraDeck();
      renderMushraResults();
    }

    function renderMushraResults() {
      if (!mushraState.active) return;

      const ranked = [...mushraState.stimuli].sort((a, b) => b.score - a.score);
      const winner = ranked[0];
      if (!winner) return;
      const refItem = mushraState.stimuli.find((s) => s.id === "ref");
      const anchorItem = mushraState.stimuli.find((s) => s.id === "anchor");

      const sanityNotes = [];
      if (anchorItem) {
        sanityNotes.push(
          anchorItem.score <= Math.min(...mushraState.stimuli.map((s) => s.score)) + 5
            ? "Anchor check passed (Anchor rated lowest/near-lowest)."
            : `Note: Anchor (${anchorItem.key}) scored ${anchorItem.score}/100; verify volume matching or critical listening focus.`
        );
      }
      if (refItem) {
        sanityNotes.push(mushraState.mode !== "eq"
          ? `Reference combo (${refItem.key}) scored ${refItem.score}/100.`
          : `Hidden Reference (${refItem.key}) scored ${refItem.score}/100.`);
      }

      const panel = document.getElementById("mushraResultsPanel");
      panel.classList.remove("hidden");
      panel.innerHTML = `
        <div class="flex justify-end">
          <button type="button" onclick="window.exportMushraResults()" class="lg-btn px-3 py-1.5 text-xs font-semibold text-ink" title="Download mode, constants, identities, scores and LUFS as JSON">Export Results JSON</button>
        </div>
        <div class="lg-subcard p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <div class="text-[11px] tabular-nums text-ink">Highest Rated (${winner.key})</div>
            <div class="text-sm sm:text-base font-semibold text-ink mt-0.5">${winner.name} — ${winner.score} / 100</div>
          </div>
          <button type="button" onclick="window.applyMushraWinner('${winner.key}')" class="lg-btn lg-btn-on px-3.5 py-2 text-xs font-semibold shrink-0">
            ${mushraState.mode === "factorial" ? "Load Highest Rated (Preset + BRIR)" : mushraState.mode === "brir" ? "Load Highest Rated BRIR" : "Apply Highest Rated"}
          </button>
        </div>

        <div class="lg-subcard p-3.5 space-y-1.5">
          <div class="font-semibold text-ink">MUSHRA Calibration &amp; Anchor Check</div>
          <ul class="list-disc pl-4 space-y-1 text-ink">
            ${sanityNotes.map((line) => `<li>${line}</li>`).join("")}
          </ul>
        </div>

        <div class="lg-subcard overflow-x-auto">
          <table class="w-full text-left border-collapse text-xs tabular-nums">
            <thead>
              <tr class="bg-ink/[0.04] text-ink border-b border-line">
                <th class="py-2.5 px-3">Rank</th>
                <th class="py-2.5 px-3">Slot</th>
                <th class="py-2.5 px-3">${mushraState.mode === "factorial" ? "Preset × Room × Listener" : mushraState.mode === "brir" ? "Room × Listener" : "Configuration"}</th>
                <th class="py-2.5 px-3">Score</th>
                <th class="py-2.5 px-3">LUFS Match (BS.1770)</th>
                <th class="py-2.5 px-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line">
              ${ranked.map((s, idx) => `
                <tr class="hover:bg-ink/[0.05]">
                  <td class="py-2 px-3 font-bold text-ink">#${idx + 1}</td>
                  <td class="py-2 px-3"><span class="lg-pill px-2 py-0.5 bg-ink/10 text-ink">${s.key}</span></td>
                  <td class="py-2 px-3 font-medium text-ink">${s.name}${mushraState.mode !== "eq" ? `<div class="text-[11px] font-normal text-mute">${s.description || ""}</div>` : ""}</td>
                  <td class="py-2 px-3 font-bold ${getMushraScoreBandLabel(s.score).cls}">${s.score}</td>
                  <td class="py-2 px-3 text-ink">${isFinite(s.lufsBeforeMatch) && s.lufsBeforeMatch !== null ? `${s.lufsBeforeMatch.toFixed(1)} → ${(s.lufsAfterMatch ?? s.lufsBeforeMatch).toFixed(1)} (${s.lufsMatchGainDb >= 0 ? "+" : ""}${s.lufsMatchGainDb.toFixed(2)} dB)` : "Pending"}</td>
                  <td class="py-2 px-3 text-right">
                    <button type="button" onclick="window.applyMushraWinner('${s.key}')" class="lg-btn px-2.5 py-1 text-[11px] font-semibold text-ink">${mushraState.mode === "factorial" ? "Load Both" : mushraState.mode === "brir" ? "Load BRIR" : "Load"}</button>
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      `;
    }

    // Install a stimulus BRIR as the main-analyzer BRIR (state, ASH selects, spectra).
    function applyMushraBrirWinner(item) {
      state.sampleRate = item.brirRef.fs || state.sampleRate;
      state.brirNumChannels = 4;
      state.brirLengthSamples = item.brirRef.channels[0].length;
      state.brirRawChannels = item.brirRef.channels;
      state.brirLoaded = true;
      state.brirFileName = item.brirRef.fileName || `${item.name.replace(/[^a-z0-9]+/gi, "_")}.wav`;
      audioEngine.brirBufferCacheKey = "";
      audioEngine.brirBufferCache = null;
      if (item.brirRef.spaceId) {
        const catSel = document.getElementById("ashSpaceCategorySelect");
        if (catSel) catSel.value = "all";
        populateAshSpaceSelect();
        const spaceSel = document.getElementById("ashSpaceSelect");
        if (spaceSel) spaceSel.value = item.brirRef.spaceId;
      }
      if (item.brirRef.listenerType === "user_sofa") {
        const ltSel = document.getElementById("ashListenerTypeSelect");
        if (ltSel) ltSel.value = "user_sofa";
        populateAshDatasetSelect();
        if (item.brirRef.sofaData) {
          ashState.loadedListenerSofa = item.brirRef.sofaData;
          const pill = document.getElementById("ashListenerStatusPill");
          if (pill) pill.textContent = `User SOFA (${item.brirRef.sofaData.irLen} smp)`;
          const metaBox = document.getElementById("ashSofaMetaBox");
          if (metaBox) metaBox.textContent = `User SOFA: ${item.brirRef.sofaData.name} | ${item.brirRef.sofaData.nMeasurements} dirs × ${item.brirRef.sofaData.nReceivers} ears × ${item.brirRef.sofaData.irLen} smp @ ${item.brirRef.sofaData.fs} Hz`;
        }
      } else if (item.brirRef.listenerId && item.brirRef.listenerType) {
        const ltSel = document.getElementById("ashListenerTypeSelect");
        if (ltSel) ltSel.value = item.brirRef.listenerType;
        populateAshDatasetSelect();
        const dsSel = document.getElementById("ashDatasetSelect");
        if (dsSel) dsSel.value = item.brirRef.datasetId;
        populateAshListenerSelect();
        const list = item.brirRef.listenerType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
        const ds = (list || []).find((d) => d.id === item.brirRef.datasetId);
        const idx = ds?.listeners?.findIndex((l) => l.id === item.brirRef.listenerId) ?? -1;
        if (idx >= 0) document.getElementById("ashListenerSelect").value = String(idx);
      }
      if (typeof persistGeneratedBrir === "function") persistGeneratedBrir();
      analyzeBrirSpectraAndTelemetry();
      syncSlotCardVisuals();
      recalculateAll();
    }

    window.applyMushraWinner = function (key) {
      const item = mushraState.stimuli.find((s) => s.key === key);
      if (!item) return;
      if ((mushraState.mode === "brir" || mushraState.mode === "factorial") && item.brirRef?.channels) {
        if (mushraState.mode === "factorial") loadEffeTunePresetObject(item.preset, `${item.name}.effetune_preset`);
        applyMushraBrirWinner(item);
        mushraState.auditionKey = null;
        const appliedWhat = mushraState.mode === "factorial" ? "preset + BRIR" : "BRIR";
        document.getElementById("mushraStatusBadge").textContent = `Applied winning ${appliedWhat} "${item.name}" to Main Analyzer`;
        scheduleAudioDspUpdate();
        showToast(`Applied winning ${appliedWhat} "${item.name}" to Main Analyzer!`, "success");
        return;
      }
      loadEffeTunePresetObject(item.preset, `${item.name}.effetune_preset`);
      mushraState.auditionKey = null;
      document.getElementById("mushraStatusBadge").textContent = `Applied "${item.name}" to Main Analyzer`;
      scheduleAudioDspUpdate();
      showToast(`Applied MUSHRA winner "${item.name}" to Main Analyzer!`, "success");
    };

    window.exportMushraResults = function () {
      if (!mushraState.stimuli?.length) { showToast("No MUSHRA results to export yet.", "warn"); return; }
      const ranked = [...mushraState.stimuli].sort((a, b) => b.score - a.score);
      const data = {
        exportedAt: new Date().toISOString(),
        mode: mushraState.mode,
        stimulusSetId: mushraState.stimulusSetId,
        seed: mushraState.mode === "eq" ? null : (mushraState.brirSeedUsed ?? null),
        referenceLufs: mushraState.refLufs,
        referencePreset: mushraState.referencePreset?.name || null,
        referenceBrir: mushraState.referenceBrir
          ? { id: mushraState.referenceBrir.id, label: mushraState.referenceBrir.label, spaceId: mushraState.referenceBrir.spaceId, listenerId: mushraState.referenceBrir.listenerId }
          : null,
        track: mushraState.lufsTrackName || null,
        stimuli: mushraState.stimuli.map((s) => ({
          key: s.key,
          rank: ranked.findIndex((r) => r.key === s.key) + 1,
          id: s.id,
          name: s.name,
          description: s.description || null,
          score: s.score,
          band: getMushraScoreBandLabel(s.score).label,
          presetName: s.preset?.name || null,
          room: s.brirRef?.spaceName || s.roomName || null,
          roomId: s.brirRef?.spaceId || null,
          listener: s.brirRef?.listenerName || s.listenerName || null,
          listenerId: s.brirRef?.listenerId || null,
          rt60: s.brirRef?.rt60 ?? s.rt60 ?? null,
          lufsBeforeMatch: s.lufsBeforeMatch,
          lufsAfterMatch: s.lufsAfterMatch,
          lufsMatchGainDb: s.lufsMatchGainDb
        })),
        winnerKey: ranked[0]?.key || null
      };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `mushra-${mushraState.mode}-results.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      showToast("Exported MUSHRA results JSON.", "success");
    };

    function exitMushraAudition() {
      mushraState.auditionKey = null;
      document.getElementById("mushraStatusBadge").textContent = "Audition Exited — Main Analyzer Preset Active";
      renderMushraDeck();
      scheduleAudioDspUpdate();
      showToast("Returned live audio to your Main Analyzer preset.", "info");
    }

    function updateMushraConstantsChips() {
      const presetEl = document.getElementById("mushraConstPreset");
      const fixedEl = document.getElementById("mushraConstFixed");
      const spkEl = document.getElementById("mushraConstSpeakers");
      if (presetEl) presetEl.textContent = `Preset: ${state.presetFileName || state.preset?.name || "None loaded"}`;
      if (fixedEl) {
        const space = mushraCurrentAshSpace();
        const listener = mushraFixedListenerRef();
        fixedEl.textContent = `Fixed combo: ${space?.id || "—"} × ${listener?.listenerName || listener?.listenerId || "—"}`;
      }
      if (spkEl) {
        const fl = document.getElementById("ashFlAzimSelect")?.value ?? "—";
        const fr = document.getElementById("ashFrAzimSelect")?.value ?? "—";
        const dg = document.getElementById("ashDirectGainSlider")?.value ?? "—";
        spkEl.textContent = `Speakers: FL ${fl}° / FR ${fr}° · Direct ${dg} dB`;
      }
    }

    function syncMushraBrirSourcePanels() {
      const source = document.getElementById("mushraBrirSource")?.value || "ash";
      const dimension = document.getElementById("mushraBrirDimension")?.value || "rooms";
      document.getElementById("mushraAshPoolFilters")?.classList.toggle("hidden", source !== "ash");
      document.getElementById("mushraFilesPool")?.classList.toggle("hidden", source !== "files");
      const incWrap = document.getElementById("mushraIncludeSofaWrap");
      incWrap?.classList.toggle("hidden", source !== "ash" || dimension === "rooms");
      incWrap?.classList.toggle("flex", source === "ash" && dimension !== "rooms");
    }

    function setMushraMode(mode) {
      const next = mode === "brir" || mode === "factorial" ? mode : "eq";
      if (mushraState.active && mushraState.mode !== next) {
        mushraState.active = false;
        mushraState.auditionKey = null;
        mushraState.revealed = false;
        mushraState.stimuli = [];
        document.getElementById("mushraDeckGrid")?.classList.add("hidden");
        document.getElementById("mushraResultsPanel")?.classList.add("hidden");
        document.getElementById("mushraListenRefBtn")?.classList.add("hidden");
        document.getElementById("mushraRevealBtn")?.classList.add("hidden");
        document.getElementById("mushraExitAuditionBtn")?.classList.add("hidden");
        document.getElementById("mushraEmptyState")?.classList.remove("hidden");
        document.getElementById("mushraStatusBadge").textContent = "Standby — Generate to Begin";
        scheduleAudioDspUpdate();
      }
      mushraState.mode = next;
      const eqBtn = document.getElementById("mushraModeEqBtn");
      const brirBtn = document.getElementById("mushraModeBrirBtn");
      const factBtn = document.getElementById("mushraModeFactBtn");
      eqBtn?.classList.toggle("lg-btn-on", next === "eq");
      eqBtn?.classList.toggle("text-ink", next !== "eq");
      brirBtn?.classList.toggle("lg-btn-on", next === "brir");
      brirBtn?.classList.toggle("text-ink", next !== "brir");
      factBtn?.classList.toggle("lg-btn-on", next === "factorial");
      factBtn?.classList.toggle("text-ink", next !== "factorial");
      document.getElementById("mushraBrirConfig")?.classList.toggle("hidden", next === "eq");
      document.getElementById("mushraFactConfig")?.classList.toggle("hidden", next !== "factorial");
      document.getElementById("mushraGenerateBtn")?.classList.toggle("hidden", next !== "eq");
      const hint = document.getElementById("mushraModeHint");
      if (hint) hint.textContent = next === "factorial"
        ? "Varies EQ × room/listener · reference fixed."
        : next === "brir"
          ? "Varies room/listener · preset fixed."
          : "Varies preset · BRIR fixed.";
      populateMushraBrirFilterOptions();
      syncMushraBrirSourcePanels();
      updateMushraConstantsChips();
      if (next !== "eq") drawMushraBrirPoolDraft();
    }

    document.getElementById("speakerTargetSelect").addEventListener("change", (e) => {
      state.speakerTargetId = e.target.value;
      const lbl = getActiveSpeakerTargetLabel();
      const hdrLbl = document.getElementById("headerTargetBadge");
      if (hdrLbl) hdrLbl.textContent = lbl;
      const legLbl = document.getElementById("speakerTargetLegendLabel");
      if (legLbl) legLbl.textContent = lbl.replace(/\s*\(\d+\)$/, ""); // legend omits the count shown in the select
      recalculateAll();
      showToast(`Switched target curve to: ${lbl}`, "info");
    });

    const targetBoundsBtn = document.getElementById("targetBoundsBtn");
    if (targetBoundsBtn) {
      if (state.visibleCurves.targetBounds === undefined) state.visibleCurves.targetBounds = true;
      targetBoundsBtn.setAttribute("aria-pressed", state.visibleCurves.targetBounds ? "true" : "false");
      targetBoundsBtn.addEventListener("click", () => {
        state.visibleCurves.targetBounds = state.visibleCurves.targetBounds === false;
        targetBoundsBtn.setAttribute("aria-pressed", state.visibleCurves.targetBounds ? "true" : "false");
        renderCanvas();
      });
    }

    document.getElementById("mushraPlayPauseBtn").addEventListener("click", toggleAudioPlayPause);
    document.getElementById("mushraGenerateBtn").addEventListener("click", generateMushraVariations);
    document.getElementById("mushraModeEqBtn")?.addEventListener("click", () => setMushraMode("eq"));
    document.getElementById("mushraModeBrirBtn")?.addEventListener("click", () => setMushraMode("brir"));
    document.getElementById("mushraModeFactBtn")?.addEventListener("click", () => setMushraMode("factorial"));
    document.getElementById("mushraGenerateBrirBtn")?.addEventListener("click", () =>
      generateMushraBrirVariations(mushraState.mode === "factorial" ? "factorial" : "brir"));
    document.getElementById("mushraBrirDrawBtn")?.addEventListener("click", () => drawMushraBrirPoolDraft());
    document.getElementById("mushraBrirCancelBtn")?.addEventListener("click", () => {
      mushraState.brirGenerateCancel = true;
      mushraState.lufsMatchSeq++;
      showToast("Cancelling after the current step…", "warn");
    });
    document.getElementById("mushraFixedListenerSource")?.addEventListener("change", () => {
      const isFile = document.getElementById("mushraFixedListenerSource")?.value === "file";
      document.getElementById("mushraFixedSofaWrap")?.classList.toggle("hidden", !isFile);
      document.getElementById("mushraFixedSofaStatus")?.classList.toggle("hidden", !isFile);
      updateMushraConstantsChips();
      drawMushraBrirPoolDraft();
    });
    document.getElementById("mushraFixedSofaInput")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      const status = document.getElementById("mushraFixedSofaStatus");
      const lbl = document.getElementById("mushraFixedSofaLabel");
      try {
        const sofa = await parseSofaArrayBuffer(await file.arrayBuffer(), file.name);
        sofa.loadedListenerKey = `user|${file.name}`;
        sofa.loadedKind = "sofa";
        mushraState.fixedUserSofa = { fileName: file.name, sofa };
        if (typeof persistUploadedBlob === "function") persistUploadedBlob("userSofa", file);
        if (lbl) lbl.textContent = `SOFA: ${file.name} — click to change`;
        if (status) status.textContent = `${sofa.nMeasurements} dirs × ${sofa.nReceivers} ears × ${sofa.irLen} smp @ ${sofa.fs} Hz`;
        showToast(`Fixed listener SOFA loaded: ${file.name}`, "success");
      } catch (err) {
        if (status) status.textContent = "";
        showToast(`Fixed listener SOFA error: ${err.message}`, "error");
      }
      updateMushraConstantsChips();
      drawMushraBrirPoolDraft();
    });
    document.getElementById("mushraBrirFilesInput")?.addEventListener("change", (e) => {
      mushraState.brirPoolFiles = Array.from(e.target.files || []);
      const lbl = document.getElementById("mushraBrirFilesLabel");
      if (lbl) lbl.textContent = mushraState.brirPoolFiles.length
        ? `BRIR files: ${mushraState.brirPoolFiles.length} selected — click to change`
        : "+ Add BRIR WAV files…";
      drawMushraBrirPoolDraft();
    });
    ["mushraBrirDimension", "mushraBrirSource", "mushraBrirCount", "mushraRoomCategory",
      "mushraRoomRt60Min", "mushraRoomRt60Max", "mushraListenerType", "mushraListenerDataset",
      "mushraBrirSeed", "mushraIncludeUserSofa", "mushraFactSampling"].forEach((id) => {
      document.getElementById(id)?.addEventListener("change", () => {
        if (id === "mushraListenerType") populateMushraBrirFilterOptions();
        if (id === "mushraBrirSource" || id === "mushraBrirDimension") syncMushraBrirSourcePanels();
        updateMushraConstantsChips();
        drawMushraBrirPoolDraft();
      });
    });
    // Note: no initial setMushraMode() here — script 15 loads before the ASH
    // state (16/17) it reads; the HTML defaults already encode EQ mode, and
    // the first mode-button click performs the full sync.
    document.getElementById("mushraListenRefBtn").addEventListener("click", () => setMushraAudition("REF"));
    document.getElementById("mushraRevealBtn").addEventListener("click", revealAndAnalyzeMushra);
    document.getElementById("mushraExitAuditionBtn").addEventListener("click", exitMushraAudition);


