    // Result of the stages before the EQ design, kept for the next generation.
    let ashPrepared = null;
    let ashGenerating = 0; // syntheses in progress
    // What the engine of the main-thread core currently holds.
    // `eqBasis`: inputs of eq_basis; `eqParts`: the FIR (or calibration factor)
    // in each part of the EQ; `eqDone`: their product is in the core; `scene`:
    // what it is prepared for, whatever the direct gain.
    const ashEngineHolds = { grid: null, gridRevision: 0, room: null, eqBasis: null, eqParts: [], eqDone: false, scene: null };
    const sameItems = (a, b) => !!a && a.length === b.length && a.every((v, i) => v === b[i]);
    const ASH_RENDER_SLOTS = 4; // unscaled outputs kept for returning to a setting

    // The first access to a page of new memory costs about as much as copying a
    // few of them, so spend it between edits. `touchPages` yields regularly.
    async function touchPages(array) {
      let sum = 0, until = performance.now() + 0.5;
      for (let i = 0; i < array.length; i += 1024) {
        sum += array[i];
        if (i % 65536 === 0 && performance.now() > until) {
          await new Promise((r) => setTimeout(r, 0));
          until = performance.now() + 0.5;
        }
      }
      return sum;
    }
    // Arrays for the next published BRIR. Each set is handed out once: whoever
    // reads a BRIR owns its arrays.
    let ashSpareOutput = null, ashSpareTimer = null;
    function prepareAshOutput(frames) {
      clearTimeout(ashSpareTimer);
      if (ashSpareOutput?.[0].length === frames) return;
      ashSpareTimer = setTimeout(() => {
        ashSpareOutput = Array.from({ length: 4 }, () => new Float32Array(frames).fill(1));
      }, 5);
    }
    function takeAshOutput(frames) {
      const spare = ashSpareOutput;
      ashSpareOutput = null;
      return spare?.[0].length === frames ? spare : Array.from({ length: 4 }, () => new Float32Array(frames));
    }

    // Have the GPU render every setting one change away from this one
    // (js/ash-webgpu-ahead.js), so that the edit finds it done. `at.scene` is
    // everything that no direct gain and no EQ change touches.
    let ashAheadTimer = null, ashSceneCount = 0;
    const ASH_FACTOR_STEPS = Array.from({ length: 21 }, (_, i) => Math.max(0.05, Number((i * 0.05).toFixed(2))));
    const ashGainStep = (db) => Math.round(db * 10) + 100; // 0..200 for -10..10 dB
    const ashAheadKey = (scene, step, renderKey) => `${scene.id}|${step}|${renderKey}`;
    // Weights, crop and sub placement of the direct gains, for the three placements
    // nearest to the gain `first`.
    async function ashGainWeights(scene, first, valid) {
      if (scene.gains.size) return;
      const lin = (g) => Math.pow(10, (g - 100) / 200) * scene.sign, found = new Map();
      const look = async (steps) => {
        for (let i = 0; i < steps.length; i += 8) {
          if (!valid()) return false;
          const part = steps.slice(i, i + 8);
          const rows = withAshMainHeap((ex, heap) => {
            const out = heap.out(Float64Array, 4 * part.length);
            ex.engine_gains(heap.put(Float64Array.from(part, lin)), part.length, scene.tailCropDb, out);
            return heap.read(Float64Array, out, 4 * part.length);
          });
          part.forEach((g, k) => found.set(g, rows.subarray(4 * k, 4 * k + 4)));
          await new Promise((r) => setTimeout(r, 0));
        }
        return true;
      };
      const all = Array.from({ length: 201 }, (_, i) => i).sort((a, b) => Math.abs(a - first) - Math.abs(b - first));
      const core = ashMainCoreState.ex;
      core.engine_sub_places(0, 0);
      if (!(await look(all))) return;
      const places = [];
      for (const g of all) {
        const [, shift, pol] = found.get(g);
        if (places.length < 3 && !places.some((p) => p[0] === shift && p[1] === pol)) places.push([shift, pol]);
      }
      if (!valid()) return;
      withAshMainHeap((ex, heap) => ex.engine_sub_places(heap.put(Float64Array.from(places.flat())), places.length));
      const placeOf = (g) => places.findIndex((p) => p[0] === found.get(g)[1] && p[1] === found.get(g)[2]);
      if (!(await look(all.filter((g) => placeOf(g) >= 0)))) return;
      scene.places = places.length;
      for (const g of all) {
        const [level, , , cropIndex] = found.get(g), place = placeOf(g);
        const crop = place >= 0 ? scene.cropOf(cropIndex) : 0;
        // All are rendered at the longest crop, so leave out any far longer one.
        const ok = level > 0 && crop > 0 && crop <= scene.crop + 1024;
        scene.gains.set(g, ok ? { level, place, crop, cropIndex, mix: [lin(g) / level, scene.roomGain / level] } : null);
        if (ok) scene.longest = Math.max(scene.longest, crop);
      }
    }
    function scheduleAshAhead(at) {
      clearTimeout(ashAheadTimer);
      const ahead = typeof ashWebGpu !== "undefined" && ashWebGpu.ahead(), { scene } = at;
      if (!ahead || !ashWebGpu.holdsScene(scene.gpu)) return;
      const valid = () => !ashGenerating && ashPrepared === at.prep && ashEngineHolds.scene === scene;
      ashAheadTimer = setTimeout(() => ahead.request(async () => {
        const kinds = [["room", "ashRoomTargetSelect"], ["pinna", "ashDriverEarSelect"], ["lfComp", null], ["elf", "ashLoudnessSelect"]];
        const eq = [], seen = new Set(), postDirs = at.postDirsOf(), refsOf = (firs) => [at.adjDb, at.ctfDb, ...firs];
        const add = (factor, firs) => {
          const params = at.eqParams.slice(), id = [factor, ...firs.map(ashFirId)].join();
          params[4] = factor;
          if (seen.has(id)) return;
          seen.add(id);
          eq.push({ key: ashAheadKey(scene, at.step, at.keyOf(params)), refs: refsOf(firs), gain: at.step, factor, firs, crop: at.crop, frames: at.framesOf(at.crop) });
        };
        add(at.eqParams[4], at.firs);
        for (const [i, [kind, select]] of kinds.entries()) {
          const values = select ? Array.from(document.getElementById(select).options, (o) => o.value).filter((v) => v !== "user") : [true, false];
          for (const v of values) {
            const row = await (select ? fetchAshEqFir(kind, v) : fetchAshHpRolloffFir(v)).catch(() => null);
            // No row: unavailable, or one of the local biquad targets.
            if (row) add(at.eqParams[4], at.firs.map((f, k) => (k === i ? ashEqPart(row) : f)));
          }
        }
        for (const factor of ASH_FACTOR_STEPS) add(factor, at.firs);
        await ashGainWeights(scene, at.step, valid);
        if (!valid() || !scene.gains.get(at.step)) return null;
        const gains = Array.from(scene.gains.keys()).filter((g) => scene.gains.get(g) && g !== at.step).sort((a, b) => Math.abs(a - at.step) - Math.abs(b - at.step))
          .map((g) => {
            const { crop } = scene.gains.get(g);
            return { key: ashAheadKey(scene, g, at.keyOf(at.eqParams, crop)), refs: refsOf(at.firs), gain: g, factor: at.eqParams[4], firs: at.firs, crop, frames: at.framesOf(crop) };
          });
        const taps = Math.max(...eq.map((s) => s.firs.reduce((n, f) => n + Math.max(0, (f?.length || 0) - 1), at.firLen)));
        const dirs = postDirs.length / 2, partsId = [taps, at.directions].join();
        if (scene.parts?.id !== partsId) scene.parts = { id: partsId };
        return {
          scene: scene.gpu, valid, eq, gains, mixOf: (g) => scene.gains.get(g).mix, placeOf: (g) => scene.gains.get(g).place, places: scene.places,
          subRows: scene.hasSub ? () => withAshMainHeap((ex, heap) => {
            const size = 4 * 32769, out = heap.out(Float32Array, size * scene.places);
            for (let p = 0; p < scene.places; p++) ex.room_filter(ex.engine_place_ptr(p), scene.nFft, 0, 0, 0, out + 4 * size * p);
            return heap.read(Float32Array, out, size * scene.places);
          }) : null,
          design: at.design, partsKey: scene.parts,
          crop: scene.longest, up: at.up, resampler: at.resampler, frames: at.framesOf(scene.longest), taps, firLen: at.firLen, dirs,
          azims: Float32Array.from({ length: dirs }, (_, i) => postDirs[2 * i + 1]),
          parts: () => withAshMainHeap((ex, heap) => {
            const size = 4 * (2 + scene.places) * scene.longest, ptr = heap.out(Float32Array, size);
            ex.engine_parts(heap.put(Int32Array.from(at.directions.flat())), scene.longest, scene.places, ptr);
            return heap.read(Float32Array, ptr, size);
          }),
          early: () => withAshMainHeap((ex, heap) => {
            const n = dirs + 72 + scene.places, x = heap.out(Float32Array, n * 1024), bounds = heap.out(Float32Array, n * 8);
            ex.engine_early_parts(heap.put(postDirs), dirs, scene.longest, taps, scene.places, x, bounds);
            return [heap.read(Float32Array, x, n * 1024), heap.read(Float32Array, bounds, n * 8)];
          })
        };
      }), 50);
    }
    const ashEqPart = (fir) => (fir && fir.length > 1 ? fir : null);
    const ashFirIds = new WeakMap();
    let ashFirCount = 0;
    const ashFirId = (fir) => {
      if (!fir) return 0;
      if (!ashFirIds.has(fir)) ashFirIds.set(fir, ++ashFirCount);
      return ashFirIds.get(fir);
    };

    // Forget what EQ, target and gain edits reuse; the prepared engine stays.
    function releaseAshEdits() {
      ashMainCoreState.ex?.engine_release_inputs();
      Object.assign(ashEngineHolds, { eqBasis: null, eqParts: [], eqDone: false });
      if (ashPrepared) ashPrepared.calibration = ashPrepared.renders = null;
    }

    // Drop the reuse caches and dataset IRs after two minutes without a
    // generation.
    let ashReuseTimer = null;
    function scheduleAshReuseRelease() {
      clearTimeout(ashReuseTimer);
      ashReuseTimer = setTimeout(() => {
        if (ashGenerating) { scheduleAshReuseRelease(); return; }
        ashPrepared = null;
        releaseAshEdits();
        clearTimeout(ashAheadTimer);
        clearTimeout(ashSpareTimer);
        ashSpareOutput = null;
        if (typeof ashWebGpu !== "undefined") ashWebGpu.ahead()?.release();
        ashEngineHolds.grid = ashEngineHolds.room = null;
        releaseAshDatasetCaches();
        releaseAshSharedSources();
        releaseAshKept();
        ashFade = null;
        // Reloaded from the parsed IDB cache (or the persisted user blob).
        releaseSofaIr(ashState.loadedListenerSofa);
        releaseSofaIr(ashState.loadedRoomIr?.sofa);
        releaseRoomSectors(ashState.loadedRoomIr);
      }, 120000);
    }

    // Room as channel pairs per azimuth group, zero-padded to n_fft: { pairs:
    // [group] = [2][nFft], groupOfAz }. A custom 4ch WAV/SOFA room (a documented
    // deviation) has two groups, the FL and FR speaker's pair, and every
    // direction takes the nearer speaker's.
    async function loadAshRoomPairs(room, p) {
      const fs = 44100;
      await ensureRoomSectorsLoaded(room);
      if (room.sofa && !room.sofa.irFlat) await ensureSofaIrLoaded(room.sofa);
      const pair = (chs, srcFs) => {
        const out = new Float32Array(2 * p.nFft);
        chs.forEach((src, c) => {
          const s = src.length && srcFs && srcFs !== fs ? resampleExactMainWasm(src, srcFs, fs) : src;
          if (!s) throw new Error("ash-core unavailable (room resample)");
          out.set(s.subarray(0, Math.min(s.length, p.nFft)), c * p.nFft);
        });
        return out;
      };
      const circDistDeg = (a, b) => { const x = (((a - b) % 360) + 360) % 360; return Math.min(x, 360 - x); };
      let groupOf = (azDeg) => (circDistDeg(azDeg, p.flAzDeg) <= circDistDeg(azDeg, p.frAzDeg) ? 0 : 1);
      let pairs = [];
      if (room.sectors && room.sectors.length) {
        pairs = room.sectors.map((chs) => pair(chs, room.fs));
        groupOf = (azDeg) => ashRoomSectorIdx(azDeg, pairs.length);
      } else if (room.channels) {
        const ch = (c) => room.channels[c] || room.channels[0];
        pairs = [pair([ch(0), ch(1)], room.fs), pair([ch(2), ch(3)], room.fs)];
      } else if (room.sofa) {
        const rs = room.sofa;
        pairs = [p.flAzDeg, p.frAzDeg].map((azDeg) => {
          const idx = sofaFindNearestDirectionAsh(rs.sourcePositions, rs.nMeasurements, azDeg, 0, null);
          return pair([0, 1].map((c) => {
            const base = (idx * rs.nReceivers + Math.min(c, rs.nReceivers - 1)) * rs.irLen;
            return Float64Array.from({ length: rs.irLen }, (_, i) => Number(rs.irFlat[base + i]) || 0);
          }), rs.fs);
        });
      }
      return { pairs, groupOfAz: Uint8Array.from(ASH_GRID_AZIMS, groupOf) };
    }

    // Put the room into the main-thread engine: normalize_brir_band, fade
    // window, early-reflection delay (upstream order), LF high-pass (`hp`:
    // { sos, fb } or null). The normalization only scales, so its factor `gain`
    // is found alongside and applied last. `spectra`: also keep each pair's half
    // spectra for WebGPU. `room` null = none.
    const ashRoomKey = (room, p, hp) =>
      JSON.stringify([p.nFft, p.fadeStartMs, p.erDelaySmp, room && !room.sectors ? [p.flAzDeg, p.frAzDeg] : null, hp]);
    // Factor of normalize_brir_band from the dB sums of the pairs.
    function ashRoomGain(sums) {
      const dirs = sums.reduce((n, r) => n + r.count, 0);
      return dirs ? 1 / Math.max(1e-12, Math.pow(10, sums.reduce((s, r) => s + r.sumDb, 0) / dirs / 20)) : 1;
    }

    // The last fade window; the same object also marks its copy in the engine's memory.
    let ashFade = null; // { key, win }
    function ashFadeWindow(nFft, fadeStartMs, fs) {
      const key = [nFft, fadeStartMs, fs].join();
      if (!ashFade || ashFade.key !== key) ashFade = { key, win: buildAshFadeWindow(nFft, fadeStartMs, fs) };
      return ashFade.win;
    }

    // Build a new grid and room in shared memory, as far as the page and the
    // datasets allow; ashHrirGridFlat and stageAshRoom then find them ready.
    // Finished parts go into WebGPU's upload memory meanwhile; `cellsKeyOf()` is
    // the key of the cells there, null if it does not take the full grid.
    async function buildAshShared(gpu, cellsKeyOf, mirrored, sofa, gridOpts, room, p, hp, spectra, workers) {
      if (!ashSharedControl()) return;
      const cached = ashGridCache, gridKey = ashGridKey(gridOpts);
      const newGrid = !(cached && cached.src === sofa && cached.key === gridKey);
      const held = ashEngineHolds.room, roomKey = ashRoomKey(room, p, hp);
      const newRoom = room && !(held && held.room === room && held.key === roomKey && (held.spectra || !spectra));
      if (newGrid) await ensureSofaIrLoaded(sofa);
      if (newRoom) await ensureRoomSectorsLoaded(room);
      if (newGrid || newRoom) workers();
      // No await from here on: the engine's buffers are being rewritten.
      const finishRoom = newRoom && postAshSharedRoom(room, p, hp, spectra);
      if (finishRoom) ashEngineHolds.room = null;
      const finishGrid = newGrid && postAshSharedGrid(sofa, gridOpts, hp, mirrored);
      if (finishGrid) ashGridCache = ashEngineHolds.grid = null;
      if (!finishRoom && !finishGrid) return;
      const sendGrid = finishGrid && finishGrid.ptr && cellsKeyOf();
      const upload = gpu && gpu.openUpload(sendGrid ? finishGrid.bytes : 0, finishRoom ? finishRoom.bytes : 0);
      const parts = { [ASH_JOB_SLOTS.grid]: sendGrid && [finishGrid, upload?.cells], [ASH_JOB_SLOTS.room]: finishRoom && [finishRoom, upload?.room] };
      const copyPart = (slot, i) => {
        if (!parts[slot]) return;
        const [{ ptr, bytes, jobBytes }, dst] = parts[slot], at = i * jobBytes;
        dst.set(new Uint8Array(ashMainCoreState.ex.memory.buffer, ptr + at, Math.min(jobBytes, bytes - at)), at);
      };
      try {
        runAshSharedJobs(upload && copyPart);
      } catch (err) {
        console.warn("Shared-memory build failed, using messages:", err);
        return;
      }
      if (finishRoom) ashEngineHolds.room = { room, key: roomKey, ...finishRoom() };
      if (finishGrid) {
        const built = finishGrid();
        ashGridCache = { src: sofa, key: gridKey, built };
        ashEngineHolds.grid = built.flat;
        ashEngineHolds.gridRevision++;
      }
      if (upload && (sendGrid || finishRoom)) {
        upload.send({ cellsKey: sendGrid ? cellsKeyOf() : null, room: finishRoom ? ashEngineHolds.room : null });
        // Commands leave the page only once it returns to the event loop.
        if (globalThis.scheduler?.yield) await scheduler.yield();
      }
    }

    async function stageAshRoom(room, p, hp, spectra, workers) {
      const held = ashEngineHolds.room;
      const key = ashRoomKey(room, p, hp);
      if (held && held.room === room && held.key === key && (held.spectra || !spectra)) return held;
      const { pairs, groupOfAz } = room ? await loadAshRoomPairs(room, p) : { pairs: [], groupOfAz: new Uint8Array(ASH_GRID_AZIMS.length) };
      const sample = pairs.length ? pairs[groupOfAz[6]].slice(0, p.nFft) : null;
      const done = pairs.length ? await workers().filterRooms(pairs, p, hp, spectra) : [];
      const gain = ashRoomGain(done);
      if (sample) {
        if (!fadeDelayWasm(sample, p.fadeWin, p.erDelaySmp)) throw new Error("ash-core unavailable (room fade/delay)");
        for (let i = 0; i < sample.length; i++) sample[i] *= gain;
      }
      withAshMainHeap((ex, heap) => {
        const ptr = ex.engine_room_ptr(pairs.length, p.nFft, heap.put(groupOfAz), gain);
        const out = new Float32Array(ex.memory.buffer, ptr, pairs.length * 2 * p.nFft);
        done.forEach((r, g) => out.set(r.pair, g * 2 * p.nFft));
        if (sample) new Float32Array(ex.memory.buffer, ex.engine_sample_ptr(), p.nFft).set(sample);
      });
      ashEngineHolds.room = { room, key, groupOfAz, groups: pairs.length, gain, spectra: spectra ? done.map((r) => r.spectra) : null };
      return ashEngineHolds.room;
    }

    /**
     * ASH-Toolset binaural BRIR synthesis — 1:1 port of upstream
     * brir_generation.generate_integrated_brir (spatial_res Low/Medium/High)
     * + brir_export.export_brir true-stereo scaling, at native 44.1 kHz
     * (CN.FS / CN.N_FFT). The UI sample-rate select is the EXPORT rate:
     * upstream resamples only the final scaled/cropped true-stereo WAV.
     * Canonical target is upstream GUI-cold semantics (SOFA-built HRIR
     * datasets; precompiled NPY only for gdrive_url_high listeners).
     * Documented local deviations: custom room WAV/SOFA inputs (upstream
     * equivalent is AS-Import sector datasets), local bk1974/tilt1db room
     * targets, and baked-in LF suppression of precompiled ASH NPY listeners
     * for anechoic spaces (upstream GUI rebuilds those from SOFA).
     */
    async function synthesizeAsh4chBrir(opts = null) {
      const asked = performance.now();
      clearTimeout(ashEarlyTimer);
      // One already running is most likely this one; two may not overlap.
      if (ashEarly) await ashEarly;
      return runAshSynthesis(opts, asked);
    }

    // Generate as soon as a setting changes, without publishing: Generate then
    // finds the outputs in the core and only copies them.
    let ashEarly = null, ashEarlyTimer = null;
    function scheduleAshEarly(tries = 400) {
      clearTimeout(ashEarlyTimer);
      ashEarlyTimer = setTimeout(() => {
        const busy = ashGenerating || ashEarly || (typeof undoSuppressPoll !== "undefined" && undoSuppressPoll);
        // Their change handlers load the datasets; never fetch them twice.
        if (busy || !ashDatasetsLoaded()) {
          if (tries > 0) scheduleAshEarly(tries - 1);
          return;
        }
        ashEarly = runAshSynthesis({ early: true }, performance.now()).catch(() => {}).then(() => { ashEarly = null; });
      }, 30);
    }
    function ashDatasetsLoaded() {
      const value = (id) => document.getElementById(id).value, type = value("ashListenerTypeSelect");
      if (!ashState.loadedRoomIr || ashState.loadedRoomIr.id !== value("ashSpaceSelect") || !ashState.loadedListenerSofa) return false;
      if (type === "user_sofa") return true;
      const list = type === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const listener = (list.find((d) => d.id === value("ashDatasetSelect")) || list[0])?.listeners?.[parseInt(value("ashListenerSelect"), 10)];
      return Boolean(listener) && String(ashState.loadedListenerSofa.loadedListenerKey || "").startsWith(listener.id + "|");
    }

    // `opts.early`: stop before publishing, and leave the page's texts alone.
    async function runAshSynthesis(opts, tStart) {
      const early = Boolean(opts?.early), notify = (...args) => { if (!early) showToast(...args); };
      const captureDirs = Array.isArray(opts?.captureDirs) && opts.captureDirs.length ? opts.captureDirs : null;
      let captureResult = null;
      const progWrap = document.getElementById("ashSynthProgressWrap");
      const progBar = document.getElementById("ashSynthProgressBar");
      const stageTxt = document.getElementById("ashSynthStageText");
      const timerTxt = document.getElementById("ashSynthTimerText");
      const synBtn = document.getElementById("ashSynthesizeBtn");
      let workerSession = null;
      let lastYieldAt = tStart;
      const yieldUi = () => {
        const now = performance.now();
        if (now - lastYieldAt < 50) return Promise.resolve();
        lastYieldAt = now;
        // Not setTimeout: nested timers are clamped to 4 ms each.
        return new Promise((r) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = () => { port1.close(); r(); };
          port2.postMessage(0);
        });
      };
      // Progress DOM writes are throttled to ~10 fps: worker progress ticks
      // arrive far more often, and every write forced style/layout work on
      // the main thread (the Tailwind observer re-scans on each mutation —
      // the top main-thread cost during generation in heap/CPU traces).
      // The final 100% update always flushes.
      // Nothing is written in the first 100 ms: a DOM change queues a frame,
      // which would run before the workers' replies.
      let lastProgDomAt = tStart;
      let pendingProg = null;
      const flushProgDom = () => {
        if (!pendingProg || early) return;
        const { pct, label } = pendingProg;
        pendingProg = null;
        lastProgDomAt = performance.now();
        if (progWrap) progWrap.classList.remove("hidden");
        const ms = Math.round(lastProgDomAt - tStart);
        if (progBar) progBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
        if (stageTxt) stageTxt.textContent = label;
        if (timerTxt) timerTxt.textContent = `${ms} ms (${Math.round(pct)}%)`;
      };
      const updateProg = async (pct, label) => {
        pendingProg = { pct, label };
        if (pct >= 100 || performance.now() - lastProgDomAt >= 100) flushProgDom();
        try { if (opts && typeof opts.onProgress === "function") opts.onProgress(Math.min(100, Math.max(0, pct)) / 100, label); } catch (_) {}
        await yieldUi();
      };
      const db2mag = (v) => Math.pow(10.0, v / 20.0);
      const fs = 44100; // CN.FS — upstream synthesis rate, always

      ashGenerating++;
      const busyTimer = setTimeout(() => { if (synBtn && !early) synBtn.disabled = true; }, 100);
      try {
        const exportFs = parseInt(document.getElementById("ashSampleRateSelect").value, 10) || 44100;
        // Parameter domains mirror the upstream GUI widgets (clamps in __main__.py).
        const clampNum = (v, lo, hi, dflt) => (isFinite(v) ? Math.max(lo, Math.min(hi, v)) : dflt);
        const firLen = Math.trunc(clampNum(parseInt(document.getElementById("advGeneralFirLen").value, 10), 256, 8192, 4096));
        const directGainDbRaw = parseFloat(document.getElementById("ashDirectGainSlider").value) || 0;
        const spatialResEl = document.getElementById("advSpatialRes");
        const spatialRes = clampNum(spatialResEl ? parseInt(spatialResEl.value, 10) : 0, 0, 2, 0);
        // Per-speaker export config (upstream fde_* defaults: FL az -30/elev 0/gain 0, FR +30/0/0).
        const readSpk = (azId, elId, gId, azDflt) => ({
          azDeg: clampNum(parseInt(document.getElementById(azId)?.value, 10), 0, 355, azDflt),
          elevDeg: clampNum(parseInt(document.getElementById(elId)?.value, 10), -60, 60, 0),
          gainDb: clampNum(parseFloat(document.getElementById(gId)?.value), -100, 20, 0)
        });
        const spkFl = readSpk("ashFlAzimSelect", "ashFlElevSelect", "ashFlGainInput", 30);
        const spkFr = readSpk("ashFrAzimSelect", "ashFrElevSelect", "ashFrGainInput", 330);
        const forceSym = document.getElementById("advForceSymmetry").value;
        const directPol = document.getElementById("advDirectPolarity").value;
        const lfNoiseSupp = document.getElementById("advLfNoiseSupp").checked;
        const suppCutoffHz = Math.max(20, Math.min(200, parseFloat(document.getElementById("advSuppCutoff").value) || 120));
        const zeroPhaseSupp = document.getElementById("advZeroPhaseSupp").checked;
        const earlyReflDelayRaw = parseFloat(document.getElementById("advEarlyReflDelay").value);
        const earlyReflDelayMs = Math.round(clampNum(earlyReflDelayRaw, 0, 10, 0.5) * 10) / 10;
        const hrtfDfCalMode = document.getElementById("advDfCalib").value; // upstream hrtf_df_cal_mode
        const calibMethod = document.getElementById("advCalibMethod")?.value || "Min. Phase FIR - Enhanced";
        const isParametricCalib = calibMethod.includes("Parametric");
        const calibFactorRaw = parseFloat(document.getElementById("advCalibFactor").value);
        const calibFactor = clampNum(calibFactorRaw, 0, 1, 1.0);
        const calibSmoothN = Math.trunc(clampNum(parseInt(document.getElementById("advCalibSmoothN").value, 10), 1, 48, 6));
        const calibLowHz = clampNum(parseFloat(document.getElementById("advCalibLowHz").value), 1, 500, 10);
        const calibHighHz = clampNum(parseFloat(document.getElementById("advCalibHighHz").value), 5000, 22050, 19500);
        const tailCropDb = Math.round(clampNum(parseFloat(document.getElementById("advTailCropDb").value), -120, -60, -90.0) * 10) / 10;
        const maxOutLen = Math.trunc(clampNum(parseInt(document.getElementById("advMaxOutLen").value, 10), 128, 131072, 131072));
        const zeroPhaseLfExt = document.getElementById("advZeroPhaseLfExt").checked;
        const lfExt = document.getElementById("ashLfExtSelect").value;
        const lfXover = parseFloat(document.getElementById("ashLfXoverSlider").value) || 0;
        const roomTarget = document.getElementById("ashRoomTargetSelect").value;

        // ---- Start the EQ/LF prefetches up front. Failures still surface
        // (fail-closed) when awaited at their stages. Workers are claimed on
        // first use: only new grids, new rooms and the WASM calibration need
        // them.
        const gpu = typeof ashWebGpu !== "undefined" && ashWebGpu.ready() ? ashWebGpu : null;
        const workers = () => {
          if (!workerSession) workerSession = createAshWorkerSession();
          if (!workerSession || workerSession.failed) throw new Error("ASH WASM worker session unavailable (ash-core required)");
          return workerSession;
        };
        const eqFirPrefetch = {
          room: fetchAshEqFir("room", roomTarget),
          pinna: fetchAshEqFir("pinna", document.getElementById("ashDriverEarSelect").value),
          elf: fetchAshEqFir("elf", document.getElementById("ashLoudnessSelect").value),
          lfComp: fetchAshHpRolloffFir(document.getElementById("ashHpRolloffCheck").checked)
        };
        for (const p of Object.values(eqFirPrefetch)) p.catch(() => {});
        const lfBrirPrefetch = lfXover >= 8 && lfExt !== "none" ? fetchAshLfBrir(lfExt) : null;
        if (lfBrirPrefetch) lfBrirPrefetch.catch(() => {});

        // ---- Ensure listener + room data are loaded for current selections
        const selectedSpaceId = document.getElementById("ashSpaceSelect").value;
        const loadRoom = !ashState.loadedRoomIr || ashState.loadedRoomIr.id !== selectedSpaceId;
        // Workers start while the datasets load.
        if (!ashPrepared || loadRoom || ashState.loadedListenerSofa !== ashPrepared.refs[0]) workers();
        await updateProg(3, "Loading listener HRTF dataset...");
        const lType = document.getElementById("ashListenerTypeSelect").value;
        if (lType !== "user_sofa") {
          const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
          const dsId = document.getElementById("ashDatasetSelect").value;
          const ds = list.find((d) => d.id === dsId) || list[0];
          const lIdx = parseInt(document.getElementById("ashListenerSelect").value, 10);
          const listener = ds?.listeners?.[lIdx];
          const have = ashState.loadedListenerSofa;
          if (listener && (!have || !String(have.loadedListenerKey || "").startsWith(listener.id + "|"))) {
            await fetchSelectedListenerSofa();
          }
        }
        const sofa = ashState.loadedListenerSofa;
        if (!sofa) {
          notify("No listener HRTF loaded — select a listener (or upload a .sofa) and generate again.", "error");
          return;
        }
        if (loadRoom) await fetchSelectedRoomFile();
        const room = ashState.loadedRoomIr || { id: "AS-148", name: "Anechoic Chamber - AS-148", rt60: 0, channels: null };
        const spaceRec = ashState.spaces.find((s) => s.id === selectedSpaceId) || null;
        const measRt60Ms = Math.round((room.rt60 || 0) * 1000);
        if (measRt60Ms > 0 && !room.channels && !room.sectors && !room.sofa) {
          notify(`Room data for ${room.name} is unavailable (fetch failed?) — generation aborted.`, "error");
          return;
        }
        // Upstream: short mode if space in AC_SPACE_LIST_LOWRT60 else long mode
        const nFft = spaceRec && spaceRec.lowRt60 === false ? 131072 : 65536;
        const orderCrossover = (spaceRec && spaceRec.orderCrossover) || 9;
        const fadeStartMs = (spaceRec && spaceRec.fadeStart) || 0;

        // ---- Stage 1/2: HRIR grid dataset (upstream load_hrirs_list +
        // sofa_workflow_new_dataset). Anechoic spaces: upstream GUI disables
        // HRIR LF suppression for that generation (name contains "anechoic").
        await updateProg(8, "Stage 1/6: Building HRIR grid dataset (25x72)... ");
        const isAnechoicSpace = /anechoic/i.test(spaceRec?.name || room.name || "");
        const hrirPreprocessed = Boolean(sofa.ashPreprocessed);
        const lfSuppression = lfNoiseSupp && !isAnechoicSpace && !hrirPreprocessed;
        const core = await initAshMainCore();
        if (!core) throw new Error("ASH WASM core unavailable (ash-core required)");

        // Direct gain (GUI %.1f rounding, then generation round 2dp, clamp +-10 dB)
        let directGainDb = Math.round(Math.round(directGainDbRaw * 10) / 10 * 100) / 100;
        directGainDb = Math.max(-10, Math.min(10, directGainDb));
        // Polarity: catalog flip already applied at fetch; net flip per mode
        const fetchFlipApplied = Boolean(sofa.catalogFlipApplied);
        let globalFlip = false;
        if (directPol === "Reversed" || directPol === "Invert") globalFlip = !fetchFlipApplied;
        else if (directPol === "Original") globalFlip = fetchFlipApplied;
        const gridScale = db2mag(directGainDb) * (globalFlip ? -1 : 1);
        const fbFiltering = zeroPhaseLfExt || lfXover < 45;
        const useSub = lfXover >= 8 && lfExt !== "none";
        const erDelaySmp = Math.trunc((earlyReflDelayMs / 1000) * fs);
        const processElevs = ashProcessElevs(spatialRes);
        const postGrid = ashPostGrid(spatialRes);
        const dfHalf = 32769;

        // Legacy local-only room targets (not in upstream ROOM_TARGETS)
        const legacyEqBiquads = [];
        if (roomTarget === "bk1974") {
          legacyEqBiquads.push(computeBiquadCoeffs("ls", 120, 2.5, 0.707, fs));
          legacyEqBiquads.push(computeBiquadCoeffs("hs", 4000, -2.0, 0.45, fs));
        } else if (roomTarget === "tilt1db") {
          legacyEqBiquads.push(computeBiquadCoeffs("ls", 250, 3.0, 0.45, fs));
          legacyEqBiquads.push(computeBiquadCoeffs("hs", 4000, -3.0, 0.45, fs));
        }

        const cellOf = (elev, az) => [Math.trunc((elev + 60) / 5), Math.trunc(az / 5)];
        const exportDir = (elev, az) => {
          const [ei, ai] = cellOf(elev, az);
          return [postGrid.elevs.includes(elev) && postGrid.azims.includes(ai * 5) ? ei : -1, ai];
        };
        const legacy = Float64Array.from(legacyEqBiquads.flatMap((q) => [q.b0, q.b1, q.b2, q.a1, q.a2]));
        const directions = [exportDir(spkFl.elevDeg, spkFl.azDeg), exportDir(spkFr.elevDeg, spkFr.azDeg)];
        // Crop length from the post-LF LL sample (upstream order).
        const cropFor = (cropIndex) => {
          const outMax = Math.min(measRt60Ms <= 0 ? 512 : measRt60Ms <= 400 ? 33075 : measRt60Ms <= 1250 ? 64500 : measRt60Ms <= 1500 ? 99225 : 127890,
            Math.max(nFft, 4000));
          return Math.min(cropIndex < 2000 || cropIndex > outMax ? outMax : cropIndex, maxOutLen);
        };
        // On a fresh build the pool is already running and convolves the four
        // outputs while the main core searches the post grid. The channels
        // before the EQ go out as soon as the engine has them.
        let outputsSent = false;
        const sendOutputs = (crop) => {
          if (outputsSent || !(workerSession?.recs.length >= 4) || !core.engine_render_input ||
            legacy.length || crop < 16384 || !directions.every(([ei]) => ei >= 0)) return;
          outputsSent = true;
          for (let c = 0; c < 4; c++) {
            const [ei, ai] = directions[c >> 1];
            core.engine_render_input(ei, ai, c & 1, crop);
            const channel = new Float32Array(core.memory.buffer, core.engine_out_ptr(), crop).slice();
            ashWorkerCall(workerSession.recs[c], { type: "renderInput", channel }, undefined, [channel.buffer]).catch(() => {});
          }
        };

        // HRIR CTF reversal modes (upstream hrtf_df_cal_mode)
        const retainCtf = hrtfDfCalMode === "Retain Diffuse-field" || hrtfDfCalMode === "Retain and level spectrum ends";
        const eqSettings = (ctf) => ({
          ctfDb: retainCtf ? ashCtfDb(ctf, hrtfDfCalMode === "Retain Diffuse-field" ? "plain" : "leveled") : null,
          adjDb: ashCtfDb(ctf, "adj"),
          eqParams: Float64Array.of(calibLowHz, calibHighHz, fs, calibSmoothN, Math.max(0.05, calibFactor), firLen,
            isParametricCalib ? 2 : calibMethod.includes("Simple") ? 1 : 0)
        });
        const eqBasisKey = (p, { adjDb, ctfDb, eqParams }) => [p, adjDb, ctfDb, ...eqParams.map((v, i) => (i === 4 ? 0 : v))];
        // Known by the time the calibration runs, except on the first load.
        const eqFirsReady = Promise.all([eqFirPrefetch.room, eqFirPrefetch.pinna, eqFirPrefetch.lfComp, eqFirPrefetch.elf]);
        let eqFirsNow = null;
        eqFirsReady.then((firs) => { eqFirsNow = firs; }, () => {});

        // Everything up to the DF average depends only on these inputs; when
        // none changed since the last generation, only the EQ design, peak
        // and export below run again.
        const subRows = useSub ? await (lfBrirPrefetch || fetchAshLfBrir(lfExt)) : null;
        if (useSub && !subRows) throw new Error(`ASH LF-extension dataset unavailable for ${lfExt} — generation aborted (fail-closed).`);
        const prepRefs = [sofa, room, subRows];
        const prepKeyOf = (scale) => JSON.stringify([
          document.getElementById("ashDirCorrectionSelect").value, lfSuppression, suppCutoffHz, zeroPhaseSupp, hrirPreprocessed,
          scale, forceSym, nFft, measRt60Ms > 0, fadeStartMs, erDelaySmp, room.sectors ? null : [spkFl.azDeg, spkFr.azDeg],
          useSub ? [lfXover, orderCrossover, fbFiltering] : null, spatialRes, tailCropDb, isParametricCalib]);
        const prepKey = prepKeyOf(gridScale), sceneKey = prepKeyOf(globalFlip ? "flipped" : ""), gainStep = ashGainStep(directGainDb);
        const frames = (crop) => roundHalfEven((crop * exportFs) / fs);
        const { up, down, taps } = ashResamplePlan(fs, exportFs);
        const renderKeyOf = (crop) => (params) => JSON.stringify([crop, directions, legacyEqBiquads, Array.from(params)]);
        const findAhead = (scene, crop, params, refs) => (scene && typeof ashWebGpu !== "undefined" &&
          ashWebGpu.ahead()?.find(ashAheadKey(scene, gainStep, renderKeyOf(crop)(params) + exportFs), (r) => sameItems(r, refs))) || null;

        let prep = ashPrepared, ahead = null;
        const known = prep && sameItems(prep.refs, prepRefs);
        let prepared = known && prep.key === prepKey && !prep.light;
        if (!prepared && known && prep.scene?.key === sceneKey && !captureDirs) {
          // Only the direct gain differs. If this one was rendered ahead, nothing
          // needs preparing; the engine stays at the gain it had.
          const { scene } = prep, weights = scene.gains.get(gainStep), { adjDb, ctfDb, eqParams } = eqSettings(scene.ctf);
          ahead = weights && findAhead(scene, weights.crop, eqParams, [adjDb, ctfDb, ...(await eqFirsReady).map(ashEqPart)]);
          if (ahead) {
            prepared = true;
            if (prep.key !== prepKey) {
              ashPrepared = prep = { key: prepKey, refs: prepRefs, ctf: scene.ctf, avgMagB: weights.level, cropIndex: weights.cropIndex, scene, light: true };
            }
          }
        }
        if (!prepared) {
          const oldScene = known && prep.scene?.key === sceneKey ? prep.scene : null;
          ashPrepared = ashEngineHolds.scene = null;
          prep = { key: prepKey, refs: prepRefs };
          const lfOrder = fbFiltering ? Math.max(1, Math.trunc(orderCrossover / 2)) : orderCrossover;
          const sos = useSub ? [
            designButterworthMainWasm(lfXover, fs, Math.max(1, Math.trunc(orderCrossover / 2)), false), // alignment
            designButterworthMainWasm(lfXover, fs, lfOrder, false),
            designButterworthMainWasm(lfXover, fs, lfOrder, true)
          ] : [[], [], []];
          if (!sos.every(Boolean)) throw new Error("ash-core unavailable (Butterworth design)");
          const hp = useSub ? { sos: sos[2], fb: fbFiltering } : null;

          // ---- Room and HRIR grid are independent, so they overlap.
          const fadeWin = ashFadeWindow(nFft, fadeStartMs, fs);
          const roomArgs = [measRt60Ms > 0 ? room : null,
            { nFft, fadeStartMs, fadeWin, erDelaySmp, flAzDeg: spkFl.azDeg, frAzDeg: spkFr.azDeg }, hp, Boolean(gpu), workers];
          const gridOpts = {
            dirFixUi: document.getElementById("ashDirCorrectionSelect").value,
            lfSuppression,
            suppCutoffHz,
            suppZeroPhase: zeroPhaseSupp,
            preprocessed: hrirPreprocessed,
            workerSession: workers,
            onProgress: async (frac, label) => { await updateProg(8 + frac * 16, label); }
          };
          const eis = processElevs.map((e) => Math.trunc((e + 60) / 5));
          const deferBase = Boolean(gpu && core.engine_finish_base);
          const elevMask = eis.reduce((m, ei) => m | (1 << ei), 0);
          // On full grids, the GPU can filter the cells for calibration
          // while WASM prepares the same directions for render and peak.
          // Keep the parametric optimizer on its original input trajectory.
          const gpuCells = deferBase && !!core.engine_cell_matrix && !isParametricCalib &&
            useSub && fbFiltering && sos[2].length === 2 &&
            forceSym !== "Mirror Left" && forceSym !== "Mirror Right" && eis.length === ASH_GRID_ELEVS.length;
          const cellsKey = () => JSON.stringify([ashEngineHolds.gridRevision, hp, forceSym, eis, gpuCells]);
          const mirrored = forceSym === "Mirror Left" || forceSym === "Mirror Right";
          await buildAshShared(gpu, () => (eis.length === ASH_GRID_ELEVS.length ? cellsKey() : null), mirrored, sofa, gridOpts, ...roomArgs);
          const stagedRoom = stageAshRoom(...roomArgs);
          stagedRoom.catch(() => {});
          const [built, roomHeld] = await Promise.all([
            ashHrirGridFlat(sofa, gridOpts),
            stagedRoom
          ]);
          prep.ctf = built.ctf;
          if (ashEngineHolds.grid !== built.flat) {
            const ptr = core.engine_grid_ptr(); // may grow the memory
            new Float32Array(core.memory.buffer, ptr, built.flat.length).set(built.flat);
            ashEngineHolds.grid = built.flat;
            ashEngineHolds.gridRevision++;
          }

          // ---- LF level alignment, LF-extension (sub) integration, filtered
          // cells and crop index. Upstream always uses the elev0/az30 LL
          // sample for LF division, sub alignment and crop, regardless of the
          // exported positions.
          await updateProg(34, "Stage 4/6: Integrating HRIRs and reverberation...");
          withAshMainHeap((ex, heap) => {
            const subPtr = !useSub ? 0 : ashKeep("sub", [subRows, nFft], 8 * nFft, (ptr) => {
              const sub = new Float32Array(ex.memory.buffer, ptr, 2 * nFft);
              const avail = Math.min(65536, subRows[0].length, nFft); // upstream CN.N_FFT fill quirk
              for (let c = 0; c < 2; c++) sub.set(subRows[c].subarray(0, avail), c * nFft);
            });
            const fadePtr = ashKeep("fade", [fadeWin], 8 * nFft, (ptr) => new Float64Array(ex.memory.buffer, ptr, nFft).set(fadeWin));
            const flat = Float64Array.from(sos.flat().flatMap((q) => [q.b0, q.b1, q.b2, q.a1, q.a2]));
            const outPtr = heap.out(Float64Array, 2);
            ex.engine_prepare(gridScale, forceSym === "Mirror Left" ? 1 : forceSym === "Mirror Right" ? 2 : 0,
              subPtr, fadePtr,
              heap.put(flat), sos[0].length, sos[1].length, sos[2].length, fbFiltering ? 1 : 0, lfXover, tailCropDb,
              gpuCells ? 0 : elevMask, outPtr, deferBase ? 1 : 0);
            [prep.avgMagB, prep.cropIndex] = heap.read(Float64Array, outPtr, 2);
          });

          // ---- Integrated DF calibration over the exact process grid, on
          // WebGPU when available, otherwise in the ash-core workers.
          await updateProg(58, "Stage 5/6: Integrated DF calibration (648-dir grid)...");
          if (gpu) {
            let pending = deferBase, finishInputs = null;
            const settings = eqSettings(prep.ctf);
            const finishBase = () => {
              if (!pending) return;
              if (gpuCells) core.engine_filter_cells(elevMask);
              prep.cropIndex = core.engine_finish_base(prep.avgMagB, tailCropDb);
              pending = false;
              const crop = cropFor(prep.cropIndex);
              sendOutputs(crop);
              // The GPU is still at work: transform the render inputs meanwhile.
              if (!outputsSent && eqFirsNow && !legacy.length) {
                finishInputs = postAshSharedInputs(directions, crop, eqFirsNow.reduce((n, fir) => n + Math.max(0, (fir?.length || 0) - 1), firLen));
              }
            };
            try {
              prep.avgDb = await gpu.calibrate({
                design: isParametricCalib || settings.ctfDb ? null : {
                  lowHz: calibLowHz, highHz: calibHighHz, fs, smoothN: calibSmoothN, factor: settings.eqParams[4], firLen,
                  simple: settings.eqParams[6] === 1, adjDb: settings.adjDb
                },
                // Its filter becomes the calibration part of the EQ.
                onDesign(spectrum, fir) {
                  withAshMainHeap((ex, heap) => {
                    ex.eq_basis_load(heap.put(spectrum), spectrum.length, firLen, settings.eqParams[6]);
                    ex.eq_part(0, heap.put(fir), firLen);
                  });
                  ashEngineHolds.eqBasis = eqBasisKey(prep, settings);
                  ashEngineHolds.eqParts[0] = settings.eqParams[4];
                  ashEngineHolds.eqDone = false;
                },
                onSubmitted: finishBase, rawGrid: gpuCells ? built.flat : null,
                eis, hp, cellsKey: cellsKey(),
                room: roomHeld, hasSub: useSub, roomGain: roomHeld.gain / (prep.avgMagB > 0 ? prep.avgMagB : 1), nFft
              });
            } catch (err) {
              console.warn("WebGPU calibration failed, using WASM:", err);
            } finally {
              finishBase();
              if (finishInputs) finishInputs();
            }
          }
          if (prep.avgDb && !isParametricCalib) {
            // Kept from the last gain if the GPU still has all of its inputs.
            const crop = cropFor(prep.cropIndex);
            prep.scene = oldScene && ashWebGpu.holdsScene(oldScene.gpu) && oldScene.gains.get(gainStep)?.crop === crop ? oldScene : {
              id: ++ashSceneCount, key: sceneKey, ctf: prep.ctf, crop, longest: crop, cropOf: cropFor, tailCropDb, nFft, hasSub: useSub,
              sign: globalFlip ? -1 : 1, roomGain: roomHeld.gain, gains: new Map(),
              gpu: ashWebGpu.scene({ elevs: eis.length, nb: core.engine_modes(0), room: roomHeld })
            };
            ashEngineHolds.scene = prep.scene;
          }
          if (!prep.avgDb) prep.avgDb = await workers().dfCalibMean(eis, roomHeld, hp, nFft);
          ashPrepared = prep;
        }
        const { ctf, avgMagB } = prep;
        const cropSamples = cropFor(prep.cropIndex);
        sendOutputs(cropSamples);

        // ---- EQ FIR: DF average -> level ends -> 1/12- and 1/N-octave
        // smoothing -> inverse -> minimum phase -> target/ear/loudness FIRs.
        const [roomTargetFir, pinnaFir, lfCompFir, elfFir] = await eqFirsReady;
        if (!pinnaFir || !elfFir) throw new Error("ASH EQ dataset missing (driver-ear/loudness FIR) — generation aborted (fail-closed).");
        const eqFirs = [roomTargetFir, pinnaFir, lfCompFir, elfFir].map(ashEqPart);
        const { ctfDb, adjDb, eqParams } = eqSettings(ctf);
        if (retainCtf && !ctfDb) notify("CTF retain mode needs a SOFA-built HRIR dataset (precompiled NPY has no CTF); using Enable Calibration.", "warn");
        const putDesign = (heap) => [heap.put(Float64Array.from(prep.avgDb)), heap.put(eqParams), adjDb ? heap.put(adjDb) : 0, ctfDb ? heap.put(ctfDb) : 0];
        // Unscaled outputs of the last settings, most recent first.
        const tapsPtr = () => (taps ? ashKeep("exportTaps", [taps], taps.byteLength, (ptr) => new Float32Array(core.memory.buffer, ptr, taps.length).set(taps)) : 0);
        const outFrames = frames(cropSamples), renderKey = renderKeyOf(cropSamples)(eqParams), renderRefs = [prep, adjDb, ctfDb, ...eqFirs];
        const renders = prep.renders || (prep.renders = []);
        let stereo = !outputsSent && renders.find((r) => r.key === renderKey && sameItems(r.refs, renderRefs) && (r.ptr || r.rate === exportFs));
        if (isParametricCalib && !(stereo && stereo.workerFloor == null && !captureDirs)) {
          const last = prep.calibration;
          if (!last || last.adjDb !== adjDb || last.ctfDb !== ctfDb || !sameItems(last.params, eqParams)) {
            const inverse = withAshMainHeap((ex, heap) => {
              const invPtr = heap.out(Float64Array, dfHalf);
              ex.eq_design(...putDesign(heap), 0, 0, invPtr);
              return heap.read(Float64Array, invPtr, dfHalf);
            });
            const base = Float32Array.from(await workers().buildParametricEq(inverse, calibLowHz, calibHighHz));
            prep.calibration = { params: eqParams, adjDb, ctfDb, base };
          }
        }
        // Put this request's EQ into the core. The log spectrum of the
        // calibration FIR is linear in the factor, and the EQ is a product, so
        // an edit only redoes the part it changes (tests/ash-warm.lean).
        const loadEq = () => {
          const held = ashEngineHolds;
          const setPart = (i, fir) => {
            if (held.eqParts[i] === fir) return;
            withAshMainHeap((ex, heap) => ex.eq_part(i, fir ? heap.put(Float32Array.from(fir)) : 0, fir ? fir.length : 0));
            held.eqParts[i] = fir;
            held.eqDone = false;
          };
          if (isParametricCalib) setPart(0, prep.calibration.base);
          else {
            const factor = eqParams[4];
            const basis = eqBasisKey(prep, { adjDb, ctfDb, eqParams });
            if (!sameItems(held.eqBasis, basis)) {
              withAshMainHeap((ex, heap) => ex.eq_basis(...putDesign(heap)));
              held.eqBasis = basis;
              held.eqParts[0] = null;
            }
            if (held.eqParts[0] !== factor) {
              core.eq_factor(factor);
              held.eqParts[0] = factor;
              held.eqDone = false;
            }
          }
          eqFirs.forEach((fir, i) => setPart(i + 1, fir));
          if (held.eqDone) return;
          core.eq_combine();
          held.eqDone = true;
        };

        // ---- Apply EQ to the exported directions (upstream: convolve the
        // crop-length slice, crop to crop_samples), then max_amp over the
        // exact post-process grid. Upstream apply_eq_to_brirs zeroes every
        // non-post direction in the exported array; a speaker position outside
        // the post grid therefore exports as silence.
        //
        // Opt-in multi-direction capture (js/upmix71-synth.js surround set):
        // each extra direction runs the same per-pair chain at 0 dB pair gain.
        await updateProg(84, "Stage 6/6: Applying EQ chain & export scaling...");
        const render = (dirs, outPtr) => withAshMainHeap((ex, heap) =>
          ex.engine_render(heap.put(Int32Array.from(dirs.flat())), dirs.length, cropSamples, heap.put(legacy), legacy.length, outPtr));
        const gridPeak = (floor) => withAshMainHeap((ex, heap) => {
          const n = postGrid.elevs.length * postGrid.azims.length;
          const dirs = ashKeep("peakDirs", [spatialRes], 8 * n, (ptr) =>
            new Int32Array(ex.memory.buffer, ptr, 2 * n).set(postGrid.elevs.flatMap((e) => postGrid.azims.flatMap((a) => cellOf(e, a)))));
          return ex.engine_peak(dirs, n, cropSamples, heap.put(legacy), legacy.length, floor);
        });
        if (!stereo && !outputsSent && !ahead) ahead = findAhead(prep.scene, cropSamples, eqParams, renderRefs.slice(1));
        if (!stereo) {
          if (!ahead) loadEq();
          const slot = renders.length < ASH_RENDER_SLOTS ? renders.length : renders.pop().slot;
          stereo = { key: renderKey, refs: renderRefs, slot, ptr: 0, resampled: 0, rate: 0, peak: 0, workerFloor: null };
          const keep = (fill) => { stereo.ptr = ashKeep(`render${slot}`, [stereo], 16 * cropSamples, fill, true); };
          if (ahead) {
            // Only at this export rate; another one renders again.
            const copy = (ptr) => { for (let c = 0; c < 4; c++) new Float32Array(core.memory.buffer, ptr + 4 * outFrames * c, outFrames).set(ahead.channel(c)); };
            if (taps) {
              stereo.resampled = ashKeep(`resampled${slot}`, [stereo, exportFs], 16 * outFrames, copy, true);
              stereo.rate = exportFs;
            } else keep(copy);
            stereo.peak = ahead.peak;
          } else if (outputsSent) {
            // Only clone the FIR, never the entire WASM memory backing its view.
            const eq = new Float32Array(core.memory.buffer, core.eq_ptr(), core.eq_len()).slice();
            const job = Promise.all([0, 1, 2, 3].map((c) => ashWorkerCall(workerSession.recs[c], { type: "renderChannel", eq })));
            job.catch(() => {});
            stereo.peak = gridPeak(0);
            const replayFloor = core.engine_replay_floor();
            const results = await job;
            keep((ptr) => results.forEach((r, c) => new Float32Array(core.memory.buffer, ptr + 4 * cropSamples * c, cropSamples).set(r.channel)));
            // All first-ear guards pass up to replayFloor, so the seeded
            // scan reaches exactly the same state (tests/ash-warm.lean).
            const seed = Math.max(...results.map((r) => r.peak));
            if (seed > replayFloor) {
              if (early) stereo.peak = gridPeak(seed);
              else stereo.workerFloor = seed;
            }
          } else {
            keep((ptr) => {
              const finish = !legacy.length && postAshSharedRender(directions, cropSamples, ptr);
              if (finish) {
                try {
                  stereo.peak = gridPeak(0);
                  const replayFloor = core.engine_replay_floor();
                  runAshSharedJobs();
                  const seed = finish();
                  if (seed > replayFloor) stereo.peak = gridPeak(seed);
                  return;
                } catch (err) {
                  console.warn("Shared-memory render failed, using one thread:", err);
                }
              }
              stereo.peak = gridPeak(render(directions, ptr));
            });
          }
        } else {
          renders.splice(renders.indexOf(stereo), 1);
          if (stereo.workerFloor != null) {
            // A parallel build starts the scan at zero before the outputs
            // arrive. Preserve the serial floor on the first warm request.
            loadEq();
            stereo.peak = gridPeak(stereo.workerFloor);
            stereo.workerFloor = null;
          }
        }
        renders.unshift(stereo);
        const peakGlobal = stereo.peak > 0 ? stereo.peak : 1e-12;

        // ---- Export scaling (upstream brir_export), float32, resample to UI rate.
        // Per-speaker gains (fde_gain_*) apply here, after max_amp, as upstream.
        const reductionGain = db2mag((10 - directGainDb) * -0.5);
        const exportScale = reductionGain / peakGlobal;
        // Resampling is linear, so the gain comes last and an edit of it needs no
        // other work.
        const exportPair = (channels, i, outPtr) => {
          const left = channels + 8 * cropSamples * i;
          core.engine_export_pair(left, left + 4 * cropSamples, cropSamples, 1, tapsPtr(), up, down, outPtr, outFrames);
        };
        const scalePair = (ptr, gain, outPtr) => core.engine_export_pair(ptr, ptr + 4 * outFrames, outFrames, gain, 0, 1, 1, outPtr, outFrames);
        const readPair = (ptr) => [0, 1].map((c) => new Float32Array(core.memory.buffer, ptr + 4 * outFrames * c, outFrames).slice());
        if (taps && !(stereo.resampled && stereo.rate === exportFs)) {
          stereo.resampled = ashKeep(`resampled${stereo.slot}`, [stereo, exportFs], 16 * outFrames, (ptr) => {
            for (let i = 0; i < 2; i++) exportPair(stereo.ptr, i, ptr + 8 * outFrames * i);
          }, true);
          stereo.rate = exportFs;
        }
        const unscaled = taps ? stereo.resampled : stereo.ptr;
        const exported = [spkFl, spkFr].map((speaker, i) => {
          const gain = exportScale * db2mag(speaker.gainDb);
          return ashKeep(`export${i}`, [stereo, exportFs, gain], 8 * outFrames, (ptr) => scalePair(unscaled + 8 * outFrames * i, gain, ptr), true);
        });
        const renderAhead = () => {
          const design = prep.scene && !opts?.background && !legacy.length && !ctfDb && directions.every(([ei]) => ei >= 0) && ashWebGpu.designFor({
            lowHz: calibLowHz, highHz: calibHighHz, fs, smoothN: calibSmoothN, factor: eqParams[4], firLen, simple: eqParams[6] === 1, adjDb
          });
          if (design) {
            scheduleAshAhead({
              prep, scene: prep.scene, step: gainStep, design, eqParams, adjDb, ctfDb, firs: eqFirs, crop: cropSamples,
              keyOf: (params, crop = cropSamples) => renderKeyOf(crop)(params) + exportFs, framesOf: frames,
              up, resampler: taps || null, firLen, directions,
              postDirsOf: () => Int32Array.from(postGrid.elevs.flatMap((e) => postGrid.azims.flatMap((a) => cellOf(e, a))))
            });
          }
        };
        if (early) {
          prepareAshOutput(outFrames);
          renderAhead();
          return;
        }
        const finalChs = takeAshOutput(outFrames);
        finalChs.forEach((ch, c) => ch.set(new Float32Array(core.memory.buffer, exported[c >> 1] + 4 * outFrames * (c & 1), outFrames)));

        if (captureDirs) {
          const pairGainsDb = Array.isArray(opts?.capturePairGainsDb) ? opts.capturePairGainsDb : null;
          loadEq();
          render(captureDirs.map((d) =>
            exportDir(clampNum(Number(d.elevDeg), -60, 60, 0), clampNum(Number(d.azimDeg), 0, 355, 0))), 0);
          const pairs = captureDirs.map((_, i) => {
            const gain = exportScale * (pairGainsDb ? db2mag(Number(pairGainsDb[i]) || 0) : 1.0);
            return withAshMainHeap((ex, heap) => {
              const ptr = heap.out(Float32Array, 2 * outFrames), out = heap.out(Float32Array, 2 * outFrames);
              exportPair(ex.engine_out_ptr(), i, ptr);
              scalePair(ptr, gain, out);
              return readPair(out);
            });
          });
          captureResult = { fs: exportFs, taps: pairs[0][0].length, pairs, exportScale, peakGlobal, cropSamples };
        }

        state.sampleRate = exportFs;
        state.brirNumChannels = 4;
        state.brirLengthSamples = finalChs[0].length;
        state.brirRawChannels = finalChs;
        state.brirLoaded = true;
        state.brirExportScale = exportScale;
        state.brirMaxAmpEst = peakGlobal;
        state.brirAvgMagBLf = avgMagB;
        state.brirCropSamples = cropSamples;
        state.brirProvenance = {
          upstreamCommit: ASH_UPSTREAM_COMMIT,
          spatialRes,
          spaceId: selectedSpaceId,
          listenerKind: sofa.loadedKind || (sofa.ashPreprocessed ? "npy" : "sofa"),
          listenerViaProxy: Boolean(sofa.loadedViaProxy),
          gdriveHigh: ASH_GDRIVE_HIGH_IDS.has(sofa.name) || Boolean(sofa.ashPreprocessed && ASH_GDRIVE_HIGH_IDS.has(String(sofa.loadedListenerKey || "").split("|")[0])),
          fl: { ...spkFl }, fr: { ...spkFr },
          calibMethod, directGainDb, exportFs
        };
        {
          const metaBoxEl = document.getElementById("ashSofaMetaBox");
          if (metaBoxEl) {
            const p = state.brirProvenance;
            const meta = metaBoxEl.textContent.split(" | Synth:")[0] + ` | Synth: upstream@${ASH_UPSTREAM_COMMIT.slice(0, 7)} res${spatialRes} ${p.listenerKind}${p.listenerViaProxy ? " via proxy" : ""} FL(${spkFl.azDeg}°/${spkFl.elevDeg}°/${spkFl.gainDb}dB) FR(${spkFr.azDeg}°/${spkFr.elevDeg}°/${spkFr.gainDb}dB)`;
            // Replacing identical text triggers a full room-drawer sync.
            if (metaBoxEl.textContent !== meta) metaBoxEl.textContent = meta;
          }
        }
        const lSel = document.getElementById("ashListenerSelect");
        const lName = document.getElementById("ashListenerTypeSelect").value === "user_sofa"
          ? (ashState.loadedListenerSofa?.name || "UserSOFA")
          : (lSel.options[lSel.selectedIndex]?.text || "HATS");
        state.brirFileName = `ASH_${room.name.replace(/[^a-z0-9]+/gi, "_")}_${lName.replace(/[^a-z0-9]+/gi, "_")}.wav`;
        audioEngine.brirBufferCacheKey = "";

        syncSlotCardVisuals();
        scheduleAudioDspUpdate();
        prepareAshOutput(outFrames);
        renderAhead();
        // Curves, telemetry and the copy for the next page load follow later;
        // `background` callers put the previous BRIR back instead.
        if (!opts?.background) {
          deferBrirAnalysis(() => {
            if (state.brirRawChannels === finalChs && typeof persistGeneratedBrir === "function") persistGeneratedBrir();
          });
        }

        const elapsedMs = performance.now() - tStart;
        const duration = elapsedMs >= 1 ? `${elapsedMs.toFixed(1)} ms`
          : elapsedMs > 0 ? `${Math.round(elapsedMs * 1000)} µs` : "<1 ms";
        updateProg(100, `Complete: ${room.name} (${finalChs[0].length.toLocaleString()} samples @ ${exportFs} Hz)`);
        if (timerTxt) timerTxt.textContent = `${duration} (100%)`;
        notify(`BRIR ready: ${finalChs[0].length.toLocaleString()} samples @ ${exportFs} Hz (${duration}).`, "success", "ashReadyToast");
        return captureResult;
      } catch (err) {
        console.error("ASH synthesis failed:", err);
        notify(`ASH synthesis failed: ${err.message || err}`, "error");
      } finally {
        clearTimeout(busyTimer);
        if (!--ashGenerating && synBtn?.disabled) synBtn.disabled = false;
        if (workerSession) workerSession.release();
        scheduleAshReuseRelease();
      }
    }

    // Shared 4ch WAV encoder. clampToUnit preserves the historical download
    // behavior; the MUSHRA synth cache passes false for an exact roundtrip.
    // WAV encoding lives in ash-core (wav_encode_4ch via
    // encode4chWavMainWasm, js/ash-worker-pool.js) — byte-identical output
    // to the former JS loop (gated by tests/ash-wav.mjs). Async: the
    // main-thread core loads async; all call sites are in async flows.
    async function encode4chWavBuffer(channels, sampleRate, bitFormat = "32f", clampToUnit = true) {
      if (!channels || channels.length < 4 || !channels[0]?.length) return null;
      return encode4chWavMainWasm(channels, sampleRate, bitFormat === "32f", clampToUnit);
    }

    async function encode4chWavAndDownload(channels, sampleRate, fileName, bitFormat = "32f") {
      const buffer = await encode4chWavBuffer(channels, sampleRate, bitFormat, true);
      if (!buffer) {
        showToast("No 4-channel BRIR loaded or synthesized to export.", "warn");
        return;
      }
      const outName = fileName && fileName.toLowerCase().endsWith(".wav")
        ? fileName
        : `${fileName || "BRIR_True_Stereo_4ch"}.wav`;
      triggerDownload(new Blob([buffer], { type: "audio/wav" }), outName);
      showToast(`Exported 4ch True-Stereo BRIR: ${outName}`, "success");
    }

    // Populate curated ASH-Toolset rooms & listeners immediately on page load, then sync live GitHub catalog
    ashState.datasets = ASH_CURATED_DATASETS;
    populateAshSpaceSelect();
    populateAshDatasetSelect();
    try { if (typeof warmAshCoreModule === "function") warmAshCoreModule(); } catch (_) {}
    fetchSelectedRoomFile().catch(() => {});
    fetchAshCatalog(false).then(() => fetchSelectedListenerSofa()).then(scheduleAshReuseRelease).catch(() => {});

    // Wire ASH Toolset Dropdown Click / Focus Fetching & Controls
    ["ashSpaceSelect", "ashSpaceCategorySelect", "ashListenerTypeSelect", "ashDatasetSelect", "ashListenerSelect", "ashRoomTargetSelect", "ashDriverEarSelect", "ashLfExtSelect"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener("pointerdown", () => {
          if (!ashState.catalogLoaded && !ashState.catalogLoading) {
            fetchAshCatalog(false);
          }
        });
      }
    });

    document.getElementById("ashSyncCatalogBtn").addEventListener("click", () => fetchAshCatalog(true));
    document.getElementById("ashSpaceCategorySelect").addEventListener("change", populateAshSpaceSelect);
    document.getElementById("ashSpaceSelect").addEventListener("change", fetchSelectedRoomFile);
    // Warm EQ-FIR/sub caches for the current selections while the user is
    // still choosing settings (js/ash-worker-pool.js prefetchAshEqSub), so Generate does
    // not stall on fetches with all workers idle at a stage barrier.
    ["ashRoomTargetSelect", "ashDriverEarSelect", "ashLoudnessSelect", "ashLfExtSelect", "ashHpRolloffCheck"].forEach((id) => {
      document.getElementById(id)?.addEventListener("change", () => { try { if (typeof prefetchAshEqSub === "function") prefetchAshEqSub(); } catch (_) {} });
    });
    document.getElementById("ashLfXoverSlider")?.addEventListener("change", () => { try { if (typeof prefetchAshEqSub === "function") prefetchAshEqSub(); } catch (_) {} });
    document.getElementById("ashListenerTypeSelect").addEventListener("change", populateAshDatasetSelect);
    document.getElementById("ashDatasetSelect").addEventListener("change", populateAshListenerSelect);
    document.getElementById("ashListenerSelect").addEventListener("change", fetchSelectedListenerSofa);

    document.getElementById("ashDirectGainSlider").addEventListener("input", (e) => {
      const v = parseFloat(e.target.value) || 0;
      document.getElementById("ashDirectGainVal").textContent = `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`;
    });
    document.getElementById("ashLfXoverSlider").addEventListener("input", (e) => {
      document.getElementById("ashLfAutoCheck").checked = false;
      document.getElementById("ashLfXoverVal").textContent = `${e.target.value} Hz`;
    });

    document.getElementById("ashUserSofaInput").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const buf = await file.arrayBuffer();
        const sofa = await parseSofaArrayBuffer(buf, file.name);
        sofa.loadedListenerKey = `user|${file.name}`;
        sofa.loadedKind = "sofa";
        ashState.loadedListenerSofa = sofa;
        if (typeof persistUploadedBlob === "function") persistUploadedBlob("userSofa", file);
        document.getElementById("ashListenerStatusPill").textContent = `User SOFA (${sofa.irLen} smp)`;
        document.getElementById("ashSofaMetaBox").textContent = `User SOFA: ${sofa.name} | ${sofa.nMeasurements} dirs × ${sofa.nReceivers} ears × ${sofa.irLen} smp @ ${sofa.fs} Hz`;
        showToast(`Loaded local listener SOFA: ${file.name}`, "success");
      } catch (err) {
        showToast(`SOFA parse error: ${err.message}`, "error");
      }
      e.target.value = "";
    });

    document.getElementById("ashCustomRoomInput").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const buf = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith(".sofa")) {
          const sofa = await parseSofaArrayBuffer(buf, file.name);
          ashState.loadedRoomIr = { name: file.name, fs: sofa.fs, rt60: 0.4, sofa };
          document.getElementById("ashRoomStatusPill").textContent = `Custom SOFA (${sofa.nMeasurements} pts)`;
        } else {
          const wav = await parseWavBuffer(buf);
          ashState.loadedRoomIr = { name: file.name, fs: wav.sampleRate, rt60: wav.numFrames / wav.sampleRate, channels: wav.fourCh };
          document.getElementById("ashRoomStatusPill").textContent = `Custom WAV (${wav.numFrames} smp)`;
        }
        if (typeof persistUploadedBlob === "function") persistUploadedBlob("customRoom", file);
        showToast(`Loaded custom room IR: ${file.name}`, "success");
      } catch (err) {
        showToast(`Room IR error: ${err.message}`, "error");
      }
      e.target.value = "";
    });

    // ---- Speaker config / spatial-res / proxy / user-.npy wiring ----
    const ASH_ELEV_LISTS = {
      0: [-30, -15, 0, 15, 30],
      1: [-45, -30, -15, -10, -5, 0, 5, 10, 15, 30, 45],
      2: [-50, -45, -40, -35, -30, -25, -20, -15, -10, -5, 0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50]
    };
    function populateAshElevSelects() {
      const res = parseInt(document.getElementById("advSpatialRes")?.value || "0", 10) || 0;
      const list = ASH_ELEV_LISTS[res] || ASH_ELEV_LISTS[0];
      for (const id of ["ashFlElevSelect", "ashFrElevSelect"]) {
        const el = document.getElementById(id);
        if (!el) continue;
        const prev = el.value;
        el.innerHTML = list.map((v) => `<option value="${v}">${v > 0 ? "+" : ""}${v}°</option>`).join("");
        el.value = list.includes(Number(prev)) ? prev : "0";
      }
    }
    function syncSpeakerPresetFromIndependent() {
      const preset = document.getElementById("ashSpeakerAngleSelect");
      const fl = parseInt(document.getElementById("ashFlAzimSelect")?.value || "30", 10);
      const fr = parseInt(document.getElementById("ashFrAzimSelect")?.value || "330", 10);
      if (!preset) return;
      const sym = ((360 - fl) % 360) === fr ? String(fl) : "custom";
      preset.value = [...preset.options].some((o) => o.value === sym) ? sym : "custom";
    }
    document.getElementById("ashSpeakerAngleSelect")?.addEventListener("change", (e) => {
      if (e.target.value === "custom") return;
      const a = parseInt(e.target.value, 10);
      if (!isFinite(a)) return;
      const fl = document.getElementById("ashFlAzimSelect"), fr = document.getElementById("ashFrAzimSelect");
      if (fl) fl.value = String(a);
      if (fr) fr.value = String((360 - a) % 360);
    });
    for (const id of ["ashFlAzimSelect", "ashFrAzimSelect"]) {
      document.getElementById(id)?.addEventListener("change", syncSpeakerPresetFromIndependent);
    }
    document.getElementById("advSpatialRes")?.addEventListener("change", populateAshElevSelects);
    populateAshElevSelects();
    syncSpeakerPresetFromIndependent();
    {
      const proxyEl = document.getElementById("advCorsProxy");
      if (proxyEl) {
        try { proxyEl.value = localStorage.getItem("ashCorsProxy") || proxyEl.value || ""; } catch (_) {}
        proxyEl.addEventListener("change", () => {
          try {
            if (proxyEl.value.trim()) localStorage.setItem("ashCorsProxy", proxyEl.value.trim());
            else localStorage.removeItem("ashCorsProxy");
          } catch (_) {}
        });
      }
    }
    document.getElementById("ashUserRoomTargetInput")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const npy = await parseNpyArrayBuffer(await file.arrayBuffer());
        const rowLen = npy.shape[npy.shape.length - 1];
        const vals = npy.values.length > rowLen && npy.shape.length > 1 ? npy.values.subarray(0, rowLen) : npy.values;
        ashState.userRoomTargetFir = Float64Array.from(vals, Number);
        if (typeof persistUploadedBlob === "function") persistUploadedBlob("userRoomTarget", file);
        const sel = document.getElementById("ashRoomTargetSelect");
        let opt = sel.querySelector('option[value="user"]');
        if (!opt) { opt = document.createElement("option"); opt.value = "user"; sel.appendChild(opt); }
        opt.textContent = `User .npy (${file.name})`;
        sel.value = "user";
        showToast(`Loaded user room target FIR: ${file.name} (${ashState.userRoomTargetFir.length} taps)`, "success");
      } catch (err) {
        showToast(`User room-target .npy error: ${err.message}`, "error");
      }
      e.target.value = "";
    });
    document.getElementById("ashUserSubInput")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const npy = await parseNpyArrayBuffer(await file.arrayBuffer());
        const perCh = npy.shape[npy.shape.length - 1];
        let chs;
        if (npy.shape.length >= 2 && npy.values.length >= 2 * perCh) {
          chs = [0, 1].map((c) => Float64Array.from(npy.values.subarray(c * perCh, (c + 1) * perCh), Number));
        } else {
          const mono = Float64Array.from(npy.values, Number);
          chs = [mono, Float64Array.from(mono)];
        }
        ashState.userSubChs = chs;
        if (typeof persistUploadedBlob === "function") persistUploadedBlob("userSub", file);
        const sel = document.getElementById("ashLfExtSelect");
        let opt = sel.querySelector('option[value="user"]');
        if (!opt) { opt = document.createElement("option"); opt.value = "user"; sel.appendChild(opt); }
        opt.textContent = `User .npy (${file.name})`;
        sel.value = "user";
        showToast(`Loaded user LF-extension BRIR: ${file.name} (${chs[0].length} smp/ch)`, "success");
      } catch (err) {
        showToast(`User LF-extension .npy error: ${err.message}`, "error");
      }
      e.target.value = "";
    });

    let ashAsked = false; // Generate pressed and not finished
    document.getElementById("ashSynthesizeBtn").addEventListener("click", async () => {
      if (ashAsked || (ashGenerating && !ashEarly)) return;
      ashAsked = true;
      try { await synthesizeAsh4chBrir(); } finally { ashAsked = false; }
    });
    for (const type of ["input", "change"]) {
      document.addEventListener(type, ({ target }) => {
        if (/^(ash|adv)/.test(target.id || "") && target.type !== "file" && target.id !== "advCorsProxy") scheduleAshEarly();
      });
    }

    document.getElementById("ashExport4chBtn").addEventListener("click", async () => {
      if (!state.brirLoaded || !state.brirRawChannels) {
        await synthesizeAsh4chBrir();
      }
      const fmt = document.getElementById("ashExportBitDepthSelect").value;
      await encode4chWavAndDownload(state.brirRawChannels, state.sampleRate, state.brirFileName || "ASH_True_Stereo_4ch.wav", fmt);
    });

