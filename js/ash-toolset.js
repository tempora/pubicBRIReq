    /**
     * ============================================================================
     * 15. ASH TOOLSET BINAURAL ENGINE (GITHUB FETCHER, SOFA PARSER & 4CH WAV EXPORT)
     * ============================================================================
     */
    // Pinned to the upstream commit the goldens were generated against
    // (metadata v4.2.2); bump deliberately with new goldens, never track main.
    const ASH_UPSTREAM_COMMIT = "8e36665b24880e4abd73f6dd924f1d839a2aab0e";
    const ASH_GITHUB_RAW_BASE = `https://raw.githubusercontent.com/ShanonPearce/ASH-Toolset/${ASH_UPSTREAM_COMMIT}/`;
    const ASH_REVERB_META_URL = `${ASH_GITHUB_RAW_BASE}data/interim/reverberation/reverberation_metadata_v3.csv`;
    const ASH_HRIR_META_URL = `${ASH_GITHUB_RAW_BASE}data/interim/hrir/hrir_metadata.csv`;
    // Upstream load_hrirs_list skips the SOFA rebuild for these listeners
    // (gdrive_url_high rows) and always uses the precompiled repo NPY.
    const ASH_GDRIVE_HIGH_IDS = new Set(["B&K-4128", "MMHR-B&K-4128C", "MMHR-DADEC", "MMHR-HMSII.2", "MMHR-KEMAR", "PKU-KEMAR-N", "PKU-KEMAR-L"]);

    function ashRepoRelPath(url) {
      const s = String(url || "");
      if (s.startsWith(ASH_GITHUB_RAW_BASE)) return s.slice(ASH_GITHUB_RAW_BASE.length);
      const m = s.match(/\/ShanonPearce\/ASH-Toolset\/(?:main|[0-9a-f]{40})\/(.+)$/);
      return m ? m[1] : s;
    }

    // CORS fallback for SOFA hosts that send no ACAO header (sofacoustics.org).
    // Templates come from ?ashProxy=, localStorage, or the Advanced UI field;
    // "{url}" in a template is replaced with the encoded target URL.
    function ashProxyTemplates() {
      const out = [];
      try { const q = new URLSearchParams(location.search).get("ashProxy"); if (q) out.push(q); } catch (_) {}
      try { const s = localStorage.getItem("ashCorsProxy"); if (s && s.trim()) out.push(s.trim()); } catch (_) {}
      const el = document.getElementById("advCorsProxy");
      if (el && el.value && el.value.trim() && !out.includes(el.value.trim())) out.push(el.value.trim());
      return out.filter(Boolean);
    }

    const ASH_IDB_NAME = "pubicAshCacheV1";
    function ashIdbOpen() {
      return new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
        const rq = indexedDB.open(ASH_IDB_NAME, 1);
        rq.onupgradeneeded = () => { rq.result.createObjectStore("blobs"); };
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error);
      });
    }
    async function ashCacheGet(key) {
      try {
        const db = await ashIdbOpen();
        const hit = await new Promise((resolve, reject) => {
          const tx = db.transaction("blobs", "readonly");
          const rq = tx.objectStore("blobs").get(key);
          rq.onsuccess = () => resolve(rq.result || null);
          rq.onerror = () => reject(rq.error);
        });
        db.close();
        return hit && hit.buf ? hit.buf : null;
      } catch (_) { return null; }
    }
    async function ashCachePut(key, buf) {
      try {
        if (!buf || buf.byteLength > 96 * 1024 * 1024) return;
        const db = await ashIdbOpen();
        await new Promise((resolve, reject) => {
          const tx = db.transaction("blobs", "readwrite");
          tx.objectStore("blobs").put({ buf: buf.slice(0) }, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      } catch (_) {}
    }

    // Parsed-dataset cache (disk, IndexedDB): repeat loads of a catalog
    // listener/room reuse the already-parsed Float32 IR, skipping both the
    // network fetch and the h5wasm SOFA parse (CDN load + HDF5 + Float64
    // conversion) that otherwise repeats on every page load. Entries are
    // keyed by pinned immutable URL (+ kind/flip), LRU-capped by count.
    // This is disk state only — nothing here retains buffers in the JS heap
    // beyond the one copy a generation is actively staging.
    const ASH_PARSED_IDB_NAME = "pubicAshParsedV1";
    const ASH_PARSED_MAX_ENTRIES = 6;
    function ashParsedOpen() {
      return new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
        const rq = indexedDB.open(ASH_PARSED_IDB_NAME, 1);
        rq.onupgradeneeded = () => { rq.result.createObjectStore("datasets"); };
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error);
      });
    }
    async function ashParsedGet(key) {
      try {
        const db = await ashParsedOpen();
        const hit = await new Promise((resolve, reject) => {
          const tx = db.transaction("datasets", "readonly");
          const rq = tx.objectStore("datasets").get(key);
          rq.onsuccess = () => resolve(rq.result || null);
          rq.onerror = () => reject(rq.error);
        });
        db.close();
        return hit && hit.v === 1 ? hit : null;
      } catch (_) { return null; }
    }
    async function ashParsedPrune() {
      try {
        const db = await ashParsedOpen();
        const rows = [];
        await new Promise((resolve, reject) => {
          const tx = db.transaction("datasets", "readonly");
          const cur = tx.objectStore("datasets").openCursor();
          cur.onsuccess = () => {
            const c = cur.result;
            if (c) { rows.push({ key: c.key, ts: c.value?.ts || 0 }); c.continue(); }
            else resolve();
          };
          cur.onerror = () => reject(cur.error);
        });
        if (rows.length > ASH_PARSED_MAX_ENTRIES) {
          rows.sort((a, b) => b.ts - a.ts);
          const drop = rows.slice(ASH_PARSED_MAX_ENTRIES).map((r) => r.key);
          await new Promise((resolve, reject) => {
            const tx = db.transaction("datasets", "readwrite");
            const store = tx.objectStore("datasets");
            for (const k of drop) store.delete(k);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        }
        db.close();
      } catch (_) {}
    }
    async function ashParsedPut(key, entry) {
      if (!entry) return;
      entry.ts = Date.now();
      try {
        const db = await ashParsedOpen();
        await new Promise((resolve, reject) => {
          const tx = db.transaction("datasets", "readwrite");
          tx.objectStore("datasets").put(entry, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      } catch (_) { return; }
      ashParsedPrune().catch(() => {});
    }
    function ashPackTA(arr) {
      if (!arr || !arr.buffer || typeof arr.byteLength !== "number") return null;
      let t = null;
      if (arr instanceof Float32Array) t = "f32";
      else if (arr instanceof Float64Array) t = "f64";
      else if (arr instanceof Int32Array) t = "i32";
      else if (arr instanceof Int16Array) t = "i16";
      else if (arr instanceof Uint16Array) t = "u16";
      else if (arr instanceof Uint8Array) t = "u8";
      else return null;
      return { t, b: arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength) };
    }
    function ashUnpackTA(p) {
      if (!p || !p.b) return null;
      switch (p.t) {
        case "f32": return new Float32Array(p.b);
        case "f64": return new Float64Array(p.b);
        case "i32": return new Int32Array(p.b);
        case "i16": return new Int16Array(p.b);
        case "u16": return new Uint16Array(p.b);
        default: return new Uint8Array(p.b);
      }
    }
    function ashSerializeSofa(sofa) {
      if (!sofa || !sofa.irFlat) return null;
      return {
        v: 1, kind: "sofa", name: sofa.name || "", fs: sofa.fs,
        nMeasurements: sofa.nMeasurements, nReceivers: sofa.nReceivers, irLen: sofa.irLen,
        ir: ashPackTA(sofa.irFlat), pos: ashPackTA(sofa.sourcePositions),
        delays: ashPackTA(sofa.delays), delayShape: sofa.delayShape ? Array.from(sofa.delayShape) : null,
        pre: !!sofa.ashPreprocessed
      };
    }
    function ashDeserializeSofa(e) {
      if (!e || e.kind !== "sofa" || !e.ir) return null;
      const irFlat = ashUnpackTA(e.ir);
      if (!irFlat) return null;
      return {
        name: e.name || "", fs: e.fs, nMeasurements: e.nMeasurements,
        nReceivers: e.nReceivers, irLen: e.irLen, irFlat,
        sourcePositions: ashUnpackTA(e.pos), delays: ashUnpackTA(e.delays),
        delayShape: e.delayShape || null, ashPreprocessed: !!e.pre
      };
    }
    async function ashParsedSofaGet(key) { return ashDeserializeSofa(await ashParsedGet(key)); }
    function ashParsedSofaPut(key, sofa) {
      const e = ashSerializeSofa(sofa);
      if (e) ashParsedPut(key, e).catch(() => {});
    }
    function ashSerializeRoom(r) {
      if (!r || !r.fourCh) return null;
      return {
        v: 1, kind: "roomnpy", fs: r.fs, numFrames: r.numFrames,
        four: r.fourCh.map(ashPackTA),
        sec: (r.sectors || []).map((p) => (p ? [ashPackTA(p[0]), ashPackTA(p[1])] : null))
      };
    }
    function ashDeserializeRoom(e) {
      if (!e || e.kind !== "roomnpy" || !Array.isArray(e.four)) return null;
      const fourCh = e.four.map(ashUnpackTA);
      if (!fourCh.length || fourCh.some((c) => !c)) return null;
      return {
        fs: e.fs, numFrames: e.numFrames, fourCh,
        sectors: (e.sec || []).map((p) => (p ? [ashUnpackTA(p[0]), ashUnpackTA(p[1])] : p))
      };
    }
    async function ashParsedRoomGet(key) { return ashDeserializeRoom(await ashParsedGet(key)); }
    function ashParsedRoomPut(key, r) {
      const e = ashSerializeRoom(r);
      if (e) ashParsedPut(key, e).catch(() => {});
    }

    // Idle-memory lifecycle for listener/room IRs: the parsed IDB cache (or
    // the persisted user-SOFA blob) makes the big Float32Array re-derivable,
    // so it does not need to stay resident between generations. Only
    // sofas with a known reload source are ever released.
    function sofaIrReloadable(sofa) {
      if (!sofa || !sofa.irFlat) return false;
      if (sofa.ashParsedKey) return true;
      return String(sofa.loadedListenerKey || "").startsWith("user|");
    }
    function releaseSofaIr(sofa) {
      if (sofaIrReloadable(sofa)) sofa.irFlat = null;
    }
    async function ensureSofaIrLoaded(sofa) {
      if (!sofa || sofa.irFlat) return sofa;
      try {
        if (sofa.ashParsedKey) {
          const got = await ashParsedSofaGet(sofa.ashParsedKey);
          if (got) {
            sofa.irFlat = got.irFlat;
            if (!sofa.sourcePositions && got.sourcePositions) sofa.sourcePositions = got.sourcePositions;
            return sofa;
          }
        }
      } catch (_) {}
      try {
        const rec = typeof persistIdbGet === "function" ? await persistIdbGet("files", "userSofa") : null;
        const file = rec?.files?.[0];
        if (file && sofa.name && file.name === sofa.name) {
          const reparsed = await parseSofaArrayBuffer(await file.blob.arrayBuffer(), file.name);
          sofa.irFlat = reparsed.irFlat;
          if (!sofa.sourcePositions && reparsed.sourcePositions) sofa.sourcePositions = reparsed.sourcePositions;
          return sofa;
        }
      } catch (_) {}
      try {
        const lt = typeof document !== "undefined" ? document.getElementById("ashListenerTypeSelect")?.value : null;
        if (sofa === ashState.loadedListenerSofa && typeof fetchSelectedListenerSofa === "function" && lt !== "user_sofa") {
          await fetchSelectedListenerSofa();
          if (ashState.loadedListenerSofa?.irFlat) return ashState.loadedListenerSofa;
        }
      } catch (_) {}
      return sofa;
    }

    // Room-sector lifecycle (same pattern as listener IR): NPY room sectors
    // (~6 MiB as Float64) are only needed during synthesis staging and are
    // re-derivable from the parsed room cache.
    async function ensureRoomSectorsLoaded(roomIr) {
      if (!roomIr || roomIr.sectors) return roomIr;
      try {
        if (roomIr.ashParsedKey) {
          const got = await ashParsedRoomGet(roomIr.ashParsedKey);
          if (got) {
            roomIr.sectors = got.sectors || null;
            if (!roomIr.channels && got.fourCh) roomIr.channels = got.fourCh;
          }
        }
      } catch (_) {}
      return roomIr;
    }
    function releaseRoomSectors(roomIr) {
      if (roomIr && roomIr.sectors && roomIr.ashParsedKey) roomIr.sectors = null;
    }

    // Single fetch path for all ASH datasets: IndexedDB cache (pinned URLs are
    // immutable), then direct, then configured CORS proxies. Throws on failure
    // so synthesis fails closed instead of silently dropping a dataset.
    const ashFetchInflight = new Map();
    async function fetchAshArrayBuffer(url, opts = {}) {
      // Dedupe concurrent fetches (startup auto-load vs Generate) so a cold
      // dataset downloads once, not twice in parallel.
      const key = opts.cache === false ? `${url}|nocache` : url;
      const pending = ashFetchInflight.get(key);
      if (pending) return pending;
      const p = fetchAshArrayBufferUncached(url, opts);
      ashFetchInflight.set(key, p);
      try { return await p; } finally { if (ashFetchInflight.get(key) === p) ashFetchInflight.delete(key); }
    }

    async function fetchAshArrayBufferUncached(url, opts = {}) {
      const useCache = opts.cache !== false;
      if (useCache) {
        const hit = await ashCacheGet(url);
        if (hit) return { buf: hit, viaProxy: false, fromCache: true };
      }
      let lastErr = null;
      try {
        const res = await fetch(url);
        if (res.ok) {
          const buf = await res.arrayBuffer();
          // Cache write off the critical path: a slow IDB put of a large
          // dataset must not stall the fetch/synthesis that needs the bytes.
          if (useCache) ashCachePut(url, buf).catch(() => {});
          return { buf, viaProxy: false, fromCache: false };
        }
        lastErr = new Error(`HTTP ${res.status} fetching ${url}`);
      } catch (e) { lastErr = e; }
      for (const tpl of ashProxyTemplates()) {
        const purl = tpl.includes("{url}") ? tpl.split("{url}").join(encodeURIComponent(url)) : tpl + encodeURIComponent(url);
        try {
          const res = await fetch(purl);
          if (res.ok) {
            const buf = await res.arrayBuffer();
            if (useCache) ashCachePut(url, buf).catch(() => {});
            return { buf, viaProxy: true, fromCache: false };
          }
          lastErr = new Error(`HTTP ${res.status} via proxy for ${url}`);
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error(`ASH fetch failed: ${url}`);
    }

    const ASH_CURATED_SPACES = (typeof ASH_BUILTIN_SPACES !== "undefined" && Array.isArray(ASH_BUILTIN_SPACES))
      ? ASH_BUILTIN_SPACES
      : [{ id: "AS-148", code: "AS-148", name: "Anechoic Chamber - AS-148", category: "anechoic", col1: "Anechoic", col2: "", rt60: 0.0, fCrossover: 0, orderCrossover: 9, fadeStart: 0, lowRt60: true, path: null }];

    function buildDatasetsFromTuples(tupleMap) {
      const expand = (groups) => (groups || []).map((g) => ({
        id: g.id,
        name: g.name,
        listeners: (g.items || []).map((it) => ({
          id: it[0],
          name: it[1],
          url: it[2] || "",
          urlAlt: it[3] || "",
          npyPath: it[4] || "",
          flipPolarity: Boolean(it[5])
        }))
      }));
      return {
        dummy: expand(tupleMap?.dummy),
        human: expand(tupleMap?.human)
      };
    }

    const ASH_CURATED_DATASETS = (typeof ASH_BUILTIN_DATASET_TUPLES !== "undefined")
      ? buildDatasetsFromTuples(ASH_BUILTIN_DATASET_TUPLES)
      : { dummy: [], human: [] };

    const ASH_NPY_BY_SHORT = (() => {
      const map = new Map();
      for (const grp of [...ASH_CURATED_DATASETS.dummy, ...ASH_CURATED_DATASETS.human]) {
        for (const l of grp.listeners) {
          if (l.npyPath) map.set(l.id, l.npyPath);
        }
      }
      return map;
    })();

    const ashState = {
      catalogLoaded: false,
      catalogLoading: false,
      catalogPromise: null,
      metadata: null,
      treeFiles: [],
      spaces: [...ASH_CURATED_SPACES],
      datasets: ASH_CURATED_DATASETS,
      listenersByDataset: {},
      roomTargets: [],
      lfResponses: [],
      loadedRoomIr: null, // { id, name, fs, rt60, channels: [Float64Array...] }
      loadedListenerSofa: null, // { name, fs, irs, sourcePositions, nMeasurements, irLen }
      h5ReadyPromise: null,
      h5RefCount: 0,
      h5ScriptEl: null,
      npyCache: new Map(), // ASH EQ-FIR / LF-BRIR .npy matrices by repo path
      userRoomTargetFir: null, // Float64Array from user .npy upload (upstream user room targets)
      userSubChs: null // [L,R] Float64Arrays from user .npy upload (upstream AS-import sub responses)
    };

    function classifySpaceCategory(name, col1 = "", col2 = "") {
      const n = String(name || "").toLowerCase();
      const c1 = String(col1 || "").toLowerCase();
      const c2 = String(col2 || "").toLowerCase();
      if (n.includes("anechoic") || c1.includes("anechoic")) return "anechoic";
      if (n.includes("studio") || n.includes("control") || n.includes("broadcast")) return "studio";
      if (n.includes("listening") || n.includes("living") || n.includes("small") || n.includes("treated") || n.includes("bedroom") || n.includes("tatami") || n.includes("car interior")) return "listening";
      if (n.includes("lab") || n.includes("booth")) return "lab";
      if (n.includes("hall") || n.includes("auditorium") || n.includes("opera") || n.includes("theatre") || n.includes("theater") || n.includes("church") || n.includes("cathedral") || n.includes("chapel") || n.includes("atrium") || n.includes("foyer") || n.includes("concert") || n.includes("symphony") || n.includes("large")) return "hall";
      if (n.includes("conference") || n.includes("seminar") || n.includes("office") || n.includes("meeting") || n.includes("lecture") || n.includes("classroom") || n.includes("school")) return "office";
      if (c2.includes("outdoor") || n.includes("outdoor") || n.includes("forest") || n.includes("courtyard") || n.includes("tennis") || n.includes("park") || n.includes("street")) return "outdoor";
      return "other";
    }

    function parseCsvRows(csvText) {
      const text = String(csvText || "").replace(/^\uFEFF/, "");
      const rows = [];
      let row = [];
      let field = "";
      let inQuotes = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') {
              field += '"';
              i++;
            } else {
              inQuotes = false;
            }
          } else {
            field += ch;
          }
        } else {
          if (ch === '"') {
            inQuotes = true;
          } else if (ch === ",") {
            row.push(field);
            field = "";
          } else if (ch === "\r") {
            if (text[i + 1] === "\n") i++;
            row.push(field);
            if (row.some((c) => c.length > 0)) rows.push(row);
            row = [];
            field = "";
          } else if (ch === "\n") {
            row.push(field);
            if (row.some((c) => c.length > 0)) rows.push(row);
            row = [];
            field = "";
          } else {
            field += ch;
          }
        }
      }
      if (field.length > 0 || row.length > 0) {
        row.push(field);
        if (row.some((c) => c.length > 0)) rows.push(row);
      }
      if (rows.length < 2) return [];
      const headers = rows[0].map((h) => h.trim());
      return rows.slice(1).map((cols) => {
        const obj = {};
        for (let c = 0; c < headers.length; c++) {
          obj[headers[c]] = (cols[c] ?? "").trim();
        }
        return obj;
      });
    }

    function npyHrirToSofaData(npy, fileName) {
      // Expected ASH-Toolset HRIR NPY shape: [1, 25, 72, 2, 256] (elev -60..60 step 5, azim 0..355 step 5)
      const s = npy.shape;
      const nElev = s.length === 5 ? s[1] : s[0];
      const nAzim = s.length === 5 ? s[2] : s[1];
      const nRec = s.length === 5 ? s[3] : s[2];
      const irLen = s.length === 5 ? s[4] : s[3];
      const M = nElev * nAzim;
      const sourcePositions = new Float64Array(M * 3);
      const elevStep = nElev > 1 ? 120 / (nElev - 1) : 5;
      const azimStep = nAzim > 0 ? 360 / nAzim : 5;
      let idx = 0;
      for (let e = 0; e < nElev; e++) {
        const el = -60 + e * elevStep;
        for (let a = 0; a < nAzim; a++) {
          const az = a * azimStep;
          sourcePositions[idx * 3] = az;
          sourcePositions[idx * 3 + 1] = el;
          sourcePositions[idx * 3 + 2] = 1.0;
          idx++;
        }
      }
      return {
        name: fileName,
        fs: 44100,
        nMeasurements: M,
        nReceivers: nRec,
        irLen,
        // Workers consume f32 anyway; storing Float64 here would double
        // the resident listener IR for the page lifetime.
        irFlat: npy.values instanceof Float32Array ? npy.values : Float32Array.from(npy.values),
        sourcePositions,
        delays: null,
        delayShape: null,
        // Repo-built HRIR datasets (data/interim/hrir/...) are upstream
        // sofa_workflow outputs: diffuse-field EQ + LF suppression already
        // baked in. Synthesis must not apply them a second time.
        ashPreprocessed: true
      };
    }

    function npyRoomToFourCh(npy) {
      // Expected ASH-Toolset reverberation NPY shape: [1, 7, 2, N] at 44100 Hz.
      // Upstream brir_generation maps each output azimuth to a reverb sector:
      // az<15 or az>345 -> 0, az<60 -> 1, az<120 -> 2, az<180 -> 3,
      // az<=240 -> 4, az<=300 -> 5, else 6 (5-sector variant analogous).
      // For the +-30 deg stereo pair: left (+30) -> sector 1, right (-30) -> 0.
      const s = npy.shape;
      const nSrc = s.length === 4 ? s[1] : (s.length === 3 ? s[0] : 1);
      const nCh = s.length === 4 ? s[2] : (s.length === 3 ? s[1] : 2);
      const N = s[s.length - 1];
      const vals = npy.values;
      const extract = (srcIdx, chIdx) => {
        const sClamped = Math.min(srcIdx, nSrc - 1);
        const cClamped = Math.min(chIdx, nCh - 1);
        const offset = (sClamped * nCh + cClamped) * N;
        // Float32 storage (same rationale as listener IR above): synthesis
        // casts sectors/fourCh to Float32Array(nFft) immediately, so f64
        // residency would only double room-sector heap for the page lifetime.
        const out = new Float32Array(N);
        for (let i = 0; i < N; i++) out[i] = Number(vals[offset + i]) || 0;
        return out;
      };
      const pickIdx = (azDeg) => {
        const az = ((azDeg % 360) + 360) % 360;
        if (nSrc === 7) {
          if (az < 15 || az > 345) return 0;
          if (az < 60) return 1;
          if (az < 120) return 2;
          if (az < 180) return 3;
          if (az <= 240) return 4;
          if (az <= 300) return 5;
          return 6;
        }
        if (nSrc === 5) {
          if (az < 15 || az > 345) return 0;
          if (az < 120) return 1;
          if (az < 180) return 2;
          if (az <= 240) return 3;
          return 4;
        }
        const nearest = Math.max(1, 360 / Math.max(1, nSrc));
        let a = Math.round(az / nearest) * nearest;
        if (a >= 360) a = 0;
        return Math.min(nSrc - 1, Math.floor(a / nearest));
      };
      const li = pickIdx(30), ri = pickIdx(-30);
      const sectors = [];
      for (let si = 0; si < nSrc; si++) sectors.push([extract(si, 0), extract(si, Math.min(1, nCh - 1))]);
      return {
        fs: 44100,
        numFrames: N,
        fourCh: [extract(li, 0), extract(li, 1), extract(ri, 0), extract(ri, 1)],
        sectors,
        sectorPickIdx: pickIdx
      };
    }

    // Upstream reverb-sector index for an azimuth (see npyRoomToFourCh).
    function ashRoomSectorIdx(azDeg, nSrc) {
      const az = ((azDeg % 360) + 360) % 360;
      if (nSrc === 7) {
        if (az < 15 || az > 345) return 0;
        if (az < 60) return 1;
        if (az < 120) return 2;
        if (az < 180) return 3;
        if (az <= 240) return 4;
        if (az <= 300) return 5;
        return 6;
      }
      if (nSrc === 5) {
        if (az < 15 || az > 345) return 0;
        if (az < 120) return 1;
        if (az < 180) return 2;
        if (az <= 240) return 3;
        return 4;
      }
      const nearest = Math.max(1, Math.trunc(360 / Math.max(1, nSrc)));
      let a = roundHalfEven(az / nearest) * nearest;
      if (a >= 360) a = 0;
      return Math.min(nSrc - 1, Math.floor(a / nearest));
    }

    async function ensureH5WasmLoaded() {
      if (window.h5wasm && window.h5wasm.ready) {
        await window.h5wasm.ready;
        return window.h5wasm;
      }
      if (ashState.h5ReadyPromise) return await ashState.h5ReadyPromise;

      ashState.h5ReadyPromise = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = "https://cdn.jsdelivr.net/npm/h5wasm@0.10.3/dist/iife/h5wasm.min.js";
        s.async = true;
        s.onload = async () => {
          try {
            if (window.h5wasm && window.h5wasm.ready) {
              await window.h5wasm.ready;
              resolve(window.h5wasm);
            } else {
              reject(new Error("h5wasm failed to initialize."));
            }
          } catch (err) {
            reject(err);
          }
        };
        s.onerror = () => reject(new Error("Failed to load h5wasm WebAssembly SOFA parser from CDN."));
        ashState.h5ScriptEl = s;
        document.head.appendChild(s);
      });
      return await ashState.h5ReadyPromise;
    }

    // h5wasm is a one-shot parser (~30 MiB of MEMFS + code + script source
    // in heap snapshots) that repeat catalog loads no longer need thanks to
    // the parsed IDB cache. Refcount parses and tear the instance down at
    // zero so it becomes GC-eligible; the next parse reloads it on demand.
    function teardownH5Wasm() {
      ashState.h5ReadyPromise = null;
      try { delete window.h5wasm; } catch (_) {}
      try { if (typeof window !== "undefined" && window.h5wasm) window.h5wasm = undefined; } catch (_) {}
      try { ashState.h5ScriptEl?.remove(); } catch (_) {}
      ashState.h5ScriptEl = null;
    }
    async function parseSofaArrayBuffer(arrayBuffer, fileName = "file.sofa") {
      ashState.h5RefCount = (ashState.h5RefCount || 0) + 1;
      try {
        return await parseSofaArrayBufferInner(arrayBuffer, fileName);
      } finally {
        ashState.h5RefCount = Math.max(0, (ashState.h5RefCount || 1) - 1);
        if (!ashState.h5RefCount) teardownH5Wasm();
      }
    }

    async function parseSofaArrayBufferInner(arrayBuffer, fileName = "file.sofa") {
      const h5 = await ensureH5WasmLoaded();
      const tmpName = `sofa_${Date.now()}_${Math.random().toString(36).slice(2)}.sofa`;
      h5.FS.writeFile(tmpName, new Uint8Array(arrayBuffer));
      let f = null;
      try {
        f = new h5.File(tmpName, "r");
        const irDs = f.get("Data.IR");
        if (!irDs) throw new Error("Missing Data.IR dataset in SOFA file.");
        const irShape = irDs.shape; // Typically [M, R, N]
        // Store as Float32 (workers consume f32; halves resident IR vs
        // the Float64Array h5wasm returns for float64 datasets).
        const irFlat = irDs.value instanceof Float32Array ? irDs.value : Float32Array.from(irDs.value);

        let fs = 48000;
        const srDs = f.get("Data.SamplingRate");
        if (srDs && srDs.value && srDs.value.length > 0) {
          fs = Number(srDs.value[0]) || 48000;
        }

        let sourcePositions = null;
        let posType = "spherical";
        let posUnits = "degree";
        const spDs = f.get("SourcePosition");
        if (spDs && spDs.value) {
          sourcePositions = spDs.value;
          try {
            const decodeAttr = (v) => {
              if (v == null) return "";
              if (typeof v === "string") return v;
              if (ArrayBuffer.isView(v) || Array.isArray(v)) return new TextDecoder().decode(new Uint8Array(v)).replace(/\0.*$/, "");
              return String(v);
            };
            const tRaw = spDs.attrs?.["Type"]?.value ?? spDs.attrs?.["Type"];
            const uRaw = spDs.attrs?.["Units"]?.value ?? spDs.attrs?.["Units"];
            const tStr = decodeAttr(tRaw).toLowerCase();
            if (tStr) posType = tStr;
            const uStr = decodeAttr(uRaw).toLowerCase();
            if (uStr) posUnits = uStr;
          } catch (_) {}
        }

        let delays = null;
        let delayShape = null;
        try {
          const dDs = f.get("Data.Delay");
          if (dDs && dDs.value) {
            delays = dDs.value;
            delayShape = dDs.shape;
          }
        } catch (_) {}

        const M = irShape[0] || 1;
        const R = irShape[1] || 2;
        const N = irShape[2] || Math.floor(irFlat.length / (M * R));

        // Upstream sofa_normalise_source_positions: spherical, degrees,
        // azimuth 0..360, elevation clipped to -90..90.
        if (sourcePositions && sourcePositions.length >= M * 3) {
          sourcePositions = sofaNormaliseSourcePositionsAsh(sourcePositions, posType, posUnits, M);
        }

        return {
          name: fileName,
          fs,
          nMeasurements: M,
          nReceivers: R,
          irLen: N,
          irFlat,
          sourcePositions,
          // Upstream readers return Data.IR raw; Data.Delay is not applied by
          // sofa_dataset_transform. Kept for metadata/debug only.
          delays,
          delayShape
        };
      } finally {
        try { if (f) f.close(); } catch (_) {}
        try { h5.FS.unlink(tmpName); } catch (_) {}
      }
    }

    // Python round() semantics (ties to even), used by upstream index math.
    function roundHalfEven(x) {
      const f = Math.floor(x);
      const diff = x - f;
      if (diff > 0.5) return f + 1;
      if (diff < 0.5) return f;
      return f % 2 === 0 ? f : f + 1;
    }

    // Upstream hrir_processing.sofa_normalise_source_positions: cartesian ->
    // spherical, radians -> degrees, azimuth to 0..360, elevation clip -90..90.
    function sofaNormaliseSourcePositionsAsh(positions, posType, posUnits, mCount) {
      const out = new Float64Array(mCount * 3);
      const isCart = String(posType || "").toLowerCase().includes("cartesian");
      const isRad = String(posUnits || "").toLowerCase().includes("rad");
      for (let m = 0; m < mCount; m++) {
        let az = Number(positions[m * 3]) || 0;
        let el = Number(positions[m * 3 + 1]) || 0;
        let r = Number(positions[m * 3 + 2]) || 0;
        if (isCart) {
          const x = az, y = el, z = r;
          r = Math.hypot(x, y, z);
          az = (Math.atan2(y, x) * 180) / Math.PI;
          el = (Math.asin(Math.max(-1, Math.min(1, r > 0 ? z / r : 0))) * 180) / Math.PI;
        } else if (isRad) {
          az = (az * 180) / Math.PI;
          el = (el * 180) / Math.PI;
        }
        az = ((az % 360) + 360) % 360;
        if (Math.abs(az - 360) < 1e-9) az = 0;
        el = Math.max(-90, Math.min(90, el));
        out[m * 3] = az; out[m * 3 + 1] = el; out[m * 3 + 2] = r;
      }
      return out;
    }

    // Upstream direction-fix values (target-side transforms), parsed from the
    // UI select values. Returns null for "none".
    function ashDirFixFromUi(uiValue) {
      switch (uiValue) {
        case "flip_azimuth": return "flip_azimuth";
        case "front_back": return "front_back";
        case "back_cw_start": return "back_cw_start";
        case "left_start": return "left_start";
        case "right_start": return "right_start";
        case "invert_elevation": return "invert_elevation";
        case "offset_5": return { kind: "offset", az: 5 };
        case "offset_m5": return { kind: "offset", az: -5 };
        case "offset_10": return { kind: "offset", az: 10 };
        case "offset_m10": return { kind: "offset", az: -10 };
        case "elevation_offset_5": return { kind: "elevation_offset", el: 5 };
        case "elevation_offset_m5": return { kind: "elevation_offset", el: -5 };
        case "elevation_offset_10": return { kind: "elevation_offset", el: 10 };
        case "elevation_offset_m10": return { kind: "elevation_offset", el: -10 };
        default: return null;
      }
    }

    // Upstream hrir_processing.sofa_find_nearest_direction: direction fix is
    // applied to the TARGET angles, distance is plain Euclidean in (az, el)
    // degrees with NO azimuth wrap handling (upstream quirk, kept).
    function sofaFindNearestDirectionAsh(positions, nMeasurements, targetAzimuth, targetElevation, fixValue) {
      let tAz = targetAzimuth;
      let tEl = targetElevation;
      if (fixValue != null) {
        if (typeof fixValue === "string") {
          if (fixValue === "flip_azimuth") tAz = ((-tAz) % 360 + 360) % 360;
          else if (fixValue === "front_back") tAz = (tAz + 180) % 360;
          else if (fixValue === "left_start") tAz = (tAz + 90) % 360;
          else if (fixValue === "right_start") tAz = (((tAz - 90) % 360) + 360) % 360;
          else if (fixValue === "invert_elevation") tEl = -tEl;
          else if (fixValue === "back_cw_start") {
            tAz = (tAz + 180) % 360;
            tAz = ((-tAz) % 360 + 360) % 360;
          }
        } else if (fixValue.kind === "offset") {
          tAz = (((tAz + fixValue.az) % 360) + 360) % 360;
        } else if (fixValue.kind === "elevation_offset") {
          tEl = tEl + fixValue.el;
        }
        tEl = Math.max(-90, Math.min(90, tEl));
      }
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < nMeasurements; i++) {
        const dAz = (Number(positions[i * 3]) || 0) - tAz;
        const dEl = (Number(positions[i * 3 + 1]) || 0) - tEl;
        const dist = Math.sqrt(dEl * dEl + dAz * dAz);
        if (dist < bestDist) { bestDist = dist; bestIdx = i; }
      }
      return bestIdx;
    }

    // Upstream generate_rounded_directions_from_indices (spatial_res 0: 5 deg).
    function roundedDirectionsFromIndicesAsh(nearestIndices, positions) {
      const out = [];
      for (const idxRaw of nearestIndices) {
        const idx = Math.trunc(idxRaw);
        if (idx < 0) continue;
        const az = Number(positions[idx * 3]) || 0;
        const el = Number(positions[idx * 3 + 1]) || 0;
        let azR = 5 * roundHalfEven(az / 5);
        azR = ((azR % 360) + 360) % 360;
        const elR = 5 * roundHalfEven(el / 5);
        out.push([Math.trunc(azR), Math.trunc(elR)]);
      }
      return out;
    }

    async function fetchAshCatalog(force = false) {
      if (ashState.catalogLoaded && !force) return;
      if (ashState.catalogPromise && !force) return await ashState.catalogPromise;

      const badge = document.getElementById("ashSyncBadge");
      badge.textContent = "Syncing ShanonPearce/ASH-Toolset CSV catalogs...";

      ashState.catalogPromise = (async () => {
        try {
          const catOpts = { cache: !force };
          const [metaRes, reverbRes, hrirRes] = await Promise.allSettled([
            fetchAshArrayBuffer(`${ASH_GITHUB_RAW_BASE}metadata.json`, catOpts),
            fetchAshArrayBuffer(ASH_REVERB_META_URL, catOpts),
            fetchAshArrayBuffer(ASH_HRIR_META_URL, catOpts)
          ]);
          const dec = (r) => new TextDecoder().decode(r.value.buf);

          if (metaRes.status === "fulfilled") {
            try { ashState.metadata = JSON.parse(dec(metaRes)); } catch (_) {}
          }

          let spaces = [...ASH_CURATED_SPACES];
          if (reverbRes.status === "fulfilled") {
            const rows = parseCsvRows(dec(reverbRes));
            if (rows.length > 0) {
              spaces = rows
                .filter((r) => r.id)
                .map((r) => {
                  const ghub = r.ghub_link || "";
                  const path = ashRepoRelPath(ghub) || null;
                  const col1 = r.collection_1 || "";
                  const col2 = r.collection_2 || "";
                  const isAnechoic = r.id === "AS-148" || col1.toLowerCase() === "anechoic";
                  return {
                    id: r.id,
                    code: r.id,
                    name: r.name_gui || r.id,
                    category: classifySpaceCategory(r.name_gui, col1, col2),
                    col1,
                    col2,
                    rt60: Math.round((Number(r.meas_rt60) || 0)) / 1000.0,
                    // Upstream Auto mode uses the CSV f_crossover verbatim; 0 disables
                    // sub integration (0 < MIN_FILT_FREQ). Never invent a fallback.
                    fCrossover: parseInt(r.f_crossover, 10) || 0,
                    orderCrossover: parseInt(r.order_crossover, 10) || 9,
                    fadeStart: Number(r.fade_start) || 0,
                    lowRt60: (r.low_rt60 || "").toLowerCase() === "yes",
                    path: isAnechoic ? null : path
                  };
                })
                .sort((a, b) => a.id.localeCompare(b.id));
            }
          }
          ashState.spaces = spaces;

          let datasets = ASH_CURATED_DATASETS;
          if (hrirRes.status === "fulfilled") {
            const rows = parseCsvRows(dec(hrirRes));
            if (rows.length > 0) {
              const dummyMap = new Map();
              const humanMap = new Map();
              for (const r of rows) {
                const ds = r.dataset || "Other";
                const rawUrl = r.url || "";
                const url = rawUrl.startsWith("N/A") ? "" : rawUrl;
                const rawAlt = r.url_alternative || "";
                const urlAlt = rawAlt.includes("drive.google.com") ? "" : rawAlt;
                const shortId = r.name_short || r.name_gui || r.id;
                const item = {
                  id: shortId,
                  name: r.name_gui || shortId,
                  url,
                  urlAlt,
                  npyPath: ASH_NPY_BY_SHORT.get(shortId) || "",
                  flipPolarity: (r.flip_polarity || "").toLowerCase() === "yes"
                };
                const target = (r.hrtf_type || "").toLowerCase().includes("human") ? humanMap : dummyMap;
                if (!target.has(ds)) target.set(ds, []);
                target.get(ds).push(item);
              }
              const toList = (m) => Array.from(m.entries()).map(([id, listeners]) => ({
                id,
                name: `${id} (${listeners.length})`,
                listeners
              }));
              datasets = { dummy: toList(dummyMap), human: toList(humanMap) };
            }
          }
          ashState.datasets = datasets;
          ashState.catalogLoaded = true;
          populateAshSpaceSelect();
          populateAshDatasetSelect();

          const totalListeners = datasets.dummy.reduce((s, d) => s + d.listeners.length, 0) + datasets.human.reduce((s, d) => s + d.listeners.length, 0);
          const ver = ashState.metadata?.version ? `v${ashState.metadata.version}` : "latest";
          badge.textContent = `Synced ASH-Toolset ${ver} (${ashState.spaces.length} spaces, ${totalListeners} SOFA/HRIRs)`;
          showToast(`Catalog synced (${ashState.spaces.length} rooms, ${totalListeners} listeners).`, "success");
        } catch (err) {
          console.warn("ASH catalog fetch error:", err);
          ashState.spaces = [...ASH_CURATED_SPACES];
          ashState.datasets = ASH_CURATED_DATASETS;
          ashState.catalogLoaded = true;
          populateAshSpaceSelect();
          populateAshDatasetSelect();
          const totalListeners = ASH_CURATED_DATASETS.dummy.reduce((s, d) => s + d.listeners.length, 0) + ASH_CURATED_DATASETS.human.reduce((s, d) => s + d.listeners.length, 0);
          badge.textContent = `Saved catalog (v4.2.2): ${ashState.spaces.length} spaces, ${totalListeners} listeners`;
        } finally {
          ashState.catalogPromise = null;
        }
      })();
      return await ashState.catalogPromise;
    }

    function populateAshSpaceSelect() {
      const cat = document.getElementById("ashSpaceCategorySelect").value;
      const sel = document.getElementById("ashSpaceSelect");
      const prev = sel.value;
      const filtered = ashState.spaces.filter((sp) => {
        if (cat === "all") return true;
        if (cat.startsWith("col:")) {
          const want = cat.slice(4);
          return sp.col1 === want || sp.col2 === want;
        }
        return sp.category === cat;
      });
      sel.innerHTML = filtered.map((sp) => `<option value="${sp.id}">${sp.id} — ${String(sp.name).replace(/\s*-\s*AS-\d+\s*$/, "")}${sp.rt60 > 0 ? ` (RT60 ~${sp.rt60.toFixed(2)}s)` : ""}</option>`).join("");
      // No valid previous selection -> upstream GUI default (first CSV space).
      if (filtered.some((sp) => sp.id === prev)) sel.value = prev;
      else if (filtered.length) sel.value = filtered[0].id;
    }

    function populateAshDatasetSelect() {
      const lType = document.getElementById("ashListenerTypeSelect").value;
      const dsWrap = document.getElementById("ashDatasetWrap");
      const lWrap = document.getElementById("ashListenerSelectWrap");
      const uWrap = document.getElementById("ashUserSofaWrap");

      if (lType === "user_sofa") {
        dsWrap.classList.add("hidden");
        lWrap.classList.add("hidden");
        uWrap.classList.remove("hidden");
        return;
      }

      dsWrap.classList.remove("hidden");
      lWrap.classList.remove("hidden");
      uWrap.classList.add("hidden");

      const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const dsSel = document.getElementById("ashDatasetSelect");
      const prev = dsSel.value;
      dsSel.innerHTML = list.map((d) => `<option value="${d.id}">${d.name}</option>`).join("");
      if (list.some((d) => d.id === prev)) dsSel.value = prev;
      // Upstream GUI default listener lives in the MMHR dataset (dummy heads).
      else if (lType === "dummy" && list.some((d) => d.id === "MMHR")) dsSel.value = "MMHR";
      populateAshListenerSelect();
    }

    function populateAshListenerSelect() {
      const lType = document.getElementById("ashListenerTypeSelect").value;
      if (lType === "user_sofa") return;
      const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const dsId = document.getElementById("ashDatasetSelect").value;
      const ds = list.find((d) => d.id === dsId) || list[0];
      const lSel = document.getElementById("ashListenerSelect");
      if (!ds || !ds.listeners?.length) {
        lSel.innerHTML = `<option value="">No listeners in dataset</option>`;
        return;
      }
      const prevIdx = lSel.value;
      lSel.innerHTML = ds.listeners.map((l, idx) => `<option value="${idx}">${l.name}</option>`).join("");
      if (prevIdx !== "" && ds.listeners[Number(prevIdx)]) lSel.value = prevIdx;
      // Upstream GUI default listener (hrir_metadata.csv default=Yes row).
      else if (lType === "dummy" && ds.id === "MMHR") {
        const pref = ds.listeners.findIndex((l) => l.id === "MMHR-B&K-4128C");
        if (pref >= 0) lSel.value = String(pref);
      }
    }

    async function fetchSelectedRoomFile() {
      const spaceId = document.getElementById("ashSpaceSelect").value;
      const sp = ashState.spaces.find((s) => s.id === spaceId);
      const pill = document.getElementById("ashRoomStatusPill");

      // Upstream: Auto crossover = metadata f_crossover verbatim (0 disables sub
      // integration). Spaces with meas_rt60 = 0 (e.g. AS-148 Anechoic) skip the
      // reverberation integration entirely in generate_integrated_brir.
      if (document.getElementById("ashLfAutoCheck").checked) {
        const autoHz = sp ? (sp.fCrossover || 0) : 0;
        document.getElementById("ashLfXoverSlider").value = String(autoHz);
        document.getElementById("ashLfXoverVal").textContent = `${autoHz} Hz`;
      }

      if (!sp || !sp.path || !(sp.rt60 > 0)) {
        ashState.loadedRoomIr = { id: sp?.id || "AS-148", name: sp?.name || "Anechoic Chamber - AS-148", fs: 44100, rt60: sp?.rt60 || 0, channels: null };
        pill.textContent = !(sp?.rt60 > 0) ? "Anechoic (0.00s)" : "No room file";
        return;
      }

      if (sp.path) {
        const relPath = ashRepoRelPath(sp.path);
        const url = relPath.startsWith("http") ? relPath : `${ASH_GITHUB_RAW_BASE}${relPath}`;
        pill.textContent = "Fetching room...";
        try {
          {
            const lowerUrl = url.toLowerCase();
            if (lowerUrl.endsWith(".npy")) {
              const roomKey = `room|${encodeURI(url)}|v1`;
              let roomNpy = await ashParsedRoomGet(roomKey);
              if (!roomNpy) {
                const { buf } = await fetchAshArrayBuffer(encodeURI(url));
                roomNpy = npyRoomToFourCh(await parseNpyArrayBuffer(buf));
                ashParsedRoomPut(roomKey, roomNpy);
              }
              ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: roomNpy.fs, rt60: sp.rt60, channels: roomNpy.fourCh, isAshNpy: true, sectors: roomNpy.sectors || null, ashParsedKey: roomKey };
              stageAshSharedSources();
              pill.textContent = `ASH NPY (${roomNpy.numFrames} smp)`;
              showToast(`Fetched ASH-Toolset room: ${sp.name}`, "success");
              return;
            } else if (lowerUrl.endsWith(".sofa")) {
              const sofaKey = `roomsofa|${encodeURI(url)}|v1`;
              let sofa = await ashParsedSofaGet(sofaKey);
              if (!sofa) {
                const { buf } = await fetchAshArrayBuffer(encodeURI(url));
                sofa = await parseSofaArrayBuffer(buf, sp.name);
                ashParsedSofaPut(sofaKey, sofa);
              }
              sofa.ashParsedKey = sofaKey;
              ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: sofa.fs, rt60: sp.rt60, sofa };
              pill.textContent = `SOFA Room (${sofa.nMeasurements} pts)`;
              showToast(`Fetched room SOFA: ${sp.name}`, "success");
              return;
            } else if (lowerUrl.endsWith(".wav")) {
              const { buf } = await fetchAshArrayBuffer(encodeURI(url));
              const wav = await parseWavBuffer(buf);
              ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: wav.sampleRate, rt60: sp.rt60, channels: wav.fourCh };
              pill.textContent = `WAV Room (${wav.numFrames} smp)`;
              showToast(`Fetched room WAV: ${sp.name}`, "success");
              return;
            }
          }
        } catch (err) {
          console.warn("Room file fetch fallback to parametric room:", err);
        }
      }

      ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: 44100, rt60: sp.rt60 || 0, channels: null };
      pill.textContent = `Room Model (RT60 ${(sp.rt60 || 0.35).toFixed(2)}s)`;
    }

    async function fetchSelectedListenerSofa() {
      const lType = document.getElementById("ashListenerTypeSelect").value;
      if (lType === "user_sofa") return;
      const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const dsId = document.getElementById("ashDatasetSelect").value;
      const ds = list.find((d) => d.id === dsId) || list[0];
      const lIdx = parseInt(document.getElementById("ashListenerSelect").value, 10);
      const listener = ds?.listeners?.[lIdx];
      const pill = document.getElementById("ashListenerStatusPill");
      const metaBox = document.getElementById("ashSofaMetaBox");

      if (!listener) return;
      const candidates = [];
      // Canonical target is the upstream GUI-cold semantics: SOFA-built
      // datasets, except gdrive_url_high listeners which upstream always
      // takes from the precompiled repo NPY (no SOFA build).
      if (ASH_GDRIVE_HIGH_IDS.has(listener.id)) {
        if (listener.npyPath) candidates.push({ kind: "npy", url: `${ASH_GITHUB_RAW_BASE}${listener.npyPath}` });
      } else {
        if (listener.url) candidates.push({ kind: "sofa", url: listener.url });
        if (listener.urlAlt) candidates.push({ kind: "sofa", url: listener.urlAlt });
        if (listener.npyPath) candidates.push({ kind: "npy", url: `${ASH_GITHUB_RAW_BASE}${listener.npyPath}` });
      }

      if (candidates.length === 0) {
        pill.textContent = "External Dataset";
        metaBox.textContent = `${listener.name}: No direct SOFA/NPY URL — upload local .sofa or synthesize with analytical HATS model.`;
        ashState.loadedListenerSofa = null;
        return;
      }

      pill.textContent = "Fetching SOFA...";
      metaBox.textContent = `Downloading ${listener.name}...`;
      let lastErr = null;
      for (const cand of candidates) {
        try {
          // Parsed-dataset IDB hit: no network, no h5wasm load/parse. The
          // key includes the polarity flip (baked into the stored IR).
          const parsedKey = `listener|${encodeURI(cand.url)}|${cand.kind}|${listener.flipPolarity ? 1 : 0}|v1`;
          let sofa = await ashParsedSofaGet(parsedKey);
          const wasParsedHit = !!sofa;
          let viaProxy = false;
          let fromCache = false;
          if (sofa) {
            fromCache = true;
            if (listener.flipPolarity) sofa.catalogFlipApplied = true;
          } else {
            const fetched = await fetchAshArrayBuffer(encodeURI(cand.url));
            viaProxy = fetched.viaProxy;
            fromCache = fetched.fromCache;
            sofa = cand.kind === "npy"
              ? npyHrirToSofaData(await parseNpyArrayBuffer(fetched.buf), listener.name)
              : await parseSofaArrayBuffer(fetched.buf, listener.name);
            if (listener.flipPolarity && sofa.irFlat) {
              for (let i = 0; i < sofa.irFlat.length; i++) sofa.irFlat[i] = -sofa.irFlat[i];
              sofa.catalogFlipApplied = true;
            }
          }
          sofa.loadedViaProxy = viaProxy;
          sofa.loadedFromCache = fromCache;
          sofa.ashPreprocessed = cand.kind === "npy";
          sofa.loadedKind = cand.kind;
          sofa.loadedListenerKey = `${listener.id}|${cand.kind}`;
          sofa.ashParsedKey = parsedKey;
          ashState.loadedListenerSofa = sofa;
          stageAshSharedSources();
          const tag = cand.kind === "npy" ? "NPY" : "SOFA";
          pill.textContent = `${tag} Loaded (${sofa.irLen} smp)`;
          const prov = cand.kind === "npy"
            ? (ASH_GDRIVE_HIGH_IDS.has(listener.id) ? "precompiled NPY (gdrive-high)" : "precompiled NPY")
            : "SOFA build";
          metaBox.textContent = `${tag} Loaded: ${sofa.name} | ${sofa.nMeasurements} dirs × ${sofa.nReceivers} ears × ${sofa.irLen} smp @ ${sofa.fs} Hz | ${prov}${sofa.loadedViaProxy ? " via CORS proxy" : ""}${listener.flipPolarity ? " | polarity flipped" : ""}`;
          showToast(`Loaded listener: ${listener.name}`, "success");
          if (!wasParsedHit) ashParsedSofaPut(parsedKey, sofa);
          return;
        } catch (err) {
          lastErr = err;
        }
      }

      pill.textContent = "SOFA Fetch Failed";
      metaBox.textContent = `Could not fetch ${listener.name} (${lastErr?.message || "CORS/network"}). Generation is blocked — set a CORS proxy in Advanced Settings or upload the .sofa locally.`;
      ashState.loadedListenerSofa = null;
    }

    // =========================================================================
    // 1:1 ASH-TOOLSET DSP HELPERS (IFFT, FFT CONVOLUTION, OCTAVE SMOOTH, CEPSTRUM)
    // =========================================================================
    function hannWindowValue(m, k) {
      if (m <= 1) return 1.0;
      return 0.5 - 0.5 * Math.cos((2.0 * Math.PI * k) / (m - 1));
    }

    // ---- Spatial-resolution direction grids (upstream CN.SP... tables) ----
    // Process grid (variant 0): elev multiple of PR step, azim multiple of 5.
    function ashProcessElevs(spatialRes) {
      const out = [];
      if (spatialRes === 0) { for (let e = -60; e <= 60; e += 15) out.push(e); }
      else { for (let e = -60; e <= 60; e += 5) out.push(e); }
      return out;
    }
    // Post-processing grid (variant 1) — also the max_amp domain upstream.
    function ashPostGrid(spatialRes) {
      if (spatialRes === 2) {
        const elevs = [], azims = [];
        for (let e = -60; e <= 60; e += 5) elevs.push(e);
        for (let a = 0; a < 360; a += 5) azims.push(a);
        return { elevs, azims };
      }
      const azSet = new Set(ASH_POST_AZIMS_CIRC);
      for (let a = 0; a < 360; a += 15) azSet.add(a);
      const azims = [...azSet].sort((x, y) => x - y);
      if (spatialRes === 1) {
        // elev %15==0 within -45..45, plus ELEV_ANGLES_WAV_MED extras
        const es = new Set([-45, -30, -15, -10, -5, 0, 5, 10, 15, 30, 45]);
        return { elevs: [...es].sort((x, y) => x - y), azims };
      }
      return { elevs: [-30, -15, 0, 15, 30], azims };
    }

    // Upstream reverberation fade-out window (brir_generation.py): with
    // fade_start>0, unity then a 4000-sample Hann fade starting at
    // fade_start*0.95 ms; otherwise unity to 0.9*nFft then Hann to zero.
    function buildAshFadeWindow(nFft, fadeStartMs, fs) {
      const out = new Float64Array(nFft);
      const nFadeWinStart = Math.trunc((fadeStartMs * 0.95 / 1000.0) * fs);
      // At higher local sample rates the fade start can exceed the fixed
      // upstream FFT length; fall back to the no-fade-start window instead
      // of silencing the room (upstream 44.1 kHz never reaches this case).
      const noiseFade = fadeStartMs > 0 && nFadeWinStart < nFft;
      const rt60SnapStart = Math.trunc(nFft * 0.9);
      if (noiseFade) {
        for (let i = 0; i < Math.min(nFadeWinStart, nFft); i++) out[i] = 1.0;
        for (let j = 0; j < 4000; j++) {
          const idx = nFadeWinStart + j;
          if (idx < nFft) out[idx] = hannWindowValue(8000, 4000 + j);
        }
      } else {
        for (let i = 0; i < Math.min(rt60SnapStart, nFft); i++) out[i] = 1.0;
        const lSize = Math.abs(rt60SnapStart - nFft) * 2;
        for (let idx = rt60SnapStart; idx < nFft; idx++) {
          out[idx] = hannWindowValue(lSize, lSize / 2 + (idx - rt60SnapStart));
        }
      }
      return out;
    }

    // =========================================================================
    // UPSTREAM EQ / LF DATASET FETCHERS (room targets, driver-ear comp,
    // loudness comp, LF-extension BRIRs, headphone roll-off comp). Row indices
    // follow the upstream metadata CSVs exactly (headphone_comp rows are
    // indexed over ALL rows including hidden legacy ones, as upstream does).
    // =========================================================================
    const ASH_ROOM_TARGET_FIR_INDEX = {
      flat: 0, ash: 1, harman: 2, hats: 3, toole: 4, rtings: 5,
      ash_low: 6, harman_low: 7, hats_low: 8, toole_low: 9, rtings_low: 10,
      ash_flat_highs: 11, harman_flat_highs: 12, hats_flat_highs: 13, toole_flat_highs: 14, rtings_flat_highs: 15,
      audioadvice3: 16, audioadvice4: 17, audioadvice5: 18, nad: 19,
      harman4db: 20, harman6db: 21, harman8db: 22, stormlcr: 23, stormsurround: 24,
      audioadvice3fh: 25, audioadvice4fh: 26, audioadvice5fh: 27, nadfh: 28, stormlcrfh: 29, stormsurroundfh: 30
    };
    const ASH_HP_COMP_FIR_INDEX = { none: 0, ie: 1, oe: 2, one: 2, standard: 2, ffku: 3, ffavg: 4, oe37: 5, oe41: 6, rf: 7 };
    const ASH_ELF_FIR_INDEX = {
      none: 0, ash_ie: 1, ash_oe: 2, iso100_50: 3, iso100_75: 4, iso100: 5,
      iso80_50: 6, iso80_75: 7, iso80: 8, ash_ie_red: 9, ash_oe_v37: 10,
      mild: 6, moderate: 8, low: 3 // legacy local keys -> nearest upstream ELF entries
    };

    async function fetchAshNpyMatrix(relPath) {
      if (!ashState.npyCache) ashState.npyCache = new Map();
      if (!ashState.npyCache.has(relPath)) {
        const p = (async () => {
          const { buf } = await fetchAshArrayBuffer(`${ASH_GITHUB_RAW_BASE}${relPath}`);
          return parseNpyArrayBuffer(buf);
        })();
        // Never cache a rejected promise: a later retry must be able to succeed.
        p.catch(() => { if (ashState.npyCache.get(relPath) === p) ashState.npyCache.delete(relPath); });
        ashState.npyCache.set(relPath, p);
      }
      return ashState.npyCache.get(relPath);
    }

    // All ASH EQ/LF datasets are native 44.1 kHz and the whole synthesis runs
    // at 44.1 kHz (upstream CN.FS); no resampling here.
    function ashNpyMatrixRow(npyArr, rowIdx) {
      const rowLen = npyArr.shape[npyArr.shape.length - 1];
      const off = rowIdx * rowLen;
      const row = new Float64Array(rowLen);
      for (let i = 0; i < rowLen; i++) row[i] = Number(npyArr.values[off + i]) || 0;
      return row;
    }

    // Throws on fetch failure (fail-closed): upstream generation would error
    // on a missing dict entry, and silently dropping an EQ component changes
    // the sound. Returns null only for local-only keys with no upstream row
    // (bk1974/tilt1db legacy room targets, handled by biquads in js/ash-synthesis.js).
    function fetchAshEqFir(kind, key) {
      if (kind === "room" && key === "user") {
        if (!ashState.userRoomTargetFir) return Promise.reject(new Error("User room target .npy not uploaded."));
        return Promise.resolve(ashState.userRoomTargetFir);
      }
      return ashCachedRow(`${kind}|${key}`, () => fetchAshEqFirRow(kind, key));
    }

    // Parsed EQ rows, a few kB each (the full matrices are not kept).
    const ashRowCache = new Map();
    function ashCachedRow(id, load) {
      if (!ashRowCache.has(id)) {
        const p = load();
        p.catch(() => { if (ashRowCache.get(id) === p) ashRowCache.delete(id); });
        ashRowCache.set(id, p);
      }
      return ashRowCache.get(id);
    }

    async function fetchAshEqFirRow(kind, key) {
      if (kind === "room") {
        const idx = ASH_ROOM_TARGET_FIR_INDEX[key];
        if (idx === undefined) return null;
        const path = "data/interim/room_targets/room_targets_firs.npy";
        const m = await fetchAshNpyMatrix(path);
        const row = ashNpyMatrixRow(m, idx);
        try { ashState.npyCache?.delete(path); } catch (_) {} // row is a copy; don't pin the matrix
        return row;
      }
      if (kind === "pinna") {
        const idx = ASH_HP_COMP_FIR_INDEX[key];
        if (idx === undefined) throw new Error(`Unknown driver-to-ear key: ${key}`);
        const path = "data/interim/headphone_comp/headphone_ear_comp_dataset.npy";
        const m = await fetchAshNpyMatrix(path);
        const row = ashNpyMatrixRow(m, idx);
        try { ashState.npyCache?.delete(path); } catch (_) {}
        return row;
      }
      if (kind === "elf") {
        const idx = ASH_ELF_FIR_INDEX[key];
        if (idx === undefined) throw new Error(`Unknown loudness-comp key: ${key}`);
        const path = "data/interim/loudness_comp/loudness_comp_dataset.npy";
        const m = await fetchAshNpyMatrix(path);
        const row = ashNpyMatrixRow(m, idx);
        try { ashState.npyCache?.delete(path); } catch (_) {}
        return row;
      }
      throw new Error(`Unknown EQ FIR kind: ${kind}`);
    }

    // Upstream LF-extension BRIRs: data/interim/lf_brir/lf_brir_dataset_<a-p>.npy,
    // shape [2, N] at 44100 Hz (L/R ear responses, direction-independent).
    let ashLfBrirCache = null; // { key, rows }
    function fetchAshLfBrir(key) {
      if (key === "user") {
        if (!ashState.userSubChs) return Promise.reject(new Error("User LF-extension .npy not uploaded."));
        return Promise.resolve(ashState.userSubChs);
      }
      if (!ashLfBrirCache || ashLfBrirCache.key !== key) {
        const entry = { key, rows: fetchAshLfBrirRows(key) };
        entry.rows.catch(() => { if (ashLfBrirCache === entry) ashLfBrirCache = null; });
        ashLfBrirCache = entry;
      }
      return ashLfBrirCache.rows;
    }

    async function fetchAshLfBrirRows(key) {
      const letter = String(key || "").replace(/^resp_/, "");
      if (!/^[a-p]$/.test(letter)) throw new Error(`Unknown LF-extension key: ${key}`);
      const path = `data/interim/lf_brir/lf_brir_dataset_${letter}.npy`;
      const m = await fetchAshNpyMatrix(path);
      const perCh = Math.floor(m.values.length / 2);
      const chs = [0, 1].map((c) => {
        const row = new Float64Array(perCh);
        for (let i = 0; i < perCh; i++) row[i] = Number(m.values[c * perCh + i]) || 0;
        return row;
      });
      try { ashState.npyCache?.delete(path); } catch (_) {} // rows are copies
      return chs;
    }

    function parseMonoWavFir(arrayBuffer) {
      const view = new DataView(arrayBuffer);
      if (view.byteLength < 44) return null;
      const fourCC = (o) => String.fromCharCode(view.getUint8(o), view.getUint8(o + 1), view.getUint8(o + 2), view.getUint8(o + 3));
      if (fourCC(0) !== "RIFF" || fourCC(8) !== "WAVE") return null;
      let offset = 12, audioFormat = 1, numCh = 1, bits = 16;
      while (offset + 8 <= view.byteLength) {
        const id = fourCC(offset);
        const size = view.getUint32(offset + 4, true);
        const body = offset + 8;
        if (id === "fmt " && size >= 16) {
          audioFormat = view.getUint16(body, true);
          numCh = view.getUint16(body + 2, true) || 1;
          bits = view.getUint16(body + 14, true);
        } else if (id === "data") {
          const bps = Math.max(1, bits >> 3);
          const frames = Math.floor(size / (numCh * bps));
          const out = new Float64Array(frames);
          for (let f = 0; f < frames; f++) {
            const ptr = body + f * numCh * bps;
            let v = 0;
            if (audioFormat === 3 && bits === 32) v = view.getFloat32(ptr, true);
            else if (audioFormat === 3 && bits === 64) v = view.getFloat64(ptr, true);
            else if (audioFormat === 1 && bits === 24) {
              const iv = view.getUint8(ptr) | (view.getUint8(ptr + 1) << 8) | (view.getUint8(ptr + 2) << 16);
              v = (iv & 0x800000 ? iv - 0x1000000 : iv) / 8388608.0;
            } else if (audioFormat === 1 && bits === 32) v = view.getInt32(ptr, true) / 2147483648.0;
            else if (bits === 16) v = view.getInt16(ptr, true) / 32768.0;
            else if (bits === 8) v = (view.getUint8(ptr) - 128) / 128.0;
            out[f] = v;
          }
          return out;
        }
        offset = body + size + (size & 1);
      }
      return null;
    }

    // Upstream 'low_frequency_roll-off_compensation.wav'; when the option is
    // off upstream convolve data_lf_comp_eq=impulse[0:32] (a delta), so we
    // return a single delta tap in that case.
    function fetchAshHpRolloffFir(enabled) {
      if (!enabled) return Promise.resolve(new Float64Array([1.0]));
      return ashCachedRow("hpRolloff", fetchAshHpRolloffRow);
    }

    async function fetchAshHpRolloffRow() {
      const { buf } = await fetchAshArrayBuffer(`${ASH_GITHUB_RAW_BASE}data/interim/low_frequency_roll-off_compensation.wav`);
      const row = parseMonoWavFir(buf);
      if (!row) throw new Error("Could not parse ASH low_frequency_roll-off_compensation.wav");
      return row;
    }

    // =========================================================================
    // scipy.signal.resample_poly port (window=('kaiser', 5.0), padtype='constant'),
    // matching upstream hf.resample_signal(mode='Performance') exactly:
    // firwin(2*half_len+1, 1/max(up,down)) with half_len=10*max(up,down),
    // h *= up, zero pre-pad of (down - half_len % down) taps, upfirdn, then
    // drop n_pre_remove = (half_len + n_pre_pad) // down output samples.
    // The FIR is symmetric, so direct polyphase evaluation is identical.
    // =========================================================================
    // Upstream HRIR dataset build (hrir_processing.sofa_workflow_new_dataset +
    // sofa_dataset_transform), spatial_res 0 output grid:
    // elevations -60..60 step 5 (25), azimuths 0..355 step 5 (72), 2 ch, 256 smp @44.1k.
    const ASH_GRID_ELEVS = [];
    for (let e = -60; e <= 60; e += 5) ASH_GRID_ELEVS.push(e);
    const ASH_GRID_AZIMS = [];
    for (let a = 0; a < 360; a += 5) ASH_GRID_AZIMS.push(a);
    const ASH_TOTAL_SAMPLES_HRIR = 256;

    let ashGridCache = null; // { src, key, built }
    function releaseAshDatasetCaches() {
      ashGridCache = ashLfBrirCache = null;
    }

    // The grid depends only on the dataset and these options; callers get
    // their own copy to scale/mirror in place.
    async function buildAshHrirGridDataset(src, opts) {
      const { flat, ...rest } = await ashHrirGridFlat(src, opts);
      return { ...rest, grid: ashGridFromFlat(flat.slice()) };
    }
    // Same, as the cached (read-only) `flat` [elev][azim][ear][256].
    // `opts.workerSession` may be a function; it is called only on a miss.
    const ashGridKey = (opts) => JSON.stringify([opts.dirFixUi, Boolean(opts.preprocessed),
      opts.lfSuppression ? [opts.suppCutoffHz, Boolean(opts.suppZeroPhase)] : null]);
    async function ashHrirGridFlat(src, opts) {
      const key = ashGridKey(opts);
      if (!ashGridCache || ashGridCache.src !== src || ashGridCache.key !== key) {
        ashGridCache = { src, key, built: await buildAshHrirGridFromSofa(src, opts) };
      }
      return ashGridCache.built;
    }
    async function buildAshHrirGridFromSofa(src, opts) {
      // Released listener IRs (idle-memory lifecycle) reload on demand from
      // the parsed IDB cache / persisted user blob before staging.
      if (src && !src.irFlat) {
        try { await ensureSofaIrLoaded(src); } catch (_) {}
        if (!src.irFlat && ashState.loadedListenerSofa && ashState.loadedListenerSofa !== src && ashState.loadedListenerSofa.irFlat) {
          src = ashState.loadedListenerSofa;
        }
      }
      if (!src || !src.irFlat) throw new Error("listener IR unavailable (released and reload failed)");
      // ash-core WASM is mandatory (no JS fallback): the worker session
      // builds the grid; any failure aborts generation via the js/ash-synthesis.js catch.
      const session = typeof opts.workerSession === "function" ? opts.workerSession() : opts.workerSession;
      if (!session || session.failed || typeof buildAshHrirGridDatasetWorker !== "function") {
        throw new Error("ASH WASM worker session unavailable (ash-core required)");
      }
      return await buildAshHrirGridDatasetWorker(src, opts, session);
    }

    // Upstream adjust_ctf_based_on_directions: adjustment = (all-direction
    // reference CTF) - (selected-directions CTF), dB domain, 1/12-oct smoothed.
    async function adjustCtfBasedOnDirectionsAsh(roundedDirs, onProgress, session = null) {
      const dfNf = 65536, dfHalf = (dfNf >> 1) + 1;
      let ref = await fetchAshNpyMatrix("data/interim/hrir/intrp/hrir_averaged_reference.npy");
      const s = ref.shape;
      const hasLead = s.length === 5;
      const nElev = hasLead ? s[1] : s[0];
      const nAzim = hasLead ? s[2] : s[1];
      const nCh = hasLead ? s[3] : s[2];
      const nSamp = s[s.length - 1];
      // Worker-parallel dB sums over direction subsets (session staged
      // once). The session is required: no sequential fallback.
      if (!session || session.failed || typeof session.ctfDbSumDirs !== "function") {
        throw new Error("ASH WASM worker session unavailable (CTF reference requires ash-core)");
      }
      let ctfStaged = false;
      const dbSumDirs = async (indices) => {
        if (!ctfStaged) {
          await session.setCtfRef(Float32Array.from(ref.values), nCh, nSamp);
          ctfStaged = true;
          // The cached ctfRefAllDb promise below captures this closure (and
          // thus `ref`): drop the several-MB matrix now that the workers
          // hold their staged copy so it does not sit resident all session.
          ref = null;
        }
        return await session.ctfDbSumDirs(indices);
      };
      // All-direction mean (cached on ashState; 1800 dirs x 2 ch FFTs, once)
      if (!ashState.ctfRefAllDb) {
        ashState.ctfRefAllDb = (async () => {
          const allDb = new Float64Array(dfHalf);
          let cnt = 0;
          const total = nElev * nAzim;
          const allIdx = new Int32Array(total);
          for (let d = 0; d < total; d++) allIdx[d] = d;
          const chunkDirs = Math.max(1, Math.ceil(total / 6));
          for (let s = 0; s < total; s += chunkDirs) {
            const e = Math.min(total, s + chunkDirs);
            const part = await dbSumDirs(allIdx.subarray(s, e));
            for (let b = 0; b < dfHalf; b++) allDb[b] += part.sumDb[b];
            cnt += part.count;
            if (onProgress) onProgress(0.8 + 0.08 * (e / total), "Stage 2/6: CTF reference average (sparse adjustment)...");
          }
          if (cnt > 0) for (let b = 0; b < dfHalf; b++) allDb[b] /= cnt;
          return allDb;
        })();
      }
      const allDb = await ashState.ctfRefAllDb;
      const selected = new Set();
      for (const [azR, elR] of roundedDirs) {
        let eIdx = roundHalfEven((elR - (-60)) / 5);
        eIdx = Math.max(0, Math.min(nElev - 1, eIdx));
        let aIdx = ((roundHalfEven(azR / 5) % nAzim) + nAzim) % nAzim;
        aIdx = Math.max(0, Math.min(nAzim - 1, aIdx));
        selected.add(eIdx * nAzim + aIdx);
      }
      const selPart = await dbSumDirs(Int32Array.from(selected));
      const selDb = Float64Array.from(selPart.sumDb);
      if (selPart.count > 0) for (let b = 0; b < dfHalf; b++) selDb[b] /= selPart.count;
      const adjMag = new Float64Array(dfHalf);
      for (let b = 0; b < dfHalf; b++) adjMag[b] = Math.pow(10.0, (allDb[b] - selDb[b]) / 20.0);
      // The reference matrix (several MB as Float64) is staged into the
      // workers above and no longer needed on the main thread: evict the
      // cached parse so it doesn't sit resident for the page lifetime.
      try { ashState.npyCache?.delete("data/interim/hrir/intrp/hrir_averaged_reference.npy"); } catch (_) {}
      return await session.smoothGaussianOctave(adjMag, 12);
    }

    // Upstream AZ_ANGLES_ALL_WAV_CIRC (channel_config_azimuths.csv "yes" set);
    // ashPostGrid() above builds the per-spatial_res post sets from it.
    const ASH_POST_AZIMS_CIRC = [0, 5, 15, 20, 25, 30, 35, 40, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240, 255, 270, 285, 300, 315, 320, 325, 330, 335, 340, 345, 355];
