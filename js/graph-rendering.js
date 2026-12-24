    /**
     * ============================================================================
     * 9. HIGH-DPI INTERACTIVE GRAPH RENDERING
     * ============================================================================
     */
    // Static-layer cache: bg + gridlines depend only
    // on (size, dpr, theme, axis ranges). Rendered once into an offscreen
    // canvas (snapshot after the grid pass) and blitted on later frames —
    // the live-FFT path redraws at ~20 fps and every drag redraws too.
    let graphBgCache = null;
    // Precomputed log10(freqGrid[i]): xOfF() otherwise re-runs Math.log10
    // per point in every polyline pass (~20 passes x 1024 x 20 fps live
    // FFT). Values are the identical Math.log10 results, so pixels are
    // bit-identical; only the recomputation is removed.
    let logFreqGrid = null;
    function getLogFreqGrid() {
      if (!logFreqGrid) {
        logFreqGrid = new Float64Array(GRID_SIZE);
        for (let i = 0; i < GRID_SIZE; i++) logFreqGrid[i] = Math.log10(freqGrid[i]);
      }
      return logFreqGrid;
    }
    // Curves-layer cache (sections 1-7 of renderCanvas; see curvesKey there).
    let graphCurvesCache = null;
    // Wrapper-size cache: getBoundingClientRect() per render forced a layout
    // flush whenever meter DOM writes had dirtied style (0.6% of a core of
    // self-time on the owner trace). A ResizeObserver maintains the size;
    // renderCanvas remains the only reader. Falls back to measuring when
    // ResizeObserver is unavailable.
    let graphSizeCache = null; // {el, w, h}
    let graphSizeObserver = null;
    let graphObservedEl = null;
    let graphSizeRaf = 0;
    function measureGraphSize(wrapper) {
      const rect = wrapper.getBoundingClientRect();
      graphSizeCache = {
        el: wrapper,
        w: Math.max(300, Math.floor(rect.width)),
        h: Math.max(150, Math.floor(rect.height))
      };
      return graphSizeCache;
    }
    function observeGraphSize(wrapper) {
      if (typeof ResizeObserver === "undefined" || graphObservedEl === wrapper) return;
      graphObservedEl = wrapper;
      if (!graphSizeObserver) {
        graphSizeObserver = new ResizeObserver((entries) => {
          for (const en of entries) {
            if (!graphSizeCache || en.target !== graphSizeCache.el) continue;
            // borderBoxSize matches the getBoundingClientRect() measurement
            // this replaced (contentRect would drop the wrapper border).
            const bb = en.borderBoxSize && en.borderBoxSize[0];
            const w = Math.max(300, Math.floor(bb ? bb.inlineSize : en.contentRect.width));
            const h = Math.max(150, Math.floor(bb ? bb.blockSize : en.contentRect.height));
            if (w === graphSizeCache.w && h === graphSizeCache.h) continue;
            graphSizeCache.w = w; graphSizeCache.h = h;
            if (!graphSizeRaf) {
              graphSizeRaf = requestAnimationFrame(() => {
                graphSizeRaf = 0;
                try { renderCanvas(); } catch (_) {}
              });
            }
          }
        });
      }
      try { graphSizeObserver.observe(wrapper); } catch (_) { graphObservedEl = null; }
    }

    const eqShapePaths = {};
    function eqShapePath(type) {
      const key = EQ_FILTER_SHAPES[type] ? type : "pk";
      return eqShapePaths[key] || (eqShapePaths[key] = new Path2D(EQ_FILTER_SHAPES[key]));
    }

    function renderCanvas() {
      const canvas = document.getElementById("frCanvas");
      const wrapper = document.getElementById("canvasWrapper");
      if (!canvas || !wrapper || !state.computed) return;

      const dpr = window.devicePixelRatio || 1;
      if (!graphSizeCache || graphSizeCache.el !== wrapper || typeof ResizeObserver === "undefined") {
        measureGraphSize(wrapper);
        observeGraphSize(wrapper);
      }
      const width = graphSizeCache.w;
      const height = graphSizeCache.h;

      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      const ctx = canvas.getContext("2d");
      ctx.save();
      ctx.scale(dpr, dpr);

      // Theme-aware palette (dark = original colours; light = white plot,
      // slate grid/axes, 600-level curve colours for contrast on white).
      const isLight = document.documentElement.getAttribute("data-theme") === "light";
      const P = isLight ? {
        bg: "rgba(246, 247, 247, 0.25)",
        gridMajor: "rgba(24, 27, 27, 0.20)", gridMinor: "rgba(24, 27, 27, 0.08)",
        zeroLine: "rgba(24, 27, 27, 0.45)",
        axisText: "#424949", border: "rgba(24, 27, 27, 0.25)",
        boundsFill: "rgba(24, 27, 27, 0.08)", boundsStroke: "rgba(24, 27, 27, 0.25)", target: "rgba(24, 27, 27, 0.55)",
        live: ["rgba(24, 27, 27, 0.14)", "rgba(24, 27, 27, 0.07)", "rgba(24, 27, 27, 0.02)"], liveStroke: "rgba(24, 27, 27, 0.3)",
        brirLL: "rgba(20, 118, 110, 0.85)", brirRR: "rgba(20, 118, 110, 0.85)", brirLR: "rgba(20, 118, 110, 0.5)", brirRL: "rgba(20, 118, 110, 0.5)",
        surrAvg: "#7a4a9c",
        base: "rgba(96, 104, 104, 0.9)", preApo: "#8a5a00",
        netL: "#2f6690", netR: "#2f6690",
        finalL: "#181b1b", finalR: "#c80e40",
        bandFill: "rgba(47, 102, 144, 0.14)", bandStroke: "rgba(47, 102, 144, 0.9)",
        handleFill: "#181b1b",
        badgeBg: "rgba(246, 247, 247, 0.97)", badgeStroke: "rgba(24, 27, 27, 0.3)", badgeText: "#181b1b",
        hoverLine: "rgba(24, 27, 27, 0.4)"
      } : {
        bg: "rgba(13, 14, 14, 0.25)",
        gridMajor: "rgba(220, 227, 227, 0.15)", gridMinor: "rgba(220, 227, 227, 0.06)",
        zeroLine: "rgba(220, 227, 227, 0.35)",
        axisText: "#a2aaaa", border: "rgba(220, 227, 227, 0.16)",
        boundsFill: "rgba(220, 227, 227, 0.08)", boundsStroke: "rgba(220, 227, 227, 0.2)", target: "rgba(220, 227, 227, 0.55)",
        live: ["rgba(220, 227, 227, 0.14)", "rgba(220, 227, 227, 0.06)", "rgba(220, 227, 227, 0.01)"], liveStroke: "rgba(220, 227, 227, 0.24)",
        brirLL: "rgba(98, 190, 180, 0.8)", brirRR: "rgba(98, 190, 180, 0.8)", brirLR: "rgba(98, 190, 180, 0.45)", brirRL: "rgba(98, 190, 180, 0.45)",
        surrAvg: "#b48fd0",
        base: "rgba(132, 140, 140, 0.9)", preApo: "#d6aa5c",
        netL: "#7fb0d6", netR: "#7fb0d6",
        finalL: "#dce3e3", finalR: "#f03e6c",
        bandFill: "rgba(127, 176, 214, 0.16)", bandStroke: "rgba(127, 176, 214, 0.9)",
        handleFill: "#dce3e3",
        badgeBg: "rgba(13, 14, 14, 0.95)", badgeStroke: "rgba(220, 227, 227, 0.3)", badgeText: "#dce3e3",
        hoverLine: "rgba(220, 227, 227, 0.4)"
      };

      const pad = { top: 12, right: 20, bottom: 36, left: 54 };
      const plotW = Math.max(50, width - pad.left - pad.right);
      const plotH = Math.max(50, height - pad.top - pad.bottom);

      const bgKey = [width, height, dpr, isLight ? 1 : 0, state.fMin, state.fMax, state.yMin, state.yMax].join("|");
      // window.__noGraphCache bypasses the static-layer blit (diagnostic
      // toggle for GPU-process CPU A/B on real hardware, __forceWebAudioEngine
      // precedent). Headless shows the blit winning; real-GPU canvas
      // rasterization may differ.
      const noBgCache = !!window.__noGraphCache;
      const useBg = !noBgCache && !!(graphBgCache && graphBgCache.key === bgKey);
      ctx.clearRect(0, 0, width, height);
      if (useBg) {
        ctx.drawImage(graphBgCache.canvas, 0, 0, width, height);
      } else {
        ctx.fillStyle = P.bg;
        ctx.fillRect(0, 0, width, height);
      }

      const logMin = Math.log10(state.fMin);
      const logMax = Math.log10(state.fMax);
      const xOfF = (f) => pad.left + ((Math.log10(f) - logMin) / (logMax - logMin)) * plotW;
      const lgGrid = getLogFreqGrid();
      const xOfI = (i) => pad.left + ((lgGrid[i] - logMin) / (logMax - logMin)) * plotW;
      const yOfDb = (db) => pad.top + ((state.yMax - db) / (state.yMax - state.yMin)) * plotH;

      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, plotW, plotH);
      ctx.clip();

      const gridFreqs = [
        20, 30, 40, 50, 60, 70, 80, 90, 100,
        200, 300, 400, 500, 600, 700, 800, 900, 1000,
        2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 20000
      ];
      const majorFreqs = new Set([20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]);
      if (!useBg) for (const gf of gridFreqs) {
        if (gf < state.fMin || gf > state.fMax) continue;
        const x = xOfF(gf);
        ctx.strokeStyle = majorFreqs.has(gf) ? P.gridMajor : P.gridMinor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, pad.top + plotH);
        ctx.stroke();
      }

      const ySpan = state.yMax - state.yMin;
      const dbStep = ySpan <= 16 ? 1 : ySpan <= 32 ? 2 : ySpan <= 50 ? 3 : 6;
      const firstDb = Math.ceil(state.yMin / dbStep) * dbStep;
      if (!useBg) for (let db = firstDb; db <= state.yMax; db += dbStep) {
        const y = yOfDb(db);
        ctx.strokeStyle = Math.abs(db) < 1e-6 ? P.zeroLine : P.gridMinor;
        ctx.lineWidth = Math.abs(db) < 1e-6 ? 1.25 : 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();
      }

      // Axis tick labels live in the margins (outside the plot clip), so
      // they are part of the static layer: pop the clip, draw them on
      // static builds, then snapshot bg+grid+labels for blits.
      ctx.restore();
      if (!useBg) {
        ctx.fillStyle = P.axisText;
        ctx.font = "11px 'DM Mono', ui-monospace, monospace";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        for (let db = firstDb; db <= state.yMax; db += dbStep) {
          const y = yOfDb(db);
          const label = db > 0 ? `+${db}` : `${db}`;
          ctx.fillText(label, pad.left - 8, y);
        }
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        for (const gf of majorFreqs) {
          if (gf < state.fMin || gf > state.fMax) continue;
          const x = xOfF(gf);
          const label = gf >= 1000 ? `${gf / 1000}k` : `${gf}`;
          ctx.fillText(label, x, pad.top + plotH + 8);
        }
      }

      // Snapshot the static layer (canvas currently holds bg+grid+
      // axis labels) for later blits under the same key.
      if (!useBg && !noBgCache) {
        try {
          const bgCanvas = document.createElement("canvas");
          bgCanvas.width = canvas.width; bgCanvas.height = canvas.height;
          bgCanvas.getContext("2d").drawImage(canvas, 0, 0);
          graphBgCache = { key: bgKey, canvas: bgCanvas };
        } catch (_) { graphBgCache = null; }
      }

      // Re-enter the plot clip for FFT + curves (popped above for labels).
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, plotW, plotH);
      ctx.clip();

      const comp = state.computed;

      // 0. Faint Real-Time Processed Playback FFT Spectrum (Background Layer)
      if (state.visibleCurves.liveFft && state.liveFftActive) {
        const fftMinDb = -96.0;
        const fftMaxDb = -6.0;
        const yOfFftDb = (dbfs) => {
          const norm = Math.max(0, Math.min(1, (dbfs - fftMinDb) / (fftMaxDb - fftMinDb)));
          return pad.top + plotH - norm * plotH;
        };

        ctx.save();
        ctx.beginPath();
        const baseBottomY = pad.top + plotH;
        let started = false;
        let firstX = pad.left;
        let lastX = pad.left + plotW;
        for (let i = 0; i < GRID_SIZE; i++) {
          const f = freqGrid[i];
          if (f < state.fMin * 0.95 || f > state.fMax * 1.05) continue;
          const x = xOfI(i);
          const y = yOfFftDb(state.liveFftGrid[i]);
          if (!started) {
            firstX = x;
            ctx.moveTo(x, baseBottomY);
            ctx.lineTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, y);
          }
          lastX = x;
        }
        if (started) {
          ctx.lineTo(lastX, baseBottomY);
          ctx.closePath();
          const grad = ctx.createLinearGradient(0, pad.top, 0, baseBottomY);
          grad.addColorStop(0.0, P.live[0]);
          grad.addColorStop(0.55, P.live[1]);
          grad.addColorStop(1.0, P.live[2]);
          ctx.fillStyle = grad;
          ctx.fill();

          // Faint top contour stroke
          ctx.beginPath();
          let strokeStarted = false;
          for (let i = 0; i < GRID_SIZE; i++) {
            const f = freqGrid[i];
            if (f < state.fMin * 0.95 || f > state.fMax * 1.05) continue;
            const x = xOfI(i);
            const y = yOfFftDb(state.liveFftGrid[i]);
            if (!strokeStarted) { ctx.moveTo(x, y); strokeStarted = true; }
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = P.liveStroke;
          ctx.lineWidth = 1.1;
          ctx.stroke();
        }
        ctx.restore();
      }

      const drawCurveLayers = (c2) => {
      // 1. Single-Line Speaker / Spatial Target Curve (+ shaded +/-2.5 dB bounds,
      //    toggled independently by the "±2.5 dB Bounds" legend button)
      if (state.visibleCurves.speakerTarget && comp.targetCurve) {
        const boundsDb = typeof TARGET_BOUNDS_DB === "number" ? TARGET_BOUNDS_DB : 2.5;
        if (state.visibleCurves.targetBounds !== false) {
          c2.save();
          c2.beginPath();
          for (let i = 0; i < GRID_SIZE; i++) {
            const x = xOfI(i);
            const y = yOfDb(comp.targetCurve[i] + boundsDb);
            if (i === 0) c2.moveTo(x, y);
            else c2.lineTo(x, y);
          }
          for (let i = GRID_SIZE - 1; i >= 0; i--) {
            const x = xOfI(i);
            const y = yOfDb(comp.targetCurve[i] - boundsDb);
            c2.lineTo(x, y);
          }
          c2.closePath();
          c2.fillStyle = P.boundsFill;
          c2.fill();
          c2.strokeStyle = P.boundsStroke;
          c2.lineWidth = 1;
          c2.stroke();
          c2.restore();
        }

        c2.save();
        c2.setLineDash([7, 4]);
        c2.strokeStyle = P.target;
        c2.lineWidth = 2.0;
        c2.beginPath();
        for (let i = 0; i < GRID_SIZE; i++) {
          const x = xOfI(i);
          const y = yOfDb(comp.targetCurve[i]);
          if (i === 0) c2.moveTo(x, y);
          else c2.lineTo(x, y);
        }
        c2.stroke();
        c2.restore();
      }

      const drawPolyline = (arr, color, lineWidth = 2, dash = []) => {
        c2.save();
        if (dash.length) c2.setLineDash(dash);
        c2.strokeStyle = color;
        c2.lineWidth = lineWidth;
        c2.lineJoin = "round";
        c2.beginPath();
        for (let i = 0; i < GRID_SIZE; i++) {
          const x = xOfI(i);
          const y = yOfDb(arr[i]);
          if (i === 0) c2.moveTo(x, y);
          else c2.lineTo(x, y);
        }
        c2.stroke();
        c2.restore();
      };

      // 3. Optional 4ch BRIR Paths
      if (state.visibleCurves.brirPaths && comp.brirPaths) {
        drawPolyline(comp.brirPaths.LL, P.brirLL, 1.2);
        drawPolyline(comp.brirPaths.RR, P.brirRR, 1.2, [3, 3]);
        drawPolyline(comp.brirPaths.LR, P.brirLR, 1.0);
        drawPolyline(comp.brirPaths.RL, P.brirRL, 1.0, [2, 2]);
      }

      // 3b. Virtual Surround diffuse-field average (toggle: Surround DF legend)
      if (comp.surroundDf && state.visibleCurves.surroundDf) {
        drawPolyline(comp.surroundDf.avg, P.surrAvg, 2.4);
      }

      // 4. Base compensated headphone FR
      if (state.visibleCurves.baseIem && state.iemLoaded) {
        drawPolyline(comp.baseR, P.base, 1.5, [3, 3]);
      }

      // 5. Pre-APO Chain
      if (state.visibleCurves.preEqChain && isCurveAvailable("preEqChain")) {
        drawPolyline(comp.preApoR, P.preApo, 1.6, [6, 4]);
      }

      // 6. Net EQ + DSP Delta Curve
      if (state.visibleCurves.netEqCurve && isCurveAvailable("netEqCurve")) {
        drawPolyline(comp.netDspL, P.netL, 1.6);
        drawPolyline(comp.netDspR, P.netR, 1.6, [4, 3]);
      }

      // 7. Primary Final Left (Cyan) & Final Right (Orange) — crisp GPU-friendly strokes
      if (state.visibleCurves.leftFinal) {
        drawPolyline(comp.finalL, P.finalL, 2.35);
      }
      if (state.visibleCurves.rightFinal) {
        drawPolyline(comp.finalR, P.finalR, 2.35);
      }

      };

      // Curves-layer cache: sections 1-7 depend only on (bgKey geometry/
      // theme, state.computed identity, legend flags). On a hit, FFT frames
      // blit this layer instead of re-stroking ~14 polylines; the live FFT
      // fill still draws underneath it each frame. state.computed is
      // replaced wholesale per recalculateAll (no in-place curve mutation),
      // so identity + flags is a sound key. Focus-band preview, handles and
      // hover (below) stay dynamic and are never cached.
      const vc = state.visibleCurves;
      const curvesKey = bgKey + "|" + [vc.speakerTarget, vc.targetBounds, vc.brirPaths,
        vc.surroundDf, vc.baseIem, vc.preEqChain, vc.netEqCurve, vc.leftFinal,
        vc.rightFinal, state.iemLoaded].join("|");
      // The cache only engages during live-FFT animation (the path it
      // exists for): static/drag/hover frames draw live below and stay
      // pixel-identical to the uncached renderer. A blitted curve layer
      // can differ by a few LSB on anti-aliased stroke edges (extra
      // premultiply round-trip through the transparent temp canvas) —
      // invisible on a frame that changes every 50 ms, avoided otherwise.
      // Release the curves backing store (~9 MB at DPR 1.8) as soon as FFT
      // animation ends; it is only ever read while liveFftActive.
      if (!state.liveFftActive && graphCurvesCache) graphCurvesCache = null;
      const useCurvesCache = !noBgCache && vc.liveFft && state.liveFftActive;
      if (useCurvesCache && graphCurvesCache && graphCurvesCache.key === curvesKey
        && graphCurvesCache.comp === comp) {
        ctx.drawImage(graphCurvesCache.canvas, 0, 0, width, height);
      } else if (!useCurvesCache) {
        drawCurveLayers(ctx);
      } else {
        const curvesCanvas = document.createElement("canvas");
        curvesCanvas.width = canvas.width; curvesCanvas.height = canvas.height;
        const cctx = curvesCanvas.getContext("2d");
        cctx.save();
        cctx.scale(dpr, dpr);
        cctx.beginPath();
        cctx.rect(pad.left, pad.top, plotW, plotH);
        cctx.clip();
        drawCurveLayers(cctx);
        cctx.restore();
        if (!noBgCache) graphCurvesCache = { key: curvesKey, comp, canvas: curvesCanvas };
        ctx.drawImage(curvesCanvas, 0, 0, width, height);
      }

      // 8. Active / Hovered Main Corrections Band Preview Curve & Interactive Handles
      const focusEq = eqDragState.active
        ? { stageIdx: eqDragState.stageIdx, bandIdx: eqDragState.bandIdx }
        : hoveredEqHandle
          ? { stageIdx: hoveredEqHandle.stageIdx, bandIdx: hoveredEqHandle.bandIdx }
          : null;

      if (focusEq) {
        const bandCurve = evalSingleBandResponseGrid(focusEq.stageIdx, focusEq.bandIdx);
        if (bandCurve) {
          ctx.save();
          const zeroY = yOfDb(0);
          ctx.beginPath();
          ctx.moveTo(xOfI(0), zeroY);
          for (let i = 0; i < GRID_SIZE; i++) {
            ctx.lineTo(xOfI(i), yOfDb(bandCurve[i]));
          }
          ctx.lineTo(xOfI(GRID_SIZE - 1), zeroY);
          ctx.closePath();
          ctx.fillStyle = P.bandFill;
          ctx.fill();
          ctx.strokeStyle = P.bandStroke;
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          for (let i = 0; i < GRID_SIZE; i++) {
            const x = xOfI(i);
            const y = yOfDb(bandCurve[i]);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
          ctx.restore();
        }
      }

      const handles = getMainCorrectionsActiveHandles(pad, plotW, plotH);
      for (const h of handles) {
        const isFocused = focusEq && focusEq.stageIdx === h.stageIdx && focusEq.bandIdx === h.bandIdx;
        ctx.save();
        const zeroY = yOfDb(0);
        ctx.strokeStyle = P.netL;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(h.x, zeroY);
        ctx.lineTo(h.x, h.y);
        ctx.stroke();
        ctx.globalAlpha = 1;
        // A badge with the shape its filter makes, upside down for a cut.
        const size = isFocused ? 1.3 : 1;
        const flip = h.g0 < 0 && !NON_GAIN_FILTER_TYPES.has(h.t0) ? -1 : 1;
        ctx.save();
        ctx.translate(h.x, h.y);
        ctx.scale(size, size);
        ctx.beginPath();
        ctx.arc(0, 0, 10, 0, Math.PI * 2);
        ctx.lineWidth = 2;
        ctx.strokeStyle = P.badgeBg;
        ctx.stroke();
        ctx.fillStyle = isFocused ? P.handleFill : P.netL;
        ctx.fill();
        ctx.scale(0.72, 0.72 * flip);
        ctx.lineCap = "round";
        ctx.lineWidth = 2.6;
        ctx.stroke(eqShapePath(h.t0));
        ctx.restore();

        if (isFocused) {
          const fTxt = h.f0 >= 1000 ? `${(h.f0 / 1000).toFixed(2)}k` : `${h.f0.toFixed(h.f0 < 100 ? 1 : 0)}`;
          const tTxt = EQ_FILTER_NAMES[h.t0] || h.t0.toUpperCase();
          const gTxt = NON_GAIN_FILTER_TYPES.has(h.t0) ? "" : `  ${h.g0 >= 0 ? "+" : ""}${h.g0.toFixed(1)} dB`;
          const qTxt = `Q ${h.q0.toFixed(2)}`;
          const badgeText = `${tTxt}  ${fTxt}Hz${gTxt}  ${qTxt}`;
          ctx.font = "600 10.5px 'DM Mono', ui-monospace, monospace";
          const tw = ctx.measureText(badgeText).width + 14;
          const bx = Math.max(pad.left + 6, Math.min(pad.left + plotW - tw - 6, h.x - tw / 2));
          const by = h.y > pad.top + 46 ? h.y - 42 : h.y + 22;
          ctx.fillStyle = P.badgeBg;
          ctx.strokeStyle = P.badgeStroke;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.rect(bx, by, tw, 20);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = P.badgeText;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(badgeText, bx + 7, by + 10);
        }
        ctx.restore();
      }

      // Hover Crosshair Vertical Guide & Dots
      if (state.hoverIdx >= 0 && state.hoverIdx < GRID_SIZE) {
        const hx = xOfI(state.hoverIdx);
        ctx.strokeStyle = P.hoverLine;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hx, pad.top);
        ctx.lineTo(hx, pad.top + plotH);
        ctx.stroke();

        const drawDot = (val, color) => {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(hx, yOfDb(val), 4, 0, Math.PI * 2);
          ctx.fill();
        };
        if (state.visibleCurves.leftFinal) drawDot(comp.finalL[state.hoverIdx], P.finalL);
        if (state.visibleCurves.rightFinal) drawDot(comp.finalR[state.hoverIdx], P.finalR);
      }

      ctx.restore();

      // Plot Border
      ctx.strokeStyle = P.border;
      ctx.lineWidth = 1;
      ctx.strokeRect(pad.left, pad.top, plotW, plotH);

      // Axis tick labels are drawn into the static layer above (part of
      // the bg cache snapshot) — not re-drawn per frame here.

      ctx.restore();
    }
