    /**
     * ============================================================================
     * 8. SCROLL-PRESERVING SECTION-GROUPED 15-BAND PEQ & APO WORKBENCH
     * ============================================================================
     */
    function preserveScrollDuringStructuralRender(renderFn) {
      const container = document.getElementById("effeTuneWorkbenchContainer");
      const scroller = container && container.closest(".drawer-body");
      const prevTop = scroller ? scroller.scrollTop : 0;
      const prevMinHeight = container ? container.style.minHeight : "";
      if (container) {
        container.style.minHeight = `${container.offsetHeight}px`;
      }
      renderFn();
      if (scroller) scroller.scrollTop = prevTop;
      if (container) {
        requestAnimationFrame(() => {
          container.style.minHeight = prevMinHeight;
          if (scroller) scroller.scrollTop = prevTop;
        });
      }
    }

    function getChannelBadgeHtml(ch) {
      const c = ch === "L" || ch === "R" ? ch : "BOTH";
      if (c === "L") {
        return `<span class="lg-pill px-2.5 py-0.5 text-[11px] tabular-nums font-bold bg-chl/20 text-chl border-chl/40">LEFT ONLY (L)</span>`;
      }
      if (c === "R") {
        return `<span class="lg-pill px-2.5 py-0.5 text-[11px] tabular-nums font-bold bg-chr/20 text-chr border-chr/40">RIGHT ONLY (R)</span>`;
      }
      return `<span class="lg-pill px-2.5 py-0.5 text-[11px] tabular-nums font-bold bg-ink/10 text-ink border-ink/40">STEREO (L+R)</span>`;
    }

    function renderPeqWorkbench() {
      const effeContainer = document.getElementById("effeTuneWorkbenchContainer");
      const apoContainer = document.getElementById("apoWorkbenchContainer");

      if (!state.preset || !Array.isArray(state.preset.pipeline)) {
        effeContainer.innerHTML = `
          <div class="lg-subcard p-8 text-center space-y-2 border-dashed border-line">
            <p class="text-sm font-semibold text-ink">No preset loaded</p>
            <p class="text-xs text-ink-2">Upload a <code class="text-ink">.effetune_preset</code> above, or add a 15-band PEQ to start.</p>
          </div>
        `;
      } else {
        const groups = [];
        let currentGroup = { sectionIdx: -1, title: "Default Pipeline Section", enabled: true, peqBlocks: [] };

        state.preset.pipeline.forEach((stage, idx) => {
          if (stage.name === "Section") {
            if (currentGroup.sectionIdx !== -1 || currentGroup.peqBlocks.length > 0) {
              groups.push(currentGroup);
            }
            currentGroup = {
              sectionIdx: idx,
              title: stage.parameters?.cm || "Untitled Section",
              enabled: stage.enabled !== false,
              peqBlocks: []
            };
          } else if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
            normalizePeqStageParameters(stage);
            currentGroup.peqBlocks.push({ stage, idx });
          }
        });
        if (currentGroup.sectionIdx !== -1 || currentGroup.peqBlocks.length > 0) {
          groups.push(currentGroup);
        }

        if (groups.length === 0) {
          effeContainer.innerHTML = `
            <div class="lg-subcard p-6 text-center text-xs text-ink-2 border-dashed border-line">
              Loaded preset has no <code class="text-ink">15Band PEQ</code> blocks. Click <strong class="text-ink">+ Add 15-Band PEQ</strong> to insert one.
            </div>
          `;
        } else {
          effeContainer.innerHTML = groups
            .map((grp) => {
              const secHeaderHtml =
                grp.sectionIdx >= 0
                  ? `
                <div class="lg-trough flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                  <div class="flex items-center gap-2.5">
                    <input type="checkbox" ${grp.enabled ? "checked" : ""} onchange="window.toggleSectionEnabled(${grp.sectionIdx}, this.checked)" class="w-4 h-4 rounded accent-accent cursor-pointer" title="Enable/Bypass entire Section" />
                    <span class="lg-pill text-[11px] tabular-nums px-2.5 py-0.5 bg-ink/10 text-ink border-ink/40">Section</span>
                    <input type="text" value="${String(grp.title).replace(/"/g, "&quot;")}" onchange="window.renameSection(${grp.sectionIdx}, this.value)" class="lg-input px-3 py-1 text-xs font-semibold text-ink" />
                  </div>
                  <div class="flex items-center gap-2.5 text-xs">
                    <span class="tabular-nums text-[11px] text-ink-2">${grp.peqBlocks.length} PEQ Effect${grp.peqBlocks.length === 1 ? "" : "s"}</span>
                    <button type="button" onclick="window.removePipelineStage(${grp.sectionIdx})" class="lg-btn px-3 py-1 text-[11px]">Delete Section</button>
                  </div>
                </div>
              `
                  : "";

              const blocksHtml = grp.peqBlocks
                .map(({ stage, idx }) => {
                  const p = stage.parameters;
                  const ch = stage.channel === "L" || stage.channel === "R" ? stage.channel : "BOTH";
                  let activeCount = 0;
                  for (let b = 0; b < 15; b++) if (p[`e${b}`]) activeCount++;

                  const rowsHtml = Array.from({ length: 15 }, (_, b) => {
                    const enabled = !!p[`e${b}`];
                    const type = (p[`t${b}`] || "pk").toLowerCase();
                    const f = p[`f${b}`];
                    const g = p[`g${b}`];
                    const q = p[`q${b}`];
                    const isNoGain = NON_GAIN_FILTER_TYPES.has(type);

                    return `
                      <tr id="peq-row-${idx}-${b}" class="${enabled ? "bg-ink/[0.03]" : "bg-transparent opacity-50"} hover:bg-ink/[0.07] transition">
                        <td class="py-1.5 px-3 tabular-nums text-[11px] text-ink-2">#${String(b + 1).padStart(2, "0")}</td>
                        <td class="py-1.5 px-2">
                          <input id="peq-en-${idx}-${b}" type="checkbox" ${enabled ? "checked" : ""} onchange="window.updatePeqBand(${idx}, ${b}, 'e', this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" />
                        </td>
                        <td class="py-1.5 px-2">
                          <select id="peq-type-${idx}-${b}" onchange="window.updatePeqBand(${idx}, ${b}, 't', this.value)" class="lg-input px-2 py-1 text-[11px] tabular-nums">
                            <option value="pk" ${type === "pk" ? "selected" : ""}>PK (Bell)</option>
                            <option value="ls" ${type === "ls" ? "selected" : ""}>LS (LowShelf)</option>
                            <option value="hs" ${type === "hs" ? "selected" : ""}>HS (HighShelf)</option>
                            <option value="lp" ${type === "lp" ? "selected" : ""}>LP (LowPass)</option>
                            <option value="hp" ${type === "hp" ? "selected" : ""}>HP (HighPass)</option>
                            <option value="bp" ${type === "bp" ? "selected" : ""}>BP (BandPass)</option>
                            <option value="no" ${type === "no" ? "selected" : ""}>NO (Notch)</option>
                            <option value="ap" ${type === "ap" ? "selected" : ""}>AP (AllPass)</option>
                          </select>
                        </td>
                        <td class="py-1.5 px-2">
                          <div class="flex items-center gap-1.5">
                            <input id="peq-freq-${idx}-${b}" type="number" min="1" max="24000" step="1" value="${Number(f).toFixed(f % 1 === 0 ? 0 : 1)}" onchange="window.updatePeqBand(${idx}, ${b}, 'f', parseFloat(this.value))" class="lg-input w-20 px-2 py-1 text-xs tabular-nums" />
                            <span class="text-[11px] text-mute">Hz</span>
                          </div>
                        </td>
                        <td class="py-1.5 px-2">
                          <div class="flex items-center gap-1.5">
                            <button type="button" onclick="window.stepPeqGain(${idx}, ${b}, -0.5)" ${isNoGain ? "disabled" : ""} class="lg-btn px-2 py-0.5 disabled:opacity-30 text-ink tabular-nums text-xs">−</button>
                            <input id="peq-gain-${idx}-${b}" type="number" min="-36" max="36" step="0.1" value="${Number(g).toFixed(2)}" ${isNoGain ? "disabled" : ""} onchange="window.updatePeqBand(${idx}, ${b}, 'g', parseFloat(this.value))" class="lg-input w-18 disabled:opacity-40 px-2 py-1 text-xs tabular-nums" />
                            <button type="button" onclick="window.stepPeqGain(${idx}, ${b}, 0.5)" ${isNoGain ? "disabled" : ""} class="lg-btn px-2 py-0.5 disabled:opacity-30 text-ink tabular-nums text-xs">+</button>
                          </div>
                        </td>
                        <td class="py-1.5 px-2">
                          <input id="peq-q-${idx}-${b}" type="number" min="0.05" max="40" step="0.05" value="${Number(q).toFixed(3)}" onchange="window.updatePeqBand(${idx}, ${b}, 'q', parseFloat(this.value))" class="lg-input w-18 px-2 py-1 text-xs tabular-nums" />
                        </td>
                        <td class="py-1.5 px-3 text-right">
                          <button type="button" onclick="window.resetPeqBand(${idx}, ${b})" class="lg-btn px-2.5 py-0.5 text-[11px] tabular-nums text-ink" title="Reset band to original/0 dB">Reset</button>
                        </td>
                      </tr>
                    `;
                  }).join("");

                  return `
                    <div class="lg-subcard overflow-hidden">
                      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-ink/[0.04] border-b border-line">
                        <div class="flex flex-wrap items-center gap-2.5">
                          <input type="checkbox" ${stage.enabled ? "checked" : ""} onchange="window.togglePipelineStage(${idx}, this.checked)" class="w-4 h-4 rounded accent-accent cursor-pointer" />
                          <span class="text-xs font-semibold text-ink">15Band PEQ #${idx + 1}</span>
                          ${getChannelBadgeHtml(ch)}
                          <span id="peq-active-count-${idx}" class="lg-pill px-2.5 py-0.5 text-[11px] tabular-nums text-ink">
                            ${activeCount} / 15 Filters Active
                          </span>
                        </div>
                        <div class="flex items-center gap-2 text-xs">
                          <label class="text-[11px] text-ink-2">Channel:</label>
                          <select onchange="window.changePeqChannel(${idx}, this.value)" class="lg-input px-2.5 py-1 text-xs tabular-nums">
                            <option value="BOTH" ${ch === "BOTH" ? "selected" : ""}>Stereo (L+R)</option>
                            <option value="L" ${ch === "L" ? "selected" : ""}>Left Only (L)</option>
                            <option value="R" ${ch === "R" ? "selected" : ""}>Right Only (R)</option>
                          </select>
                          <button type="button" onclick="window.removePipelineStage(${idx})" class="lg-btn px-3 py-1 text-[11px]">Remove</button>
                        </div>
                      </div>
                      <div class="overflow-x-auto">
                        <table class="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr class="bg-ink/5 text-ink-2 border-b border-line text-[11px] tabular-nums">
                              <th class="py-2.5 px-3">Band</th>
                              <th class="py-2.5 px-2">On</th>
                              <th class="py-2.5 px-2">Filter Type</th>
                              <th class="py-2.5 px-2">Frequency</th>
                              <th class="py-2.5 px-2">Gain (dB)</th>
                              <th class="py-2.5 px-2">Q Factor</th>
                              <th class="py-2.5 px-3 text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody class="divide-y divide-line">${rowsHtml}</tbody>
                        </table>
                      </div>
                    </div>
                  `;
                })
                .join("");

              return `<div class="space-y-3">${secHeaderHtml}${blocksHtml}</div>`;
            })
            .join("");
        }
      }

      const apo = state.apoOverlay;
      apoContainer.innerHTML = `
        <div class="lg-trough flex flex-wrap items-center justify-between gap-3 p-3.5">
          <div class="flex flex-wrap items-center gap-3.5">
            <label class="inline-flex items-center gap-2 text-xs font-semibold text-ink cursor-pointer">
              <input type="checkbox" ${apo.enabled ? "checked" : ""} onchange="window.toggleApoEnabled(this.checked)" class="w-4 h-4 rounded accent-accent cursor-pointer" />
              <span>Enable Equalizer APO Overlay</span>
            </label>
            <div class="flex items-center gap-1.5 text-xs tabular-nums">
              <span class="text-ink-2">Preamp:</span>
              <input type="number" step="0.1" min="-36" max="24" value="${apo.preampDb.toFixed(1)}" onchange="window.updateApoPreamp(parseFloat(this.value))" class="lg-input w-20 px-2.5 py-1 text-warn tabular-nums" />
              <span class="text-ink-2">dB</span>
            </div>
          </div>
          <button type="button" onclick="window.addApoFilterRow()" class="lg-btn px-3.5 py-1.5 text-xs font-semibold">
            + Add APO Filter
          </button>
        </div>
        ${
          apo.filters.length === 0
            ? `<div class="lg-subcard p-6 text-center text-xs text-ink-2 border-dashed border-line">No APO filters. Upload a <code class="text-warn">.txt</code> above or click <strong class="text-warn">+ Add APO Filter</strong>.</div>`
            : `<div class="lg-subcard overflow-x-auto">
                <table class="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr class="bg-ink/[0.04] text-ink-2 border-b border-line tabular-nums text-[11px]">
                      <th class="py-2.5 px-3">#</th>
                      <th class="py-2.5 px-2">On</th>
                      <th class="py-2.5 px-2">Channel</th>
                      <th class="py-2.5 px-2">Type</th>
                      <th class="py-2.5 px-2">Freq (Hz)</th>
                      <th class="py-2.5 px-2">Gain (dB)</th>
                      <th class="py-2.5 px-2">Q</th>
                      <th class="py-2.5 px-3 text-right">Remove</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-line">
                    ${apo.filters
                      .map(
                        (f, i) => `
                      <tr id="apo-row-${i}" class="${f.enabled ? "bg-ink/[0.02]" : "opacity-50"} hover:bg-ink/[0.06] transition">
                        <td class="py-1.5 px-3 tabular-nums text-ink-2">${i + 1}</td>
                        <td class="py-1.5 px-2"><input type="checkbox" ${f.enabled ? "checked" : ""} onchange="window.updateApoFilter(${i}, 'enabled', this.checked)" class="w-3.5 h-3.5 rounded accent-accent cursor-pointer" /></td>
                        <td class="py-1.5 px-2">
                          <select onchange="window.updateApoFilter(${i}, 'channel', this.value)" class="lg-input px-2 py-1 tabular-nums text-[11px]">
                            <option value="BOTH" ${f.channel === "BOTH" ? "selected" : ""}>L+R</option>
                            <option value="L" ${f.channel === "L" ? "selected" : ""}>L</option>
                            <option value="R" ${f.channel === "R" ? "selected" : ""}>R</option>
                          </select>
                        </td>
                        <td class="py-1.5 px-2">
                          <select onchange="window.updateApoFilter(${i}, 'type', this.value)" class="lg-input px-2 py-1 tabular-nums text-[11px]">
                            <option value="pk" ${f.type === "pk" ? "selected" : ""}>PK</option>
                            <option value="ls" ${f.type === "ls" ? "selected" : ""}>LS</option>
                            <option value="hs" ${f.type === "hs" ? "selected" : ""}>HS</option>
                            <option value="lp" ${f.type === "lp" ? "selected" : ""}>LP</option>
                            <option value="hp" ${f.type === "hp" ? "selected" : ""}>HP</option>
                            <option value="no" ${f.type === "no" ? "selected" : ""}>NO</option>
                          </select>
                        </td>
                        <td class="py-1.5 px-2"><input type="number" min="1" max="24000" step="1" value="${f.f0}" onchange="window.updateApoFilter(${i}, 'f0', parseFloat(this.value))" class="lg-input w-20 px-2 py-1 tabular-nums" /></td>
                        <td class="py-1.5 px-2"><input type="number" min="-36" max="36" step="0.1" value="${f.gainDb}" onchange="window.updateApoFilter(${i}, 'gainDb', parseFloat(this.value))" class="lg-input w-18 px-2 py-1 tabular-nums" /></td>
                        <td class="py-1.5 px-2"><input type="number" min="0.05" max="40" step="0.05" value="${f.q}" onchange="window.updateApoFilter(${i}, 'q', parseFloat(this.value))" class="lg-input w-18 px-2 py-1 tabular-nums" /></td>
                        <td class="py-1.5 px-3 text-right"><button type="button" onclick="window.removeApoFilter(${i})" class="lg-btn px-2.5 py-0.5">×</button></td>
                      </tr>
                    `
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>`
        }
      `;
    }

    /**
     * In-place DOM sync for single-band PEQ edits — prevents any scroll jump or focus loss.
     */
    function syncPeqBandRowDomInPlace(stageIdx, bandIdx) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage) return;
      const p = stage.parameters;
      const enabled = !!p[`e${bandIdx}`];
      const type = (p[`t${bandIdx}`] || "pk").toLowerCase();
      const isNoGain = NON_GAIN_FILTER_TYPES.has(type);

      const row = document.getElementById(`peq-row-${stageIdx}-${bandIdx}`);
      if (row) {
        row.className = `${enabled ? "bg-ink/[0.03]" : "bg-transparent opacity-50"} hover:bg-ink/[0.07] transition`;
      }
      const enEl = document.getElementById(`peq-en-${stageIdx}-${bandIdx}`);
      if (enEl && enEl.checked !== enabled) enEl.checked = enabled;

      const typeEl = document.getElementById(`peq-type-${stageIdx}-${bandIdx}`);
      if (typeEl && typeEl.value !== type) typeEl.value = type;

      const freqEl = document.getElementById(`peq-freq-${stageIdx}-${bandIdx}`);
      if (freqEl && document.activeElement !== freqEl) {
        freqEl.value = Number(p[`f${bandIdx}`]).toFixed(p[`f${bandIdx}`] % 1 === 0 ? 0 : 1);
      }

      const gainEl = document.getElementById(`peq-gain-${stageIdx}-${bandIdx}`);
      if (gainEl) {
        gainEl.disabled = isNoGain;
        if (document.activeElement !== gainEl) {
          gainEl.value = Number(p[`g${bandIdx}`]).toFixed(2);
        }
      }

      const qEl = document.getElementById(`peq-q-${stageIdx}-${bandIdx}`);
      if (qEl && document.activeElement !== qEl) {
        qEl.value = Number(p[`q${bandIdx}`]).toFixed(3);
      }

      let activeCount = 0;
      for (let b = 0; b < 15; b++) if (p[`e${b}`]) activeCount++;
      const countBadge = document.getElementById(`peq-active-count-${stageIdx}`);
      if (countBadge) {
        countBadge.textContent = `${activeCount} / 15 Filters Active`;
      }
    }

    window.updatePeqBand = function (stageIdx, bandIdx, field, val) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage) return;
      const p = stage.parameters;
      if (field === "e") p[`e${bandIdx}`] = !!val;
      else if (field === "t") p[`t${bandIdx}`] = String(val || "pk").toLowerCase();
      else if (field === "f" && isFinite(val) && val > 0) p[`f${bandIdx}`] = Math.max(1, Math.min(24000, val));
      else if (field === "g" && isFinite(val)) p[`g${bandIdx}`] = Math.max(-48, Math.min(48, val));
      else if (field === "q" && isFinite(val) && val > 0) p[`q${bandIdx}`] = Math.max(0.05, Math.min(50, val));

      syncPeqBandRowDomInPlace(stageIdx, bandIdx);
      recalculateAll();
    };

    window.stepPeqGain = function (stageIdx, bandIdx, delta) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage) return;
      const p = stage.parameters;
      p[`g${bandIdx}`] = Math.round(((Number(p[`g${bandIdx}`]) || 0) + delta) * 100) / 100;
      p[`e${bandIdx}`] = true;
      syncPeqBandRowDomInPlace(stageIdx, bandIdx);
      recalculateAll();
    };

    window.resetPeqBand = function (stageIdx, bandIdx) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage) return;
      const p = stage.parameters;
      const orig = stage._origParams;
      if (orig) {
        p[`f${bandIdx}`] = orig[`f${bandIdx}`];
        p[`g${bandIdx}`] = orig[`g${bandIdx}`];
        p[`q${bandIdx}`] = orig[`q${bandIdx}`];
        p[`t${bandIdx}`] = orig[`t${bandIdx}`];
        p[`e${bandIdx}`] = orig[`e${bandIdx}`];
      } else {
        p[`f${bandIdx}`] = DEFAULT_15_BAND_FREQS[bandIdx];
        p[`g${bandIdx}`] = 0;
        p[`q${bandIdx}`] = 1.0;
        p[`t${bandIdx}`] = "pk";
        p[`e${bandIdx}`] = false;
      }
      syncPeqBandRowDomInPlace(stageIdx, bandIdx);
      recalculateAll();
    };

    window.changePeqChannel = function (stageIdx, newCh) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage) return;
      if (newCh === "L" || newCh === "R") stage.channel = newCh;
      else delete stage.channel;
      preserveScrollDuringStructuralRender(() => renderPeqWorkbench());
      recalculateAll();
    };

    window.toggleSectionEnabled = function (sectionIdx, checked) {
      const stage = state.preset?.pipeline?.[sectionIdx];
      if (!stage) return;
      stage.enabled = checked;
      recalculateAll();
    };

    window.renameSection = function (sectionIdx, newName) {
      const stage = state.preset?.pipeline?.[sectionIdx];
      if (!stage) return;
      if (!stage.parameters) stage.parameters = {};
      stage.parameters.cm = newName.trim() || "Section";
    };

    window.removePipelineStage = function (stageIdx) {
      if (!state.preset?.pipeline) return;
      state.preset.pipeline.splice(stageIdx, 1);
      syncSlotCardVisuals();
      preserveScrollDuringStructuralRender(() => {
        renderUtilityPipelineList();
        renderPeqWorkbench();
      });
      recalculateAll();
    };

    window.toggleApoEnabled = function (checked) {
      state.apoOverlay.enabled = checked;
      recalculateAll();
    };

    window.updateApoPreamp = function (val) {
      if (isFinite(val)) {
        state.apoOverlay.preampDb = val;
        syncSlotCardVisuals();
        recalculateAll();
      }
    };

    window.addApoFilterRow = function () {
      state.apoOverlay.filters.push({
        id: `apo_${Date.now()}`,
        enabled: true,
        type: "pk",
        f0: 1000,
        gainDb: 0.0,
        q: 1.41,
        channel: "BOTH"
      });
      syncSlotCardVisuals();
      preserveScrollDuringStructuralRender(() => renderPeqWorkbench());
      recalculateAll();
    };

    window.updateApoFilter = function (idx, field, val) {
      const f = state.apoOverlay.filters[idx];
      if (!f) return;
      if (field === "enabled") f.enabled = !!val;
      else if (field === "channel") f.channel = val;
      else if (field === "type") f.type = val;
      else if (field === "f0" && isFinite(val) && val > 0) f.f0 = val;
      else if (field === "gainDb" && isFinite(val)) f.gainDb = val;
      else if (field === "q" && isFinite(val) && val > 0) f.q = val;

      const row = document.getElementById(`apo-row-${idx}`);
      if (row) row.className = f.enabled ? "" : "opacity-55";
      recalculateAll();
    };

    window.removeApoFilter = function (idx) {
      state.apoOverlay.filters.splice(idx, 1);
      syncSlotCardVisuals();
      preserveScrollDuringStructuralRender(() => renderPeqWorkbench());
      recalculateAll();
    };

    /**
     * ============================================================================
     * 8B. GRAPH CLICK-DRAG EQ ALLOCATION (MAIN CORRECTIONS SECTION)
     * ============================================================================
     */
    function isMainCorrectionsSectionStage(stage) {
      if (!stage || stage.name !== "Section") return false;
      const title = String(stage.parameters?.cm || "").trim().toLowerCase();
      return title === "main corrections" || title === "main correction";
    }

    function findMainCorrectionsRange() {
      if (!state.preset || !Array.isArray(state.preset.pipeline)) return null;
      const pipe = state.preset.pipeline;
      const sectionIdx = pipe.findIndex(isMainCorrectionsSectionStage);
      if (sectionIdx < 0) return null;
      let endIdx = pipe.length;
      for (let i = sectionIdx + 1; i < pipe.length; i++) {
        if (pipe[i].name === "Section") {
          endIdx = i;
          break;
        }
      }
      return { sectionIdx, startIdx: sectionIdx + 1, endIdx };
    }

    /**
     * Allocates a stereo PK band inside the "Main Corrections" section.
     * Creates the "Main Corrections" section and/or a new 15Band PEQ block if needed.
     */
    function allocateMainCorrectionsBand(initialFreq) {
      const createdPreset = !state.preset;
      if (!state.preset) {
        state.preset = { name: "Custom EffeTune Preset", pipeline: [] };
        state.presetFileName = "Custom EffeTune Preset";
      }
      if (!Array.isArray(state.preset.pipeline)) {
        state.preset.pipeline = [];
      }

      const pipe = state.preset.pipeline;
      let range = findMainCorrectionsRange();
      let createdSectionIdx = -1;
      let createdPeqIdx = -1;

      if (!range) {
        createdSectionIdx = pipe.length;
        pipe.push({
          name: "Section",
          enabled: true,
          parameters: { cm: "Main Corrections" }
        });
        range = { sectionIdx: createdSectionIdx, startIdx: createdSectionIdx + 1, endIdx: pipe.length };
      } else {
        pipe[range.sectionIdx].enabled = true;
      }

      // Collect all stereo (L+R) 15Band PEQ blocks inside Main Corrections
      const stereoPeqIndices = [];
      for (let i = range.startIdx; i < range.endIdx; i++) {
        const st = pipe[i];
        if ((st.name === "15Band PEQ" || st.name === "PEQ") && st.channel !== "L" && st.channel !== "R") {
          normalizePeqStageParameters(st);
          stereoPeqIndices.push(i);
        }
      }

      let chosenStageIdx = -1;
      let chosenBandIdx = -1;

      // Priority 1: First disabled band slot (e{b} === false) in existing Main Corrections PEQ
      for (const sIdx of stereoPeqIndices) {
        const p = pipe[sIdx].parameters;
        for (let b = 0; b < 15; b++) {
          if (!p[`e${b}`]) {
            chosenStageIdx = sIdx;
            chosenBandIdx = b;
            break;
          }
        }
        if (chosenStageIdx >= 0) break;
      }

      // Priority 2: Flat 0.0 dB PK band if all 15 slots are enabled
      if (chosenStageIdx < 0) {
        for (const sIdx of stereoPeqIndices) {
          const p = pipe[sIdx].parameters;
          for (let b = 0; b < 15; b++) {
            const t = (p[`t${b}`] || "pk").toLowerCase();
            if (t === "pk" && Math.abs(Number(p[`g${b}`]) || 0) < 1e-4) {
              chosenStageIdx = sIdx;
              chosenBandIdx = b;
              break;
            }
          }
          if (chosenStageIdx >= 0) break;
        }
      }

      // Priority 3: Insert a brand-new 15Band PEQ block at the end of Main Corrections
      if (chosenStageIdx < 0) {
        const newPeq = { name: "15Band PEQ", enabled: true, parameters: { mg: 0 } };
        normalizePeqStageParameters(newPeq);
        const insertAt = range.endIdx;
        pipe.splice(insertAt, 0, newPeq);
        createdPeqIdx = insertAt;
        chosenStageIdx = insertAt;
        chosenBandIdx = 0;
      }

      const stage = pipe[chosenStageIdx];
      const prevStageEnabled = stage.enabled;
      stage.enabled = true;
      const p = stage.parameters;
      const prevBand = {
        e: p[`e${chosenBandIdx}`],
        t: p[`t${chosenBandIdx}`],
        f: p[`f${chosenBandIdx}`],
        g: p[`g${chosenBandIdx}`],
        q: p[`q${chosenBandIdx}`]
      };

      const clampedFreq = Math.max(20, Math.min(20000, initialFreq));
      const cleanFreq = clampedFreq < 100 ? Math.round(clampedFreq * 2) / 2 : Math.round(clampedFreq);
      p[`e${chosenBandIdx}`] = true;
      p[`t${chosenBandIdx}`] = "pk";
      p[`f${chosenBandIdx}`] = cleanFreq;
      p[`g${chosenBandIdx}`] = 0.0;
      p[`q${chosenBandIdx}`] = 1.41;

      const structuralChange = createdPreset || createdSectionIdx >= 0 || createdPeqIdx >= 0;
      if (structuralChange) {
        syncSlotCardVisuals();
        preserveScrollDuringStructuralRender(() => {
          renderUtilityPipelineList();
          renderPeqWorkbench();
        });
      } else {
        syncPeqBandRowDomInPlace(chosenStageIdx, chosenBandIdx);
      }

      return {
        stageIdx: chosenStageIdx,
        bandIdx: chosenBandIdx,
        snapshot: {
          createdPreset,
          createdSectionIdx,
          createdPeqIdx,
          prevStageEnabled,
          prevBand
        }
      };
    }

    function rollbackMainCorrectionsAllocation(stageIdx, bandIdx, snapshot) {
      if (!snapshot || !state.preset) return;
      if (snapshot.createdPreset) {
        state.preset = null;
        state.presetFileName = "";
        syncSlotCardVisuals();
        preserveScrollDuringStructuralRender(() => {
          renderUtilityPipelineList();
          renderPeqWorkbench();
        });
        recalculateAll();
        return;
      }

      const pipe = state.preset.pipeline;
      if (snapshot.createdPeqIdx >= 0 && pipe[snapshot.createdPeqIdx]) {
        pipe.splice(snapshot.createdPeqIdx, 1);
      } else if (pipe[stageIdx]) {
        const st = pipe[stageIdx];
        st.enabled = snapshot.prevStageEnabled;
        const p = st.parameters;
        p[`e${bandIdx}`] = snapshot.prevBand.e;
        p[`t${bandIdx}`] = snapshot.prevBand.t;
        p[`f${bandIdx}`] = snapshot.prevBand.f;
        p[`g${bandIdx}`] = snapshot.prevBand.g;
        p[`q${bandIdx}`] = snapshot.prevBand.q;
      }
      if (snapshot.createdSectionIdx >= 0 && pipe[snapshot.createdSectionIdx]) {
        pipe.splice(snapshot.createdSectionIdx, 1);
      }

      syncSlotCardVisuals();
      preserveScrollDuringStructuralRender(() => {
        renderUtilityPipelineList();
        renderPeqWorkbench();
      });
      recalculateAll();
    }

    function getMainCorrectionsActiveHandles(pad, plotW, plotH) {
      const handles = [];
      const range = findMainCorrectionsRange();
      if (!range || !state.computed) return handles;
      const pipe = state.preset.pipeline;
      if (pipe[range.sectionIdx].enabled === false) return handles;

      const logMin = Math.log10(state.fMin);
      const logMax = Math.log10(state.fMax);
      const xOfF = (f) => pad.left + ((Math.log10(f) - logMin) / (logMax - logMin)) * plotW;
      const yOfDb = (db) => pad.top + ((state.yMax - db) / (state.yMax - state.yMin)) * plotH;
      const comp = state.computed;

      for (let i = range.startIdx; i < range.endIdx; i++) {
        const st = pipe[i];
        if (!st.enabled || (st.name !== "15Band PEQ" && st.name !== "PEQ") || st.channel === "L" || st.channel === "R") {
          continue;
        }
        const p = st.parameters || {};
        for (let b = 0; b < 15; b++) {
          if (!p[`e${b}`]) continue;
          const f0 = Number(p[`f${b}`]) || 1000;
          if (f0 < state.fMin || f0 > state.fMax) continue;
          const g0 = Number(p[`g${b}`]) || 0;
          const q0 = Number(p[`q${b}`]) || 1.0;
          const t0 = (p[`t${b}`] || "pk").toLowerCase();

          // Locate nearest grid index to anchor the handle onto the live average FR curve
          let idx = Math.round((Math.log(f0 / 20.0) / Math.log(1000.0)) * (GRID_SIZE - 1));
          idx = Math.max(0, Math.min(GRID_SIZE - 1, idx));
          const curveDb = 0.5 * (comp.finalL[idx] + comp.finalR[idx]);

          handles.push({
            stageIdx: i,
            bandIdx: b,
            f0,
            g0,
            q0,
            t0,
            x: xOfF(f0),
            y: yOfDb(curveDb),
            curveDb
          });
        }
      }
      return handles;
    }

    function evalSingleBandResponseGrid(stageIdx, bandIdx) {
      const stage = state.preset?.pipeline?.[stageIdx];
      if (!stage || !stage.parameters) return null;
      const p = stage.parameters;
      const fs = state.sampleRate || 48000;
      const rawType = (p[`t${bandIdx}`] || "pk").toLowerCase();
      const gainVal = NON_GAIN_FILTER_TYPES.has(rawType) ? 0.0 : (Number(p[`g${bandIdx}`]) || 0);
      const c = computeBiquadCoeffs(rawType, p[`f${bandIdx}`] || 1000, gainVal, p[`q${bandIdx}`] || 1.0, fs);
      const out = new Float64Array(GRID_SIZE);
      if (typeof evalBiquadGridDbFreqsWasm === "function" && evalBiquadGridDbFreqsWasm(c, freqGrid, fs, out, false)) return out;
      throw new Error("ash-core unavailable (band response grid)");
    }

