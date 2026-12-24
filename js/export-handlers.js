    /**
     * ============================================================================
     * 11. EXPORT HANDLERS (.EFFETUNE_PRESET, EQUALIZER APO .TXT, PNG, CSV)
     * ============================================================================
     */
    function triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    document.getElementById("exportPresetJsonBtn").addEventListener("click", () => {
      const exportObj = state.preset
        ? JSON.parse(JSON.stringify(state.preset))
        : { name: "Exported EffeTune Preset", pipeline: [] };
      const exportedIrWetLevels = [];
      exportObj.pipeline.forEach((s) => {
        delete s._origParams;
        delete s._origIrParams;
        if (s.name === "IR Reverb" && s.parameters && typeof s.parameters.dw === "number") {
          // Guard: EffeTune IR Reverb `dw` is Wet Level in dB (-96 to +12 dB), never a 0-100% mix value
          if (s.parameters.dw > 12) s.parameters.dw = 0;
          else if (s.parameters.dw < -96) s.parameters.dw = -96;
          exportedIrWetLevels.push(`${s.parameters.dw >= 0 ? "+" : ""}${s.parameters.dw.toFixed(1)} dB`);
        }
      });
      exportObj.timestamp = Date.now();
      triggerDownload(
        new Blob([JSON.stringify(exportObj, null, 2)], { type: "application/json" }),
        `${(exportObj.name || "preset").replace(/[^a-z0-9_-]/gi, "_")}.effetune_preset`
      );
      const irNote = exportedIrWetLevels.length ? ` (IR Reverb Wet: ${exportedIrWetLevels.join(", ")})` : "";
      showToast(`Exported .effetune_preset JSON file${irNote}.`, "success");
    });

    document.getElementById("exportApoTxtBtn").addEventListener("click", () => {
      const lines = [
        "# Exported from MyBRIR — compensated headphone response, BRIR & EffeTune DSP analysis",
        `Preamp: ${(state.apoOverlay.preampDb || 0).toFixed(2)} dB`,
        ""
      ];
      let idx = 1;
      const typeMap = { pk: "PK", ls: "LSC", hs: "HSC", lp: "LPQ", hp: "HPQ", bp: "BP", no: "NO", ap: "AP" };

      if (state.preset?.pipeline) {
        let secOn = true;
        for (const s of state.preset.pipeline) {
          if (s.name === "Section") { secOn = s.enabled !== false; continue; }
          if (!s.enabled || !secOn) continue;
          if (s.name === "15Band PEQ" || s.name === "PEQ") {
            const ch = s.channel === "L" || s.channel === "R" ? s.channel : "ALL";
            lines.push(`Channel: ${ch}`);
            for (let b = 0; b < 15; b++) {
              if (!s.parameters?.[`e${b}`]) continue;
              const t = typeMap[(s.parameters[`t${b}`] || "pk").toLowerCase()] || "PK";
              const f = Number(s.parameters[`f${b}`]).toFixed(2);
              const g = Number(s.parameters[`g${b}`]).toFixed(2);
              const q = Number(s.parameters[`q${b}`]).toFixed(4);
              lines.push(`Filter ${idx++}: ON ${t} Fc ${f} Hz Gain ${g} dB Q ${q}`);
            }
            lines.push("");
          }
        }
      }

      if (state.apoOverlay.enabled && state.apoOverlay.filters.length > 0) {
        for (const f of state.apoOverlay.filters) {
          lines.push(`Channel: ${f.channel === "L" || f.channel === "R" ? f.channel : "ALL"}`);
          const t = typeMap[f.type] || "PK";
          lines.push(`Filter ${idx++}: ${f.enabled ? "ON" : "OFF"} ${t} Fc ${f.f0} Hz Gain ${f.gainDb} dB Q ${f.q}`);
        }
      }

      triggerDownload(new Blob([lines.join("\n")], { type: "text/plain" }), "EqualizerAPO_Export.txt");
      showToast("Exported Equalizer APO .txt configuration.", "success");
    });

    document.getElementById("exportPngBtn").addEventListener("click", () => {
      flushBrirAnalysis();
      const src = document.getElementById("frCanvas");
      const canvas = document.createElement("canvas");
      canvas.width = src.width;
      canvas.height = src.height;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--bg");
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(src, 0, 0);
      canvas.toBlob((blob) => {
        if (blob) {
          triggerDownload(blob, "MyBRIR_Frequency_Response.png");
          showToast("Exported graph PNG.", "success");
        }
      });
    });

    document.getElementById("exportCsvBtn").addEventListener("click", () => {
      flushBrirAnalysis();
      if (!state.computed) return;
      const c = state.computed;
      const rows = ["Frequency_Hz,Base_L_dB,Base_R_dB,Net_DSP_L_dB,Net_DSP_R_dB,Final_L_dB,Final_R_dB,Speaker_Target_dB"];
      for (let i = 0; i < GRID_SIZE; i++) {
        rows.push([
          freqGrid[i].toFixed(3),
          c.baseL[i].toFixed(4),
          c.baseR[i].toFixed(4),
          c.netDspL[i].toFixed(4),
          c.netDspR[i].toFixed(4),
          c.finalL[i].toFixed(4),
          c.finalR[i].toFixed(4),
          c.targetCurve[i].toFixed(4)
        ].join(","));
      }
      triggerDownload(new Blob([rows.join("\n")], { type: "text/csv" }), "MyBRIR_Calculated_FR.csv");
      showToast("Exported 1024-point frequency response CSV.", "success");
    });

    // Resize Observer & Initial Boot
    if (typeof ResizeObserver !== "undefined") {
      const canvasWrapperEl = document.getElementById("canvasWrapper");
      if (canvasWrapperEl) {
        new ResizeObserver(() => renderCanvas()).observe(canvasWrapperEl);
      }
    }
    window.addEventListener("resize", () => renderCanvas());
    window.addEventListener("load", async () => {
      // Boot gate: retain ash-core + app-core instances before the first
      // recalculateAll so it runs WASM kernels instead of JS bootstrap.
      try { if (typeof initAshMainCore === "function") await initAshMainCore(); } catch (_) {}
      try { if (typeof initAppCore === "function") await initAppCore(); } catch (_) {}
      syncSlotCardVisuals();
      renderUtilityPipelineList();
      renderPeqWorkbench();
      recalculateAll();
    });

