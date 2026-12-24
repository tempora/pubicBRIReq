    /**
     * ============================================================================
     * 7. SLOT UI SYNC & NON-PEQ PIPELINE UTILITIES RENDERING
     * ============================================================================
     */
    function syncSlotCardVisuals() {
      document.getElementById("iemSlotDot").className = state.iemLoaded
        ? "w-2 h-2 bg-ink shrink-0"
        : "w-2 h-2 bg-mute shrink-0";
      document.getElementById("iemSlotLabel").textContent = state.iemLoaded
        ? state.iemLabel
        : "None loaded";
      document.getElementById("unloadIemBtn").classList.toggle("hidden", !state.iemLoaded);

      document.getElementById("presetSlotDot").className = state.preset
        ? "w-2 h-2 bg-ink shrink-0"
        : "w-2 h-2 bg-mute shrink-0";
      document.getElementById("presetSlotLabel").textContent = state.preset
        ? `${state.preset.name || state.presetFileName} (${state.preset.pipeline.length} stages)`
        : "None loaded";
      document.getElementById("unloadPresetBtn").classList.toggle("hidden", !state.preset);

      document.getElementById("brirSlotDot").className = state.brirLoaded
        ? "w-2 h-2 bg-ink shrink-0"
        : "w-2 h-2 bg-mute shrink-0";
      document.getElementById("brirSlotLabel").textContent = state.brirLoaded
        ? `${state.brirFileName} (${state.brirLengthSamples.toLocaleString()} smp @ ${state.sampleRate} Hz)`
        : "None loaded";
      document.getElementById("unloadBrirBtn").classList.toggle("hidden", !state.brirLoaded);

      const hasApo = state.apoOverlay.filters.length > 0 || Math.abs(state.apoOverlay.preampDb) > 1e-4;
      document.getElementById("apoSlotDot").className = hasApo
        ? "w-2 h-2 bg-warn shrink-0"
        : "w-2 h-2 bg-mute shrink-0";
      document.getElementById("apoSlotLabel").textContent = hasApo
        ? `${state.apoOverlay.fileName || "APO Overlay"} (${state.apoOverlay.filters.length} filters)`
        : "None loaded";
      document.getElementById("unloadApoBtn").classList.toggle("hidden", !hasApo);

      document.getElementById("sampleRateBadge").textContent = `fs = ${state.sampleRate.toLocaleString()} Hz`;
    }

    function renderUtilityPipelineList() {
      const list = document.getElementById("utilityPipelineList");
      const bypassBtn = document.getElementById("bypassAllDspBtn");
      const enableBtn = document.getElementById("enableAllDspBtn");

      if (!state.preset || !Array.isArray(state.preset.pipeline) || state.preset.pipeline.length === 0) {
        list.innerHTML = `<div class="text-xs text-mute tabular-nums py-3 text-center">No EffeTune preset loaded.</div>`;
        bypassBtn.classList.add("hidden");
        enableBtn.classList.add("hidden");
        return;
      }

      bypassBtn.classList.remove("hidden");
      enableBtn.classList.remove("hidden");

      // Group pipeline into tree sections (root stages before any Section, then each Section + its children)
      const treeGroups = [];
      let curGroup = { sectionIdx: -1, title: null, enabled: true, children: [] };
      state.preset.pipeline.forEach((stage, idx) => {
        if (stage.name === "Section") {
          if (curGroup.sectionIdx !== -1 || curGroup.children.length > 0) {
            treeGroups.push(curGroup);
          }
          curGroup = {
            sectionIdx: idx,
            title: stage.parameters?.cm || `Section ${treeGroups.length + 1}`,
            enabled: stage.enabled !== false,
            children: []
          };
        } else {
          curGroup.children.push({ stage, idx });
        }
      });
      if (curGroup.sectionIdx !== -1 || curGroup.children.length > 0) {
        treeGroups.push(curGroup);
      }

      const renderStageRow = (stage, idx) => {
        const p = stage.parameters || {};

        if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
          normalizePeqStageParameters(stage);
          const ch = stage.channel === "L" || stage.channel === "R" ? stage.channel : "BOTH";
          const chBadge = ch === "L"
            ? `<span class="px-1.5 py-0.5 rounded bg-chl/20 text-chl text-[9px] tabular-nums">L</span>`
            : ch === "R"
              ? `<span class="px-1.5 py-0.5 rounded bg-chr/20 text-chr text-[9px] tabular-nums">R</span>`
              : `<span class="px-1.5 py-0.5 rounded bg-ink/10 text-ink text-[9px] tabular-nums">L+R</span>`;

          const activeBands = [];
          for (let b = 0; b < 15; b++) {
            if (p[`e${b}`]) activeBands.push(b);
          }
          const isExpanded = state.treeExpandedPeqs.has(idx);

          const bandsTreeHtml = isExpanded
            ? `<div class="mt-1.5 ml-4 pl-2.5 border-l border-ink/40 space-y-1">
                ${
                  activeBands.length === 0
                    ? `<div class="text-[11px] tabular-nums text-mute py-1">No active bands (0/15)</div>`
                    : activeBands.map((b) => {
                        const t = (p[`t${b}`] || "pk").toLowerCase();
                        const f = Number(p[`f${b}`]) || 1000;
                        const g = Number(p[`g${b}`]) || 0;
                        const q = Number(p[`q${b}`]) || 1.0;
                        const isNoGain = NON_GAIN_FILTER_TYPES.has(t);
                        return `
                          <div class="flex flex-wrap items-center justify-between gap-1.5 px-2 py-1 bg-ink/5 border border-line text-[11px] tabular-nums">
                            <div class="flex items-center gap-1.5">
                              <input type="checkbox" checked onchange="window.updatePeqBand(${idx}, ${b}, 'e', this.checked); renderUtilityPipelineList();" class="w-3 h-3 rounded accent-accent cursor-pointer" />
                              <span class="text-mute">#${String(b + 1).padStart(2, "0")}</span>
                              <select onchange="window.updatePeqBand(${idx}, ${b}, 't', this.value)" class="lg-input px-1 py-0.5 text-[11px]">
                                <option value="pk" ${t === "pk" ? "selected" : ""}>PK</option>
                                <option value="ls" ${t === "ls" ? "selected" : ""}>LS</option>
                                <option value="hs" ${t === "hs" ? "selected" : ""}>HS</option>
                                <option value="lp" ${t === "lp" ? "selected" : ""}>LP</option>
                                <option value="hp" ${t === "hp" ? "selected" : ""}>HP</option>
                                <option value="bp" ${t === "bp" ? "selected" : ""}>BP</option>
                                <option value="no" ${t === "no" ? "selected" : ""}>NO</option>
                                <option value="ap" ${t === "ap" ? "selected" : ""}>AP</option>
                              </select>
                            </div>
                            <div class="flex items-center gap-1">
                              <input type="number" min="1" max="24000" step="1" value="${Number(f).toFixed(f % 1 === 0 ? 0 : 1)}" onchange="window.updatePeqBand(${idx}, ${b}, 'f', parseFloat(this.value))" class="lg-input w-14 px-1.5 py-0.5 text-right text-ink" title="Frequency (Hz)" />
                              <span class="text-mute">Hz</span>
                              <input type="number" min="-36" max="36" step="0.1" value="${Number(g).toFixed(1)}" ${isNoGain ? "disabled" : ""} onchange="window.updatePeqBand(${idx}, ${b}, 'g', parseFloat(this.value))" class="lg-input w-12 px-1.5 py-0.5 text-right text-ink disabled:opacity-40" title="Gain (dB)" />
                              <span class="text-mute">dB</span>
                              <span class="text-mute">Q</span>
                              <input type="number" min="0.05" max="40" step="0.05" value="${Number(q).toFixed(2)}" onchange="window.updatePeqBand(${idx}, ${b}, 'q', parseFloat(this.value))" class="lg-input w-12 px-1.5 py-0.5 text-right text-ink" title="Q Factor" />
                            </div>
                          </div>
                        `;
                      }).join("")
                }
              </div>`
            : "";

          return `
            <div class="px-2.5 py-1.5 bg-ink/[0.04] border border-line hover:border-line transition text-xs">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 min-w-0">
                  <button type="button" onclick="window.toggleTreePeq(${idx})" class="w-4 h-4 flex items-center justify-center rounded hover:bg-ink/10 text-ink-2 text-[11px]" title="Show/Hide PEQ bands">
                    ${isExpanded ? "▾" : "▸"}
                  </button>
                  <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                  <span class="font-medium text-ink truncate">15Band PEQ</span>
                  ${chBadge}
                </div>
                <button type="button" onclick="window.toggleTreePeq(${idx})" class="lg-pill px-2 py-0.5 text-[11px] tabular-nums text-ink hover:bg-ink/10 shrink-0">
                  ${activeBands.length} active
                </button>
              </div>
              ${bandsTreeHtml}
            </div>
          `;
        }

        if (stage.name === "IR Reverb") {
          const wetDb = typeof p.dw === "number" ? Math.max(-96, Math.min(12, p.dw)) : 0;
          const origDw = stage._origIrParams && typeof stage._origIrParams.dw === "number" ? stage._origIrParams.dw : 0;
          const isModified = Math.abs(wetDb - origDw) > 1e-4;
          return `
            <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-ink/[0.045] border border-line hover:border-line transition text-xs">
              <label class="flex items-center gap-2 min-w-0 cursor-pointer">
                <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                <span class="font-medium text-ink truncate">IR Reverb</span>
              </label>
              <div class="flex items-center gap-1.5 tabular-nums text-[11px] shrink-0">
                <span class="text-ink-2" title="Exported EffeTune Wet Level (-96 to +12 dB)">Wet:</span>
                <input type="number" min="-96" max="12" step="0.5" value="${wetDb.toFixed(1)}" onchange="window.updateIrReverbWetDb(${idx}, parseFloat(this.value))" class="lg-input w-16 px-2 py-0.5 text-right text-ink" />
                <span class="text-ink-2">dB</span>
                ${isModified ? `<button type="button" onclick="window.resetIrReverbWetDb(${idx})" class="lg-btn px-2 py-0.5 text-[11px] text-warn" title="Restore original imported Wet Level (${origDw.toFixed(1)} dB)">↺</button>` : ""}
              </div>
            </div>
          `;
        }

        if (stage.name === "Volume") {
          const vl = Number(p.vl) || 0;
          return `
            <div class="flex items-center justify-between gap-2 px-3 py-1.5 bg-ink/[0.045] border border-line hover:border-line transition text-xs">
              <label class="flex items-center gap-2 min-w-0 cursor-pointer">
                <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                <span class="font-medium text-ink truncate">Volume</span>
              </label>
              <div class="flex items-center gap-1 tabular-nums text-[11px] shrink-0">
                <input type="number" min="-60" max="24" step="0.1" value="${vl.toFixed(1)}" onchange="window.updateUtilityParam(${idx}, 'vl', parseFloat(this.value), -60, 24)" class="lg-input w-16 px-2 py-0.5 text-right text-ink" />
                <span class="text-ink-2">dB</span>
              </div>
            </div>
          `;
        }

        if (stage.name === "Stereo Blend") {
          const pct = Math.round((p.stereo ?? 1) * 100);
          return `
            <div class="flex items-center justify-between gap-2 px-3 py-1.5 bg-ink/[0.045] border border-line hover:border-line transition text-xs">
              <label class="flex items-center gap-2 min-w-0 cursor-pointer">
                <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                <span class="font-medium text-ink truncate">Stereo Blend</span>
              </label>
              <div class="flex items-center gap-1 tabular-nums text-[11px] shrink-0">
                <input type="number" min="0" max="200" step="1" value="${pct}" onchange="window.updateUtilityParam(${idx}, 'stereo', parseFloat(this.value) / 100, 0, 2)" class="lg-input w-16 px-2 py-0.5 text-right text-ink" />
                <span class="text-ink-2">%</span>
              </div>
            </div>
          `;
        }

        if (stage.name === "Stereo Balance") {
          const bl = Number(p.bl) || 0;
          return `
            <div class="flex items-center justify-between gap-2 px-3 py-1.5 bg-ink/[0.045] border border-line hover:border-line transition text-xs">
              <label class="flex items-center gap-2 min-w-0 cursor-pointer">
                <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                <span class="font-medium text-ink truncate">Stereo Balance</span>
              </label>
              <div class="flex items-center gap-1 tabular-nums text-[11px] shrink-0">
                <span class="text-ink-2">bl</span>
                <input type="number" min="-1" max="1" step="0.01" value="${bl.toFixed(2)}" onchange="window.updateUtilityParam(${idx}, 'bl', parseFloat(this.value), -1, 1)" class="lg-input w-16 px-2 py-0.5 text-right text-ink" />
              </div>
            </div>
          `;
        }

        if (stage.name === "Tilt EQ") {
          const f0 = Number(p.f0) || 1000;
          const sl = Number(p.sl) || 0;
          return `
            <div class="flex flex-wrap items-center justify-between gap-1.5 px-3 py-1.5 bg-ink/[0.045] border border-line hover:border-line transition text-xs">
              <label class="flex items-center gap-2 min-w-0 cursor-pointer">
                <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                <span class="font-medium text-ink truncate">Tilt EQ</span>
              </label>
              <div class="flex items-center gap-1 tabular-nums text-[11px] shrink-0">
                <input type="number" min="20" max="20000" step="10" value="${Math.round(f0)}" onchange="window.updateUtilityParam(${idx}, 'f0', parseFloat(this.value), 20, 20000)" class="lg-input w-14 px-1.5 py-0.5 text-right text-ink" title="Pivot Hz" />
                <span class="text-mute">Hz</span>
                <input type="number" min="-12" max="12" step="0.1" value="${sl.toFixed(1)}" onchange="window.updateUtilityParam(${idx}, 'sl', parseFloat(this.value), -12, 12)" class="lg-input w-14 px-1.5 py-0.5 text-right text-ink" title="Slope dB/oct" />
                <span class="text-mute">dB/o</span>
              </div>
            </div>
          `;
        }

        if (stage.name === "Crossfeed Filter") {
          const lv = p.lv ?? -7.8;
          const lf = p.lf ?? 634;
          return `
            <div class="flex flex-wrap items-center justify-between gap-1.5 px-3 py-1.5 bg-ink/[0.045] border border-line hover:border-line transition text-xs">
              <label class="flex items-center gap-2 min-w-0 cursor-pointer">
                <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                <span class="font-medium text-ink truncate">Crossfeed</span>
              </label>
              <div class="flex items-center gap-1 tabular-nums text-[11px] shrink-0">
                <input type="number" min="-24" max="0" step="0.2" value="${Number(lv).toFixed(1)}" onchange="window.updateUtilityParam(${idx}, 'lv', parseFloat(this.value), -24, 0)" class="lg-input w-14 px-1.5 py-0.5 text-right text-ink" title="Level (dB)" />
                <span class="text-mute">dB</span>
                <input type="number" min="100" max="4000" step="10" value="${Math.round(lf)}" onchange="window.updateUtilityParam(${idx}, 'lf', parseFloat(this.value), 100, 4000)" class="lg-input w-14 px-1.5 py-0.5 text-right text-ink" title="Cutoff (Hz)" />
                <span class="text-mute">Hz</span>
              </div>
            </div>
          `;
        }

        // Generic fallback for Level Meter or other custom stages
        const numKeys = Object.keys(p).filter((k) => typeof p[k] === "number");
        const genericInputs = numKeys.slice(0, 2).map((k) => `
          <span class="text-mute">${k}:</span>
          <input type="number" step="0.1" value="${p[k]}" onchange="window.updateUtilityParam(${idx}, '${k}', parseFloat(this.value))" class="lg-input w-14 px-1.5 py-0.5 text-right text-ink" />
        `).join("");

        return `
          <div class="flex items-center justify-between gap-2 px-3 py-1.5 bg-ink/[0.045] border border-line hover:border-line transition text-xs">
            <label class="flex items-center gap-2 min-w-0 cursor-pointer">
              <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
              <span class="font-medium text-ink truncate">${stage.name}</span>
            </label>
            <div class="flex items-center gap-1 tabular-nums text-[11px] shrink-0">${genericInputs}</div>
          </div>
        `;
      };

      list.innerHTML = treeGroups.map((grp) => {
        if (grp.sectionIdx < 0) {
          return `<div class="space-y-1.5">${grp.children.map(({ stage, idx }) => renderStageRow(stage, idx)).join("")}</div>`;
        }
        const isCollapsed = state.treeCollapsedSections.has(grp.sectionIdx);
        const childrenHtml = isCollapsed
          ? ""
          : `<div class="mt-1.5 ml-3 pl-2.5 border-l border-line space-y-1.5">${grp.children.map(({ stage, idx }) => renderStageRow(stage, idx)).join("")}</div>`;

        return `
          <div class=" bg-ink/[0.025] border border-line p-2">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <button type="button" onclick="window.toggleTreeSection(${grp.sectionIdx})" class="w-4 h-4 flex items-center justify-center rounded hover:bg-ink/10 text-ink-2 text-[11px]">
                  ${isCollapsed ? "▸" : "▾"}
                </button>
                <input type="checkbox" ${grp.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${grp.sectionIdx}, this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                <span class="text-xs font-semibold text-ink truncate">${grp.title}</span>
              </div>
              <span class="text-[11px] tabular-nums text-mute shrink-0">${grp.children.length} item${grp.children.length === 1 ? "" : "s"}</span>
            </div>
            ${childrenHtml}
          </div>
        `;
      }).join("");
    }

    window.toggleTreeSection = function (sectionIdx) {
      if (state.treeCollapsedSections.has(sectionIdx)) state.treeCollapsedSections.delete(sectionIdx);
      else state.treeCollapsedSections.add(sectionIdx);
      renderUtilityPipelineList();
    };

    window.toggleTreePeq = function (stageIdx) {
      if (state.treeExpandedPeqs.has(stageIdx)) state.treeExpandedPeqs.delete(stageIdx);
      else state.treeExpandedPeqs.add(stageIdx);
      renderUtilityPipelineList();
    };

    window.updateUtilityParam = function (stageIdx, key, val, minV = -Infinity, maxV = Infinity) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage || !isFinite(val)) return;
      if (!stage.parameters) stage.parameters = {};
      stage.parameters[key] = Math.max(minV, Math.min(maxV, val));
      // IR cut/decay/trim edits change the prepared BRIR spectra.
      if (stage.name === "IR Reverb" && (key === "dc" || key === "co" || key === "dt" || key === "tr") && state.brirLoaded) {
        analyzeBrirSpectraAndTelemetry();
      }
      recalculateAll();
    };

    window.togglePipelineStage = function (stageIdx, checked) {
      const st = state.preset?.pipeline?.[stageIdx];
      if (!st) return;
      st.enabled = checked;
      if (st.name === "IR Reverb" && state.brirLoaded) analyzeBrirSpectraAndTelemetry();
      renderUtilityPipelineList();
      if (st.name === "Section" || st.name === "15Band PEQ" || st.name === "PEQ") {
        preserveScrollDuringStructuralRender(() => renderPeqWorkbench());
      }
      recalculateAll();
    };

    window.updateIrReverbWetDb = function (stageIdx, dbVal) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage || stage.name !== "IR Reverb" || !isFinite(dbVal)) return;
      if (!stage.parameters) stage.parameters = {};
      stage.parameters.dw = Math.max(-96, Math.min(12, Math.round(dbVal * 10) / 10));
      renderUtilityPipelineList();
      if (typeof updateLiveBrirWetDry === "function") updateLiveBrirWetDry();
      recalculateAll();
    };

    window.resetIrReverbWetDb = function (stageIdx) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage || stage.name !== "IR Reverb") return;
      const origDw =
        stage._origIrParams && typeof stage._origIrParams.dw === "number"
          ? stage._origIrParams.dw
          : 0;
      if (!stage.parameters) stage.parameters = {};
      stage.parameters.dw = origDw;
      renderUtilityPipelineList();
      if (typeof updateLiveBrirWetDry === "function") updateLiveBrirWetDry();
      recalculateAll();
    };

    // "+ Stage" creation: non-PEQ utility stages previously could only
    // arrive via an imported preset. Defaults follow the same parameter
    // semantics the analyzer/live kernels interpret (js/calculation-engine.js, js/audio-engine.js).
    const ADD_STAGE_DEFAULTS = {
      "Volume": { vl: 0 },
      "IR Reverb": { dw: -15, de: true, dl: 0, pd: 0, dc: false, co: 0, dt: 100, tr: 100 },
      "Tilt EQ": { f0: 1000, sl: 0 },
      "Stereo Blend": { stereo: 1 },
      "Stereo Balance": { bl: 0 },
      "Crossfeed Filter": { lv: -7.8, lf: 634, dl: 0.3 }
    };

    window.addPipelineStage = function (kind) {
      const defaults = ADD_STAGE_DEFAULTS[kind];
      if (!defaults) return;
      if (!state.preset) {
        state.preset = { name: "Custom EffeTune Preset", pipeline: [] };
        state.presetFileName = "Custom EffeTune Preset";
      }
      if (!Array.isArray(state.preset.pipeline)) state.preset.pipeline = [];
      const stage = { name: kind, enabled: true, parameters: JSON.parse(JSON.stringify(defaults)) };
      if (kind === "IR Reverb") stage._origIrParams = JSON.parse(JSON.stringify(defaults));
      state.preset.pipeline.push(stage);
      syncSlotCardVisuals();
      renderUtilityPipelineList();
      renderPeqWorkbench();
      if (state.brirLoaded) analyzeBrirSpectraAndTelemetry();
      recalculateAll();
      showToast(`Added ${kind} stage (appended at the end of the pipeline).`, "success");
    };

