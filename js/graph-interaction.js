    // Smoothing, Calibration, BRIR & Utility Controls
    document.querySelectorAll(".smooth-pill").forEach((btn) => {
      btn.addEventListener("click", () => setSmoothingOctaves(parseFloat(btn.dataset.oct)));
    });
    document.getElementById("smoothSlider").addEventListener("input", (e) => {
      setSmoothingOctaves(parseFloat(e.target.value));
    });

    function setAnchorMode(mode) {
      state.anchorMode = mode;
      const activeCls = "lg-seg-btn px-2 py-1.5 text-[11px] font-semibold text-ink";
      const idleCls = "lg-seg-btn px-2 py-1.5 text-[11px] font-semibold text-ink-2 hover:text-ink";
      const btnLinked = document.getElementById("btnNormLinked");
      const btnIndep = document.getElementById("btnNormIndep");
      const btnRaw = document.getElementById("btnRawSpl");
      btnLinked.className = mode === "linked" ? activeCls : idleCls;
      btnIndep.className = mode === "independent" ? activeCls : idleCls;
      btnRaw.className = mode === "raw" ? activeCls : idleCls;
      const activeBtn = mode === "linked" ? btnLinked : mode === "independent" ? btnIndep : btnRaw;
      syncSegmentedThumb("anchorModeSeg", activeBtn, "emerald");
      recalculateAll();
    }

    document.getElementById("btnNormLinked").addEventListener("click", () => setAnchorMode("linked"));
    document.getElementById("btnNormIndep").addEventListener("click", () => setAnchorMode("independent"));
    document.getElementById("btnRawSpl").addEventListener("click", () => setAnchorMode("raw"));

    document.getElementById("offsetTrimSlider").addEventListener("input", (e) => {
      state.offsetTrimDb = parseFloat(e.target.value);
      document.getElementById("offsetTrimVal").textContent = `${state.offsetTrimDb >= 0 ? "+" : ""}${state.offsetTrimDb.toFixed(1)} dB`;
      recalculateAll();
    });
    document.getElementById("resetTrimBtn").addEventListener("click", () => {
      state.offsetTrimDb = 0.0;
      document.getElementById("offsetTrimSlider").value = "0";
      document.getElementById("offsetTrimVal").textContent = "0.0 dB";
      recalculateAll();
    });

    document.getElementById("brirSumMode").addEventListener("change", (e) => {
      state.brirSumMode = e.target.value;
      recalculateAll();
    });
    document.getElementById("channelMapSelect").addEventListener("change", (e) => {
      state.channelOrder = e.target.value;
      audioEngine.brirBufferCacheKey = "";
      analyzeBrirSpectraAndTelemetry();
      recalculateAll();
    });
    document.getElementById("brirTimeWindow").addEventListener("change", (e) => {
      state.brirTimeWindow = e.target.value;
      audioEngine.brirBufferCacheKey = "";
      analyzeBrirSpectraAndTelemetry();
      recalculateAll();
    });
    document.getElementById("smoothDomainMode").addEventListener("change", (e) => {
      state.smoothDomain = e.target.value;
      recalculateAll();
    });
    document.getElementById("brirNorm1kToggle").addEventListener("change", (e) => {
      state.brirNorm1k = e.target.checked;
      audioEngine.brirBufferCacheKey = "";
      recalculateAll();
    });

    document.getElementById("bypassAllDspBtn").addEventListener("click", () => {
      if (!state.preset?.pipeline) return;
      state.preset.pipeline.forEach((s) => { if (s.name !== "Section") s.enabled = false; });
      renderUtilityPipelineList();
      renderPeqWorkbench();
      recalculateAll();
    });
    document.getElementById("enableAllDspBtn").addEventListener("click", () => {
      if (!state.preset?.pipeline) return;
      state.preset.pipeline.forEach((s) => { s.enabled = true; });
      renderUtilityPipelineList();
      renderPeqWorkbench();
      recalculateAll();
    });

    // Graph Y-Scale, Zoom, Pan & Legend Toggles
    document.querySelectorAll(".yscale-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const [ymin, ymax] = btn.dataset.yscale.split(",").map(Number);
        state.yMin = ymin;
        state.yMax = ymax;
        document.querySelectorAll(".yscale-btn").forEach((b) => {
          b.className = b === btn
            ? "yscale-btn lg-btn lg-btn-on px-2.5 py-1 text-xs tabular-nums"
            : "yscale-btn lg-btn px-2.5 py-1 text-xs tabular-nums text-ink";
        });
        renderCanvas();
      });
    });

    document.getElementById("zoomInBtn").addEventListener("click", () => {
      const yMid = 0.5 * (state.yMin + state.yMax);
      const yHalf = Math.max(2, (state.yMax - state.yMin) * 0.38);
      state.yMin = yMid - yHalf;
      state.yMax = yMid + yHalf;
      renderCanvas();
    });
    document.getElementById("zoomOutBtn").addEventListener("click", () => {
      const yMid = 0.5 * (state.yMin + state.yMax);
      const yHalf = Math.min(60, (state.yMax - state.yMin) * 0.65);
      state.yMin = yMid - yHalf;
      state.yMax = yMid + yHalf;
      renderCanvas();
    });
    function resetGraphView() {
      state.yMin = -30;
      state.yMax = 30;
      state.fMin = 20;
      state.fMax = 20000;
      document.querySelectorAll(".yscale-btn").forEach((b) => {
        b.className = b.dataset.yscale === "-30,30"
          ? "yscale-btn lg-btn lg-btn-on px-2.5 py-1 text-xs tabular-nums"
          : "yscale-btn lg-btn px-2.5 py-1 text-xs tabular-nums text-ink";
      });
      renderCanvas();
    }
    document.getElementById("resetViewBtn").addEventListener("click", resetGraphView);

    document.querySelectorAll(".legend-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.curve;
        state.visibleCurves[key] = !state.visibleCurves[key];
        btn.classList.toggle("opacity-45", !state.visibleCurves[key]);
        if (key === "preEqChain" || key === "brirPaths") {
          recalculateAll();
        } else {
          renderCanvas();
        }
      });
    });

    // Direct Canvas Wheel Zooming, Click-Drag EQ Drawing (Scroll: Q), Panning & Hover HUD
    const frCanvas = document.getElementById("frCanvas");
    let isDraggingCanvas = false;
    let suppressNextContextMenu = false;
    let dragStartX = 0, dragStartY = 0;
    let dragStartLogMin = 0, dragStartLogMax = 0;
    let dragStartYMin = 0, dragStartYMax = 0;
    let canvasMoveRafPending = false;
    let latestCanvasPointerEvent = null;

    function getPlotGeometry(rect) {
      const pad = { top: 12, right: 20, bottom: 36, left: 54 };
      return {
        pad,
        plotW: Math.max(50, rect.width - pad.left - pad.right),
        plotH: Math.max(50, rect.height - pad.top - pad.bottom)
      };
    }

    function hitTestMainCorrectionsHandle(mx, my, rect) {
      const { pad, plotW, plotH } = getPlotGeometry(rect);
      const handles = getMainCorrectionsActiveHandles(pad, plotW, plotH);
      let best = null;
      let bestDist = 13.0;
      for (const h of handles) {
        const d = Math.hypot(mx - h.x, my - h.y);
        if (d < bestDist) {
          bestDist = d;
          best = h;
        }
      }
      return best;
    }

    frCanvas.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      suppressNextContextMenu = false;
    });

    frCanvas.addEventListener("wheel", (e) => {
      // Adjust Q factor only when dragging an EQ band or hovering a Main Corrections dot;
      // never zoom or alter graph scale on scroll.
      const qTarget = eqDragState.active
        ? { stageIdx: eqDragState.stageIdx, bandIdx: eqDragState.bandIdx }
        : hoveredEqHandle
          ? { stageIdx: hoveredEqHandle.stageIdx, bandIdx: hoveredEqHandle.bandIdx }
          : null;

      if (!qTarget) return;
      e.preventDefault();
      const stage = state.preset?.pipeline?.[qTarget.stageIdx];
      if (stage && stage.parameters) {
        const p = stage.parameters;
        const curQ = Number(p[`q${qTarget.bandIdx}`]) || 1.41;
        const mult = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        const nextQ = Math.max(0.1, Math.min(25.0, Math.round(curQ * mult * 1000) / 1000));
        p[`q${qTarget.bandIdx}`] = nextQ;
        if (eqDragState.active) eqDragState.qChanged = true;
        syncPeqBandRowDomInPlace(qTarget.stageIdx, qTarget.bandIdx);
        recalculateAll();
      }
    }, { passive: false });

    const EQ_FILTER_NAMES = {
      pk: "Peak", ls: "Low shelf", hs: "High shelf", lp: "Low pass",
      hp: "High pass", bp: "Band pass", no: "Notch", ap: "All pass"
    };
    // Response shapes centred on 0,0 in a 20 x 14 box, drawn as a boost.
    const EQ_FILTER_SHAPES = {
      pk: "M-10 5C-4 5-4-6 0-6C4-6 4 5 10 5",
      ls: "M-10-5H-5C1-5-1 5 5 5H10",
      hs: "M-10 5H-5C1 5-1-5 5-5H10",
      lp: "M-10-4H1C5-4 7 0 8 6",
      hp: "M10-4H-1C-5-4-7 0-8 6",
      bp: "M-8 6C-7-2-4-5 0-5C4-5 7-2 8 6",
      no: "M-10-5H-5C-1-5-1 6 0 6C1 6 1-5 5-5H10",
      ap: "M-10 0C-7-8-4-8 0 0C4 8 7 8 10 0"
    };

    function deleteEqHandle(hit) {
      const p = state.preset?.pipeline?.[hit.stageIdx]?.parameters;
      if (!p) return;
      p[`e${hit.bandIdx}`] = false;
      p[`g${hit.bandIdx}`] = 0;
      hoveredEqHandle = null;
      closeEqDotTypeMenu();
      syncPeqBandRowDomInPlace(hit.stageIdx, hit.bandIdx);
      recalculateAll();
    }

    // Shelf with a neutral slope; the corner stays where the node is.
    function setEqBandShelf(p, bandIdx, shelfType) {
      if (p[`t${bandIdx}`] === shelfType) return;
      p[`t${bandIdx}`] = shelfType;
      p[`q${bandIdx}`] = 0.71;
    }

    function closeEqDotTypeMenu() {
      const menu = document.getElementById("eqDotTypeMenu");
      if (menu) menu.classList.add("hidden");
    }

    function openEqDotTypeMenu(hit, mx, my, rect) {
      const menu = document.getElementById("eqDotTypeMenu");
      const header = document.getElementById("eqDotTypeMenuHeader");
      const list = document.getElementById("eqDotTypeMenuList");
      const stage = state.preset?.pipeline?.[hit.stageIdx];
      if (!menu || !header || !list || !stage || !stage.parameters) return;

      const p = stage.parameters;
      const curType = (p[`t${hit.bandIdx}`] || "pk").toLowerCase();
      header.textContent = hit.f0 >= 1000 ? `${(hit.f0 / 1000).toFixed(2)} kHz` : `${hit.f0} Hz`;

      list.innerHTML = Object.entries(EQ_FILTER_NAMES).map(([id, label]) => {
        const active = id === curType;
        return `
          <button type="button" data-filter-type="${id}" class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left transition ${active ? "bg-ink/10 text-ink border border-ink/40" : "text-ink hover:bg-ink/10 border border-transparent"}">
            <span class="flex items-center gap-3"><svg width="20" height="14" viewBox="-11 -8 22 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="${EQ_FILTER_SHAPES[id]}"/></svg>${label}</span>
            ${active ? '<span class="text-ink text-[11px]">✓</span>' : ""}
          </button>
        `;
      }).join("") + `
          <button type="button" data-filter-delete class="w-full px-2.5 py-1.5 text-left text-accent hover:bg-ink/10 border-t border-line">Delete</button>
        `;
      list.querySelector("[data-filter-delete]").addEventListener("click", (ev) => {
        ev.stopPropagation();
        deleteEqHandle(hit);
      });

      list.querySelectorAll("button[data-filter-type]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const nextType = btn.dataset.filterType;
          p[`t${hit.bandIdx}`] = nextType;
          if (hoveredEqHandle && hoveredEqHandle.stageIdx === hit.stageIdx && hoveredEqHandle.bandIdx === hit.bandIdx) {
            hoveredEqHandle.t0 = nextType;
          }
          syncPeqBandRowDomInPlace(hit.stageIdx, hit.bandIdx);
          recalculateAll();
          closeEqDotTypeMenu();
        });
      });

      menu.classList.remove("hidden");
      const menuW = menu.offsetWidth || 180;
      const menuH = menu.offsetHeight || 260;
      const left = Math.max(8, Math.min(rect.width - menuW - 8, mx + 8));
      const top = Math.max(8, Math.min(rect.height - menuH - 8, my + 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
    }

    document.addEventListener("pointerdown", (e) => {
      const menu = document.getElementById("eqDotTypeMenu");
      if (menu && !menu.classList.contains("hidden") && !menu.contains(e.target) && e.target !== frCanvas) {
        closeEqDotTypeMenu();
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeEqDotTypeMenu();
      if ((e.key === "Delete" || e.key === "Backspace") && hoveredEqHandle && !eqDragState.active) {
        if (e.target.closest("input, select, textarea")) return;
        e.preventDefault();
        deleteEqHandle(hoveredEqHandle);
      }
    });

    frCanvas.addEventListener("pointerdown", (e) => {
      const rect = frCanvas.getBoundingClientRect();
      const { pad, plotW, plotH } = getPlotGeometry(rect);
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const inPlot = mx >= pad.left && mx <= pad.left + plotW && my >= pad.top && my <= pad.top + plotH;

      closeEqDotTypeMenu();

      if (e.button === 2 && inPlot) {
        const hit = hitTestMainCorrectionsHandle(mx, my, rect);
        if (hit) {
          suppressNextContextMenu = true;
          openEqDotTypeMenu(hit, mx, my, rect);
          return;
        }
      }

      const wantsPan =
        e.button === 1 ||
        e.button === 2 ||
        e.altKey ||
        !inPlot;

      if (!wantsPan && e.button === 0 && inPlot) {
        const logMin = Math.log10(state.fMin);
        const logMax = Math.log10(state.fMax);
        const fracX = Math.max(0, Math.min(1, (mx - pad.left) / plotW));
        const fracY = Math.max(0, Math.min(1, (my - pad.top) / plotH));
        const cursorFreq = Math.pow(10, logMin + fracX * (logMax - logMin));
        const cursorDb = state.yMax - fracY * (state.yMax - state.yMin);

        const hit = hitTestMainCorrectionsHandle(mx, my, rect);
        eqDragState.shelfType = (hit ? hit.f0 : cursorFreq) < 632 ? "ls" : "hs";
        if (hit) {
          eqDragState.active = true;
          eqDragState.isNew = false;
          eqDragState.stageIdx = hit.stageIdx;
          eqDragState.bandIdx = hit.bandIdx;
          eqDragState.startX = mx;
          eqDragState.startY = my;
          eqDragState.startDb = cursorDb;
          eqDragState.startGain = hit.g0;
          eqDragState.moved = false;
          eqDragState.qChanged = false;
          eqDragState.snapshot = null;
        } else {
          const alloc = allocateMainCorrectionsBand(cursorFreq);
          eqDragState.active = true;
          eqDragState.isNew = true;
          eqDragState.stageIdx = alloc.stageIdx;
          eqDragState.bandIdx = alloc.bandIdx;
          eqDragState.startX = mx;
          eqDragState.startY = my;
          // A new node takes the gain under the cursor.
          eqDragState.startDb = 0.0;
          eqDragState.startGain = 0.0;
          eqDragState.moved = false;
          eqDragState.qChanged = false;
          eqDragState.snapshot = alloc.snapshot;
        }
        if (e.shiftKey) {
          setEqBandShelf(state.preset.pipeline[eqDragState.stageIdx].parameters, eqDragState.bandIdx, eqDragState.shelfType);
          syncPeqBandRowDomInPlace(eqDragState.stageIdx, eqDragState.bandIdx);
        }

        frCanvas.setPointerCapture(e.pointerId);
        recalculateAll();
        return;
      }

      if (e.button === 2) suppressNextContextMenu = true;
      isDraggingCanvas = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      dragStartLogMin = Math.log10(state.fMin);
      dragStartLogMax = Math.log10(state.fMax);
      dragStartYMin = state.yMin;
      dragStartYMax = state.yMax;
      frCanvas.setPointerCapture(e.pointerId);
    });

    function processCanvasPointerMove(e) {
      canvasMoveRafPending = false;
      if (!e) return;
      const rect = frCanvas.getBoundingClientRect();
      const { pad, plotW, plotH } = getPlotGeometry(rect);
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;

      if (eqDragState.active) {
        if (Math.hypot(mx - eqDragState.startX, my - eqDragState.startY) > 3) eqDragState.moved = true;
        // A click or double-click must not nudge the node.
        if (!eqDragState.moved) return;
        const stage = state.preset?.pipeline?.[eqDragState.stageIdx];
        if (stage && stage.parameters) {
          const p = stage.parameters;
          const b = eqDragState.bandIdx;
          const logMin = Math.log10(state.fMin);
          const logMax = Math.log10(state.fMax);
          const fracX = Math.max(0, Math.min(1, (mx - pad.left) / plotW));
          const fracY = Math.max(-0.25, Math.min(1.25, (my - pad.top) / plotH));

          const rawFreq = Math.pow(10, logMin + fracX * (logMax - logMin));
          const clampedFreq = Math.max(20, Math.min(20000, rawFreq));
          const cleanFreq = clampedFreq < 100 ? Math.round(clampedFreq * 2) / 2 : Math.round(clampedFreq);

          const cursorDb = state.yMax - fracY * (state.yMax - state.yMin);
          const deltaDb = cursorDb - eqDragState.startDb;
          const newGain = Math.max(-30, Math.min(30, Math.round((eqDragState.startGain + deltaDb) * 10) / 10));

          p[`f${b}`] = cleanFreq;
          p[`g${b}`] = newGain;
          p[`e${b}`] = true;
          if (e.shiftKey) setEqBandShelf(p, b, eqDragState.shelfType);

          syncPeqBandRowDomInPlace(eqDragState.stageIdx, b);
          recalculateAll();
        }
        return;
      }

      if (isDraggingCanvas) {
        const dx = e.clientX - dragStartX;
        const dy = e.clientY - dragStartY;
        const logSpan = dragStartLogMax - dragStartLogMin;
        const dLog = -(dx / plotW) * logSpan;
        let nLogMin = dragStartLogMin + dLog;
        let nLogMax = dragStartLogMax + dLog;
        if (nLogMin < Math.log10(20)) { nLogMin = Math.log10(20); nLogMax = nLogMin + logSpan; }
        if (nLogMax > Math.log10(20000)) { nLogMax = Math.log10(20000); nLogMin = nLogMax - logSpan; }
        state.fMin = Math.pow(10, nLogMin);
        state.fMax = Math.pow(10, nLogMax);

        const ySpan = dragStartYMax - dragStartYMin;
        const dDb = (dy / plotH) * ySpan;
        state.yMin = dragStartYMin + dDb;
        state.yMax = dragStartYMax + dDb;
        renderCanvas();
        return;
      }

      const tooltip = document.getElementById("hoverTooltip");
      if (mx < pad.left || mx > pad.left + plotW || my < pad.top || my > pad.top + plotH || !state.computed) {
        state.hoverIdx = -1;
        hoveredEqHandle = null;
        tooltip.classList.add("hidden");
        renderCanvas();
        return;
      }

      hoveredEqHandle = hitTestMainCorrectionsHandle(mx, my, rect);
      frCanvas.style.cursor = hoveredEqHandle ? "move" : "crosshair";

      const frac = (mx - pad.left) / plotW;
      const hoverF = Math.pow(10, Math.log10(state.fMin) + frac * (Math.log10(state.fMax) - Math.log10(state.fMin)));
      let bestIdx = Math.round((Math.log(hoverF / 20.0) / Math.log(1000.0)) * (GRID_SIZE - 1));
      bestIdx = Math.max(0, Math.min(GRID_SIZE - 1, bestIdx));
      state.hoverIdx = bestIdx;
      const comp = state.computed;
      const f = freqGrid[bestIdx];
      document.getElementById("ttFreq").textContent = f >= 1000 ? `${(f / 1000).toFixed(2)} kHz` : `${f.toFixed(1)} Hz`;

      const fmt = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`;
      document.getElementById("ttLeft").textContent = `L ${fmt(comp.finalL[bestIdx])}`;
      document.getElementById("ttRight").textContent = `R ${fmt(comp.finalR[bestIdx])}`;
      tooltip.classList.remove("hidden");
      renderCanvas();
    }

    frCanvas.addEventListener("pointermove", (e) => {
      latestCanvasPointerEvent = { clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey };
      if (!canvasMoveRafPending) {
        canvasMoveRafPending = true;
        requestAnimationFrame(() => { if (canvasMoveRafPending) processCanvasPointerMove(latestCanvasPointerEvent); });
      }
    }, { passive: true });

    function finishEqDrag() {
      if (!eqDragState.active) return;
      const { isNew, stageIdx, bandIdx, moved, qChanged, snapshot } = eqDragState;
      const stage = state.preset?.pipeline?.[stageIdx];
      const p = stage?.parameters;
      const finalGain = p ? Number(p[`g${bandIdx}`]) || 0 : 0;

      eqDragState.active = false;
      eqDragState.snapshot = null;

      if (isNew && !moved && !qChanged && Math.abs(finalGain) < 0.05) {
        rollbackMainCorrectionsAllocation(stageIdx, bandIdx, snapshot);
        return;
      }

      renderCanvas();
    }

    frCanvas.addEventListener("pointerup", () => {
      // Apply a move still waiting for its frame, or a quick drag loses its end.
      if (canvasMoveRafPending) processCanvasPointerMove(latestCanvasPointerEvent);
      finishEqDrag();
      isDraggingCanvas = false;
    });
    frCanvas.addEventListener("pointercancel", () => {
      finishEqDrag();
      isDraggingCanvas = false;
    });
    frCanvas.addEventListener("pointerleave", () => {
      if (!eqDragState.active) {
        isDraggingCanvas = false;
        hoveredEqHandle = null;
        state.hoverIdx = -1;
        document.getElementById("hoverTooltip").classList.add("hidden");
        renderCanvas();
      }
    });
    // Double-click deletes a node, or resets the view on empty graph.
    frCanvas.addEventListener("dblclick", (e) => {
      const rect = frCanvas.getBoundingClientRect();
      const hit = hitTestMainCorrectionsHandle(e.clientX - rect.left, e.clientY - rect.top, rect);
      if (hit) deleteEqHandle(hit);
      else resetGraphView();
    });

