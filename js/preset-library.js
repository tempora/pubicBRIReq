    /**
     * ============================================================================
     * 26. PRESET LIBRARY + SHARE LINKS (#p=)
     * ============================================================================
     * Named library entries (preset JSON + its paired 4ch BRIR) persisted in
     * the same IndexedDB database as session restore (js/undo-redo.js), so a preset
     * travels with its IR instead of requiring manual slot-3 pairing.
     * Share links carry the preset (deflate + base64url) in the URL hash,
     * mirroring upstream EffeTune's #p= convention; decoding is verified
     * against our own encoder (upstream bit-compat is not assumed).
     */
    const LIBRARY_KV_KEY = "presetLibraryV1";
    const presetLibraryState = { entries: [], lastLoadedId: null };

    function buildExportPresetObject() {
      const exportObj = state.preset
        ? JSON.parse(JSON.stringify(state.preset))
        : { name: "Exported EffeTune Preset", pipeline: [] };
      exportObj.pipeline.forEach((s) => {
        delete s._origParams;
        delete s._origIrParams;
        if (s.name === "IR Reverb" && s.parameters && typeof s.parameters.dw === "number") {
          if (s.parameters.dw > 12) s.parameters.dw = 0;
          else if (s.parameters.dw < -96) s.parameters.dw = -96;
        }
      });
      exportObj.timestamp = Date.now();
      return exportObj;
    }

    async function brirWavBlobFromState() {
      try {
        if (!state.brirLoaded || !state.brirRawChannels) return null;
        const sr = state.sampleRate || 48000;
        // Same bytes as the former per-sample JS writer (32f, unclamped,
        // NaN/±0 -> +0): ash-core wav_encode_4ch.
        const buf = await encode4chWavBuffer(state.brirRawChannels, sr, "32f", false);
        return buf ? new Blob([buf], { type: "audio/wav" }) : null;
      } catch (_) { return null; }
    }

    async function loadPresetLibrary() {
      if (typeof persistIdbGet !== "function") { presetLibraryState.entries = []; return; }
      const rec = await persistIdbGet("kv", LIBRARY_KV_KEY);
      presetLibraryState.entries = Array.isArray(rec?.entries) ? rec.entries : [];
    }

    async function savePresetLibrary() {
      if (typeof persistIdbPut !== "function") return;
      await persistIdbPut("kv", LIBRARY_KV_KEY, { entries: presetLibraryState.entries, savedAt: Date.now() });
    }

    function renderPresetLibrary() {
      const host = document.getElementById("libList");
      if (!host) return;
      host.innerHTML = "";
      if (!presetLibraryState.entries.length) {
        host.innerHTML = `<div class="text-[11px] tabular-nums text-mute py-2 text-center">Library empty — save the current preset with its BRIR.</div>`;
        return;
      }
      const sorted = [...presetLibraryState.entries].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      for (const entry of sorted) {
        const row = document.createElement("div");
        row.className = "flex flex-wrap items-center gap-2 px-3 py-1.5 bg-ink/[0.045] border border-line text-xs";
        const nameEl = document.createElement("span");
        nameEl.className = "font-medium text-ink truncate";
        nameEl.textContent = entry.name;
        const meta = document.createElement("span");
        meta.className = "tabular-nums text-[11px] text-mute";
        const date = entry.createdAt ? new Date(entry.createdAt).toLocaleDateString() : "";
        meta.textContent = `${date}${entry.brirBlob ? " · +BRIR" : ""}${entry.presetFileName ? ` · ${entry.presetFileName}` : ""}`;
        const loadBtn = document.createElement("button");
        loadBtn.type = "button";
        loadBtn.className = "lg-btn px-2.5 py-1 text-[11px] font-semibold";
        loadBtn.textContent = "Load";
        loadBtn.addEventListener("click", () => { loadLibraryEntry(entry.id); });
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "lg-btn px-2.5 py-1 text-[11px] text-accent";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", async () => {
          presetLibraryState.entries = presetLibraryState.entries.filter((e) => e.id !== entry.id);
          await savePresetLibrary();
          renderPresetLibrary();
          showToast(`Removed “${entry.name}” from the library.`, "info");
        });
        row.appendChild(nameEl);
        row.appendChild(meta);
        row.appendChild(loadBtn);
        row.appendChild(delBtn);
        host.appendChild(row);
      }
    }

    async function loadLibraryEntry(id) {
      const entry = presetLibraryState.entries.find((e) => e.id === id);
      if (!entry) return;
      try {
        loadEffeTunePresetObject(JSON.parse(JSON.stringify(entry.preset)), entry.name);
        if (entry.brirBlob) {
          await handleBrirFiles([new File([entry.brirBlob], entry.brirName || "BRIR.wav", { type: "audio/wav" })]);
        }
        presetLibraryState.lastLoadedId = id;
        showToast(`Loaded library preset: ${entry.name}`, "success");
      } catch (err) {
        showToast(`Library load failed: ${err.message || err}`, "error");
      }
    }

    async function saveCurrentToLibrary() {
      if (!state.preset) {
        showToast("No preset loaded — load or build one first.", "warn");
        return;
      }
      const nameInput = document.getElementById("libNameInput");
      const name = (nameInput?.value || "").trim() || state.preset.name || state.presetFileName || "Untitled preset";
      const entry = {
        id: `lib_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
        name,
        createdAt: Date.now(),
        presetFileName: state.presetFileName || "",
        preset: buildExportPresetObject(),
        brirBlob: await brirWavBlobFromState(),
        brirName: state.brirLoaded ? (state.brirFileName || "BRIR.wav") : null
      };
      presetLibraryState.entries.push(entry);
      await savePresetLibrary();
      renderPresetLibrary();
      showToast(`Saved “${name}” to the library${entry.brirBlob ? " (with BRIR)" : ""}.`, "success");
    }

    async function loadFactoryPreset() {
      try {
        const resp = await fetch(encodeURI("test_suite/RED Olive et al.effetune_preset"));
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const parsed = JSON.parse(await resp.text());
        loadEffeTunePresetObject(parsed, "RED Olive et al.effetune_preset");
        showToast("Loaded factory RED Olive preset (reference fixture).", "success");
      } catch (err) {
        showToast(`Factory preset load failed: ${err.message || err}`, "error");
      }
    }

    function b64urlEncode(bytes) {
      if (typeof appB64urlEncode === "function") {
        const w = appB64urlEncode(bytes);
        if (w !== null && w !== undefined) return w;
      }
      let bin = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function b64urlDecode(str) {
      if (typeof appB64urlDecode === "function") {
        const w = appB64urlDecode(str);
        if (w) return w;
        // Invalid input: fall through to atob, which throws as before.
      }
      const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
      const bin = atob(b64 + pad);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }

    async function presetToShareHash(obj) {
      const json = JSON.stringify(obj);
      try {
        const bytes = new Uint8Array(await new Response(
          new Blob([json]).stream().pipeThrough(new CompressionStream("deflate"))
        ).arrayBuffer());
        return "d." + b64urlEncode(bytes);
      } catch (_) {
        return "r." + b64urlEncode(new TextEncoder().encode(json));
      }
    }

    async function shareHashToPreset(payload) {
      if (payload.startsWith("d.")) {
        const bytes = b64urlDecode(payload.slice(2));
        const inflated = await new Response(
          new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"))
        ).text();
        return JSON.parse(inflated);
      }
      if (payload.startsWith("r.")) {
        return JSON.parse(new TextDecoder().decode(b64urlDecode(payload.slice(2))));
      }
      // Bare base64url JSON (tolerated for hand-made links).
      return JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    }

    async function copyShareLink() {
      if (!state.preset) {
        showToast("No preset loaded to share.", "warn");
        return;
      }
      try {
        const hash = await presetToShareHash(buildExportPresetObject());
        const url = `${location.origin}${location.pathname}#p=${hash}`;
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(url);
          showToast("Share link copied (preset encoded in #p=).", "success");
        } else {
          window.prompt("Copy this share link:", url);
        }
      } catch (err) {
        showToast(`Share link failed: ${err.message || err}`, "error");
      }
    }

    async function tryLoadPresetFromHash() {
      const m = location.hash.match(/^#p=(.+)$/);
      if (!m) return;
      try {
        const parsed = await shareHashToPreset(decodeURIComponent(m[1]));
        loadEffeTunePresetObject(parsed, "Shared preset (#p=)");
        showToast("Loaded preset from share link.", "success");
      } catch (err) {
        console.warn("Share-hash preset decode failed:", err);
      }
    }

    async function initPresetLibraryUi() {
      document.getElementById("libSaveBtn")?.addEventListener("click", () => { saveCurrentToLibrary(); });
      document.getElementById("libShareBtn")?.addEventListener("click", () => { copyShareLink(); });
      document.getElementById("libFactoryBtn")?.addEventListener("click", () => { loadFactoryPreset(); });
      await loadPresetLibrary();
      renderPresetLibrary();
      tryLoadPresetFromHash();
    }

    initPresetLibraryUi();
