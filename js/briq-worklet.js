    /**
     * ============================================================================
     * 27. BRIQ WASM ENGINE (native/briq, vendored under vendor/briq/)
     * ============================================================================
     * Realtime playback/live path runs the briq Rust/WASM DSP core inside a
     * single AudioWorklet node. The preset pipeline is first converted to a semantic
     * Chain v1 document (pipelineToBriqChain), then compiled to the flat briq
     * program by compileBriqProgramRust (native/briq/src/compiler.rs); the
     * prepared BRIR is uploaded as raw
     * f32 channels (no asset container).
     * briq is mandatory for the main DSP chain and MUSHRA renders
     * (owner decision 2026-12-24): load/validation/unsupported-stage
     * failures throw instead of falling back to a WebAudio mirror branch
     * (deleted). Callers keep the previous branch on rebuild failure (no
     * audio cut) and surface the error via engineInfo/summary. The
     * Equalizer APO overlay is compiled into the chain (end position,
     * mirror parity) except in upmix71 surround mode, where the upmix
     * post-correction chain owns it. window.__forceWebAudioEngine now
     * only selects the upmix71 JS mirror (js/upmix71.js).
     */
    const BRIQ_ABI_VERSION = 1;
    let briqModulePromise = null;
    let briqModuleError = null;
    const briqProcessorModules = new WeakMap();
    const briqIrCache = new Map();
    const briqRawChIds = new WeakMap();
    let briqNextRawChId = 1;
    function getBriqRawChId(rawChs) {
      if (!rawChs || typeof rawChs !== "object") return 0;
      let id = briqRawChIds.get(rawChs);
      if (!id) { id = briqNextRawChId++; briqRawChIds.set(rawChs, id); }
      return id;
    }

    function detectWasmSimd() {
      try {
        // Same probe the wasm loader uses: minimal module returning a
        // v128.const.
        return WebAssembly.validate(new Uint8Array([
          0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
          0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
          0x03, 0x02, 0x01, 0x00,
          0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c,
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x0b
        ]));
      } catch (_) { return false; }
    }

    function loadBriqModule() {
      if (briqModuleError) return Promise.reject(briqModuleError);
      if (!briqModulePromise) {
        briqModulePromise = (async () => {
          // SIMD-only build (scalar variants dropped).
          const simd = detectWasmSimd();
          if (!simd) throw new Error("briq requires WebAssembly SIMD (simd128) — please use a current browser");
          const wasmUrl = new URL("vendor/briq/briq-simd.wasm", document.baseURI).href;
          const resp = await fetch(wasmUrl);
          if (!resp.ok) throw new Error(`briq wasm fetch failed: ${resp.status}`);
          return {
            wasmBytes: await resp.arrayBuffer(),
            simd,
            processorUrl: new URL("js/briq-processor.js?v=20261224-22", document.baseURI).href
          };
        })().catch((err) => {
          briqModuleError = err;
          throw err;
        });
      }
      return briqModulePromise;
    }

    function addBriqProcessorModule(ctx, processorUrl) {
      let pending = briqProcessorModules.get(ctx.audioWorklet);
      if (!pending) {
        pending = ctx.audioWorklet.addModule(processorUrl);
        briqProcessorModules.set(ctx.audioWorklet, pending);
      }
      return pending;
    }

    const BRIQ_PEQ_TYPEMAP = {
      pk: "peaking", ls: "lowShelf", hs: "highShelf", lp: "lowPass",
      hp: "highPass", bp: "bandPass", nt: "notch", ap: "allPass"
    };
    const BRIQ_PEQ_TYPES = new Set(["peaking", "lowPass", "highPass", "lowShelf", "highShelf", "bandPass", "notch", "allPass"]);
    const BRIQ_SKIP_STAGES = new Set(["Level Meter", "Spectrum Analyzer"]);

    // Equalizer APO overlay -> briq chain stages, mirroring the former
    // WebAudio mirror position/semantics (end of chain): preamp Volume,
    // then enabled filters grouped both/L/R in file order, chunked into
    // 15-band PEQ stages. Gain types with ~0 gain are skipped (no-gain
    // filter types never are), exactly as appendIirBiquad did.
    const BRIQ_APO_TYPEMAP = {
      pk: "peaking", ls: "lowShelf", hs: "highShelf", lp: "lowPass",
      hp: "highPass", bp: "bandPass", no: "notch", nt: "notch", ap: "allPass"
    };
    const BRIQ_APO_NOGAIN = new Set(["lp", "hp", "bp", "no", "notch", "ap"]);
    function appendApoOverlayToChain(chain, apo) {
      if (!apo || !apo.enabled) return;
      const pre = Number(apo.preampDb) || 0;
      let seq = 0;
      if (Math.abs(pre) > 1e-5) {
        chain.push({ id: `apo${seq++}`, type: "Volume", channel: "all", parameters: { volume: pre } });
      }
      const active = (Array.isArray(apo.filters) ? apo.filters : []).filter((f) => f && f.enabled
        && (BRIQ_APO_NOGAIN.has(String(f.type || "pk").toLowerCase()) || Math.abs(Number(f.gainDb) || 0) >= 1e-5));
      const groups = [
        ["all", active.filter((f) => f.channel !== "L" && f.channel !== "R")],
        ["left", active.filter((f) => f.channel === "L")],
        ["right", active.filter((f) => f.channel === "R")]
      ];
      for (const [channel, list] of groups) {
        for (let off = 0; off < list.length; off += 15) {
          const chunk = list.slice(off, off + 15);
          const frequencies = [], gains = [], qValues = [], filterTypes = [], enabledBands = [];
          for (let b = 0; b < 15; b++) {
            const f = chunk[b];
            frequencies.push(f ? Math.max(1, Number(f.f0) || 1000) : 1000);
            gains.push(f ? Number(f.gainDb) || 0 : 0);
            qValues.push(f ? Number(f.q) || 1 : 1);
            filterTypes.push(f ? (BRIQ_APO_TYPEMAP[String(f.type || "pk").toLowerCase()] || "peaking") : "peaking");
            enabledBands.push(!!f);
          }
          chain.push({
            id: `apo${seq++}`, type: "FifteenBandPEQ", channel,
            parameters: { frequencies, gains, qValues, filterTypes, enabledBands, masterGain: 0 }
          });
        }
      }
    }

    // Convert an app preset pipeline to a Chain v1 document. Returns null when
    // an enabled, in-section stage has no briq equivalent. A null/missing
    // preset is the flat no-preset state: empty chain (implicit BRIR below
    // still applies when a BRIR is loaded), matching the former mirror.
    // Meter/analyzer stages are skipped: the WebAudio analyser taps after
    // the node still feed those readouts.
    function pipelineToBriqChain(preset, hasBrir, opts = null) {
      const pipeline = (preset && Array.isArray(preset.pipeline)) ? preset.pipeline : [];
      const chain = [];
      let sectionOn = true;
      let hasIr = false;
      let hasAnyIrStage = false;
      const irParams = (typeof getEffeTuneIrStageParams === "function") ? getEffeTuneIrStageParams(preset) : null;
      pipeline.forEach((stage, idx) => {
        if (stage.name === "IR Reverb") hasAnyIrStage = true;
        if (stage.name === "Section") { sectionOn = stage.enabled !== false; return; }
        if (!stage.enabled || !sectionOn || BRIQ_SKIP_STAGES.has(stage.name)) return;
        const p = stage.parameters || {};
        const ch = stage.channel === "L" ? "left" : stage.channel === "R" ? "right" : "all";
        const id = `s${idx}`;
        if (stage.name === "Volume") {
          chain.push({ id, type: "Volume", channel: ch, parameters: { volume: Number(p.vl) || 0 } });
        } else if (stage.name === "IR Reverb") {
          if (!hasBrir) return; // transparent without a BRIR
          const cmRaw = String(irParams?.cm || p.cm || "auto");
          const channelMode = ["automatic", "mono", "independent", "trueStereo", "matrix"].includes(cmRaw)
            ? cmRaw : "automatic";
          const ltRaw = parseInt(p.lt, 10);
          // Live-tab latency selector override (js/live-routing.js, persisted live prefs)
          // wins over the preset's stored lt when set to a valid partition.
          const ltOverride = (typeof loadLivePrefs === "function") ? parseInt(loadLivePrefs().irLatency, 10) : NaN;
          const lt = [0, 128, 256, 512, 1024].includes(ltOverride) ? ltOverride : ltRaw;
          chain.push({
            id, type: "IRReverb", channel: ch, assets: { impulseResponse: "app-brir" },
            parameters: {
              channelMode,
              latency: [0, 128, 256, 512, 1024].includes(lt) ? lt : 1024,
              // Full-rate convolution only: the asset is prepared at the ctx
              // rate (decimated-rate asset feeding is unvalidated).
              convolutionRate: "full",
              wetLevel: Number(irParams?.dw ?? p.dw) || 0,
              dryEnabled: Boolean(irParams?.de ?? p.de),
              dryLevel: Number(irParams?.dl ?? p.dl) || 0,
              preDelay: Number(irParams?.pd ?? p.pd) || 0
            }
          });
          hasIr = true;
        } else if (stage.name === "Tilt EQ") {
          chain.push({ id, type: "TiltEQ", channel: ch, parameters: { pivotFrequency: Math.max(1, Number(p.f0) || 1000), slope: Number(p.sl) || 0 } });
        } else if (stage.name === "Stereo Blend") {
          chain.push({ id, type: "StereoBlend", channel: ch, parameters: { stereo: (Number(p.stereo ?? 1)) * 100 } });
        } else if (stage.name === "Crossfeed Filter") {
          chain.push({ id, type: "CrossfeedFilter", channel: ch, parameters: { level: Number(p.lv ?? -7.8), delay: Number(p.dl ?? 0.3), lowPassFrequency: Number(p.lf ?? 634) } });
        } else if (stage.name === "Stereo Balance") {
          chain.push({ id, type: "StereoBalance", channel: ch, parameters: { balance: Number(p.bl) || 0 } });
        } else if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
          const frequencies = [], gains = [], qValues = [], filterTypes = [], enabledBands = [];
          for (let b = 0; b < 15; b++) {
            frequencies.push(Number(p[`f${b}`]) || 1000);
            gains.push(Number(p[`g${b}`]) || 0);
            qValues.push(Number(p[`q${b}`]) || 1);
            const rawType = String(p[`t${b}`] || "pk").toLowerCase();
            filterTypes.push(BRIQ_PEQ_TYPES.has(rawType) ? rawType : (BRIQ_PEQ_TYPEMAP[rawType] || "peaking"));
            enabledBands.push(Boolean(p[`e${b}`]));
          }
          chain.push({ id, type: "FifteenBandPEQ", channel: ch, parameters: { frequencies, gains, qValues, filterTypes, enabledBands, masterGain: Number(p.mg) || 0 } });
        } else {
          chain.push({ id, type: "__unsupported__", channel: ch, parameters: {} });
        }
      });
      if (chain.some((e) => e.type === "__unsupported__")) return null;
      // When a BRIR is loaded and the preset has
      // no IR Reverb stage at all (e.g. fresh load + ASH BRIR + EQ draw / Auto EQ),
      // append an implicit true-stereo IRReverb stage at the end. An explicit
      // disabled IR Reverb stage keeps the BRIR bypassed.
      if (hasBrir && !hasIr && !hasAnyIrStage) {
        const ltOverride = (typeof loadLivePrefs === "function") ? parseInt(loadLivePrefs().irLatency, 10) : NaN;
        const wetFrac = Math.max(0, Math.min(1, (typeof state !== "undefined" && isFinite(state.dwPercent) ? state.dwPercent : 100) / 100.0));
        const wetDb = wetFrac <= 1e-6 ? -96 : 20 * Math.log10(wetFrac);
        const dryFrac = 1.0 - wetFrac;
        const dryEnabled = dryFrac > 1e-6;
        const dryDb = dryEnabled ? 20 * Math.log10(dryFrac) : -96;
        chain.push({
          id: "implicit-brir",
          type: "IRReverb",
          channel: "all",
          assets: { impulseResponse: "app-brir" },
          parameters: {
            channelMode: "automatic",
            latency: [0, 128, 256, 512, 1024].includes(ltOverride) ? ltOverride : 1024,
            convolutionRate: "full",
            wetLevel: wetDb,
            dryEnabled,
            dryLevel: dryDb,
            preDelay: 0
          }
        });
        hasIr = true;
      }
      // Equalizer APO overlay at the end (former mirror position), unless
      // upmix71 surround mode owns it in the post-correction chain.
      if (!(opts && opts.skipApo) && typeof state !== "undefined" && state.apoOverlay) {
        appendApoOverlayToChain(chain, state.apoOverlay);
      }
      return { doc: { version: 1, chain }, hasIr };
    }

    // Prepared BRIR channels for briq: upstream prepareIr + auditory window
    // + effective length trim, resampled to ctx rate. Returns
    // { channels: [LL, LR, RL, RR], frames } or null.
    async function buildBriqIr(ctxRate, source = null) {
      const rawChs = source?.channels || state.brirRawChannels;
      if (!rawChs) return null;
      const irParams = (typeof getEffeTuneIrStageParams === "function") ? getEffeTuneIrStageParams(source?.presetObj || null) : null;
      const srcFs = source?.srcFs || state.sampleRate || 48000;
      const prepKey = irParams ? `${irParams.dc ? 1 : 0}|${irParams.co}|${irParams.dt}|${irParams.tr}` : "default";
      const rawId = getBriqRawChId(rawChs);
      const cacheKey = source?.cacheId
        ? `${source.cacheId}|${rawId}|${srcFs}|${ctxRate}|${state.brirTimeWindow}|${prepKey}`
        : [rawId, state.brirFileName, srcFs, ctxRate, state.channelOrder, state.brirTimeWindow, prepKey].join("|");
      const hit = briqIrCache.get(cacheKey);
      if (hit) return hit;
      const idxLR = state.channelOrder === "LL_LR_RL_RR" ? 1 : 2;
      const idxRL = state.channelOrder === "LL_LR_RL_RR" ? 2 : 1;
      // Ensure the main ash-core instance is live first (boot race guard;
      // prepareBrirEffeTune is synchronous and mandatory-WASM).
      if (typeof initAshMainCore === "function") await initAshMainCore();
      const prepared = prepareBrirEffeTune(
        [rawChs[0], rawChs[idxLR], rawChs[idxRL], rawChs[3]],
        srcFs, irParams || {}
      ).channels;
      const windowedChs = prepared.map((ch) => applyAuditoryWindow(ch, srcFs, state.brirTimeWindow));
      const SILENCE_EPS = Math.pow(2, -20);
      let jointLastAbove = 0;
      for (const ch of windowedChs) {
        for (let i = ch.length - 1; i >= 0; i--) {
          if (Math.abs(ch[i]) > SILENCE_EPS) { if (i + 1 > jointLastAbove) jointLastAbove = i + 1; break; }
        }
      }
      const fullLen = windowedChs[0] ? windowedChs[0].length : 0;
      const windowCut = state.brirTimeWindow === "20ms" ? Math.round(0.020 * srcFs)
        : state.brirTimeWindow === "50ms" ? Math.round(0.050 * srcFs)
        : Infinity;
      let effLen = fullLen;
      if (jointLastAbove > 0 && fullLen > 0) {
        const cand = Math.min(jointLastAbove, windowCut);
        if (cand < fullLen * 0.9 || windowCut < fullLen) effLen = cand;
      }
      let channels = windowedChs.map((ch) => Float32Array.from(effLen < ch.length ? ch.subarray(0, effLen) : ch));
      if (Math.abs(srcFs - ctxRate) >= 1) {
        const dstLen = Math.max(1, Math.ceil((effLen * ctxRate) / srcFs));
        const resampled = [];
        for (const ch of channels) {
          const off = new OfflineAudioContext(1, dstLen, ctxRate);
          const b = off.createBuffer(1, ch.length, srcFs);
          b.getChannelData(0).set(ch);
          const s = off.createBufferSource(); s.buffer = b; s.connect(off.destination); s.start(0);
          const r = await off.startRendering();
          resampled.push(Float32Array.from(r.getChannelData(0)));
        }
        channels = resampled;
      }
      const result = { channels, frames: channels[0].length };
      if (briqIrCache.size > 4) briqIrCache.clear();
      briqIrCache.set(cacheKey, result);
      return result;
    }

    function setEngineInfo(info) {
      audioEngine.engineInfo = info;
    }

    // Program compilation in the briq core itself (compile_program export;
    // byte-identical to the former js/briq-program.js, gated by
    // tests/briq-compiler.mjs). Uses a cached main-thread instance built
    // from the same module bytes the worklet fetches.
    let briqCompilePromise = null;
    function getBriqCompileExports() {
      if (!briqCompilePromise) {
        briqCompilePromise = (async () => {
          const mod = await loadBriqModule();
          const { instance } = await WebAssembly.instantiate(mod.wasmBytes, {});
          const ex = instance.exports;
          if (!ex || typeof ex.compile_program !== "function" || typeof ex.alloc_bytes !== "function") {
            throw new Error("briq compile_program unavailable");
          }
          return ex;
        })();
      }
      return briqCompilePromise;
    }
    async function compileBriqProgramRust(chainDoc, programOpts = {}) {
      const ex = await getBriqCompileExports();
      const json = new TextEncoder().encode(JSON.stringify(chainDoc));
      const sampleRate = programOpts.sampleRate ?? 48000;
      const irChannels = programOpts.irChannels ?? 0;
      const irFrames = programOpts.irFrames ?? 0;
      const topologyIn = programOpts.topology ?? -1;
      let docPtr = 0, metaPtr = 0, outPtr = 0, opsPtr = 0, need = 0, opCount = 0;
      try {
        docPtr = ex.alloc_bytes(Math.max(8, json.byteLength));
        new Uint8Array(ex.memory.buffer, docPtr, json.byteLength).set(json);
        metaPtr = ex.alloc_bytes(40);
        need = ex.compile_program(docPtr, json.byteLength, sampleRate, irChannels, irFrames, topologyIn, 0, 0, 0, 0, metaPtr);
        if (!(need >= 0)) return null;
        const meta = new Float64Array(ex.memory.buffer, metaPtr, 5);
        const [oc, paramCount, irPresent, latency, topology] = meta;
        opCount = oc;
        outPtr = ex.alloc_bytes(Math.max(8, need));
        opsPtr = ex.alloc_bytes(Math.max(8, opCount * 16));
        const got = ex.compile_program(docPtr, json.byteLength, sampleRate, irChannels, irFrames, topologyIn, outPtr, need, opsPtr, opCount * 4, metaPtr);
        if (!(got >= 0)) return null;
        const outBytes = new Uint8Array(ex.memory.buffer, outPtr, got).slice();
        const w = new Uint32Array(ex.memory.buffer, opsPtr, opCount * 4);
        const ops = [];
        for (let i = 0; i < opCount; i++) {
          ops.push({ kind: w[i * 4], ch: w[i * 4 + 1] | 0, paramOfs: w[i * 4 + 2], paramCount: w[i * 4 + 3] });
        }
        const dv = new DataView(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength);
        const params = new Float64Array(paramCount);
        const pOff = 48 + opCount * 32;
        for (let i = 0; i < paramCount; i++) params[i] = dv.getFloat64(pOff + i * 8, true);
        return {
          bytes: outBytes,
          ops,
          params,
          ir: irPresent ? { channels: irChannels, frames: irFrames, latency: latency | 0, topology: topology | 0 } : null
        };
      } finally {
        try { if (docPtr) ex.free_bytes(docPtr, Math.max(8, json.byteLength)); } catch (_) {}
        try { if (metaPtr) ex.free_bytes(metaPtr, 40); } catch (_) {}
        try { if (outPtr) ex.free_bytes(outPtr, Math.max(8, need)); } catch (_) {}
        try { if (opsPtr) ex.free_bytes(opsPtr, Math.max(8, opCount * 16)); } catch (_) {}
      }
    }

    // Params that cannot stream-update: a change requires node recreation.
    const BRIQ_REBUILD_PARAMS = {
      IRReverb: new Set(["channelMode", "latency", "convolutionRate"])
    };

    // Diff two converted chain docs for a setParam-only patch. Returns the
    // [{id, name, value}] list (possibly empty), or null when anything
    // structural changed (effect set/order/ids/types/channels/assets,
    // enabled flags, reconfiguration params) and the node must be rebuilt.
    function diffBriqChainParams(prevDoc, nextDoc) {
      if (!prevDoc || !nextDoc || prevDoc.chain.length !== nextDoc.chain.length) return null;
      const patch = [];
      for (let i = 0; i < prevDoc.chain.length; i++) {
        const a = prevDoc.chain[i], b = nextDoc.chain[i];
        if (a.id !== b.id || a.type !== b.type || a.channel !== b.channel) return null;
        if (!!a.enabled !== !!b.enabled) return null;
        if (JSON.stringify(a.assets || null) !== JSON.stringify(b.assets || null)) return null;
        const rebuildSet = BRIQ_REBUILD_PARAMS[a.type];
        const names = new Set([...Object.keys(a.parameters || {}), ...Object.keys(b.parameters || {})]);
        for (const name of names) {
          const va = a.parameters?.[name], vb = b.parameters?.[name];
          if (va === vb) continue;
          // Numeric/array equality (params are scalars orflat arrays);
          // the former JSON.stringify compare ran per param per rebuild.
          if (Array.isArray(va) && Array.isArray(vb) && va.length === vb.length
            && va.every((v, j) => v === vb[j])) continue;
          if (rebuildSet && rebuildSet.has(name)) return null;
          patch.push({ id: b.id, name, value: vb });
        }
      }
      return patch;
    }

    const BriqNodeBase = globalThis.AudioWorkletNode ?? class {};
    class BriqNode extends BriqNodeBase {
      static async create(ctx, chainDoc, programOpts) {
        if (!globalThis.AudioWorkletNode) throw new Error("AudioWorkletNode unavailable");
        const mod = await loadBriqModule();
        await addBriqProcessorModule(ctx, mod.processorUrl);
        const program = await compileBriqProgramRust(chainDoc, programOpts);
        if (!program) throw new Error("briq program compile failed");
        const node = new BriqNode(ctx);
        node._chainDoc = structuredClone(chainDoc);
        node._programOpts = programOpts;
        node._program = program;
        node._latencySamples = 0;
        node._closed = false;
        node._nextPatchId = 0;
        node._portReady = new Promise((resolve, reject) => {
          node._resolveReady = resolve;
          node._rejectReady = reject;
        });
        node.port.onmessage = (e) => node._handleMessage(e.data);
        node.port.postMessage({
          type: "init",
          wasmBytes: mod.wasmBytes,
          program: program.bytes,
          ir: programOpts.ir || null
        });
        const timeout = new Promise((_, reject) => {
          setTimeout(() => reject(new Error("briq processor init timeout")), 10000);
        });
        await Promise.race([node._portReady, timeout]);
        return node;
      }

      constructor(context) {
        super(context, "briq-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: "explicit",
          channelInterpretation: "discrete"
        });
      }

      _handleMessage(msg) {
        if (!msg) return;
        if (msg.type === "ready") {
          this._latencySamples = Number.isInteger(msg.latencySamples) && msg.latencySamples >= 0 ? msg.latencySamples : 0;
          this._resolveReady?.();
        } else if (msg.type === "initError") {
          this._rejectReady?.(new Error(msg.message || "briq init failed"));
        } else if (msg.type === "patched") {
          const pending = this._pendingPatches?.get(msg.reqId);
          if (pending) {
            this._pendingPatches.delete(msg.reqId);
            if (msg.status === 0) pending.resolve();
            else pending.reject(new Error(`briq patch failed (${msg.status})`));
          }
        }
      }

      get latencySamples() {
        return this._latencySamples;
      }

      async setParam(effectId, name, value) {
        if (this._closed) throw new Error("briq node closed");
        const doc = structuredClone(this._chainDoc);
        const fx = doc.chain.find((e) => e.id === effectId);
        if (!fx) throw new Error(`unknown effect id: ${effectId}`);
        fx.parameters[name] = value;
        const next = await compileBriqProgramRust(doc, this._programOpts);
        if (!next || next.ops.length !== this._program.ops.length) throw new Error("briq recompile failed");
        const oldParams = this._program.params;
        if (!this._pendingPatches) this._pendingPatches = new Map();
        const acks = [];
        for (let i = 0; i < next.ops.length; i++) {
          const a = this._program.ops[i], b = next.ops[i];
          if (a.kind !== b.kind || a.paramCount !== b.paramCount) throw new Error("briq op layout changed");
          const pa = oldParams.subarray(a.paramOfs, a.paramOfs + a.paramCount);
          const pb = next.params.subarray(b.paramOfs, b.paramOfs + b.paramCount);
          let changed = false;
          for (let j = 0; j < pa.length; j++) {
            if (pa[j] !== pb[j]) { changed = true; break; }
          }
          if (!changed) continue;
          const reqId = ++this._nextPatchId;
          const ack = new Promise((resolve, reject) => {
            this._pendingPatches.set(reqId, { resolve, reject });
            // Offline contexts only run the processor during rendering; do not
            // deadlock a pre-render patch on the acknowledgement.
            setTimeout(() => {
              if (this._pendingPatches.delete(reqId)) resolve("timeout");
            }, 250);
          });
          this.port.postMessage({ type: "patch", op: i, values: pb.slice(), reqId });
          acks.push(ack);
        }
        await Promise.all(acks);
        this._chainDoc = doc;
        this._program = next;
      }

      close() {
        if (this._closed) return;
        this._closed = true;
        try { this.port.postMessage({ type: "close" }); } catch (_) {}
        try { this.disconnect(); } catch (_) {}
      }
    }

    // Fast path for rebuildAudioDspChain: when a worklet branch is active and
    // only parameter values changed, patch them in place (clickless, no node
    // teardown during knob drags). Returns true when patched (caller keeps
    // the active branch), false to fall through to a full rebuild.
    async function tryPatchWorkletBranch(ctx) {
      const branch = audioEngine.activeBranch;
      if (!branch?.workletNode || !branch.chainDoc) return false;
      if (branch.brirRawRef !== (state.brirRawChannels || null)) return false;
      const converted = pipelineToBriqChain(state.preset || null, !!state.brirLoaded);
      if (!converted) return false;
      const patch = diffBriqChainParams(branch.chainDoc, converted.doc);
      if (!patch || patch.length === 0) return false;
      try {
        for (const p of patch) {
          await branch.workletNode.setParam(p.id, p.name, p.value);
        }
      } catch (_) {
        return false;
      }
      branch.chainDoc = structuredClone(converted.doc);
      return true;
    }

    // Returns a branch-shaped object for rebuildAudioDspChain. briq is
    // mandatory: any failure throws an Error with a user-facing reason
    // (callers keep the previous branch and surface engineInfo error).
    async function tryBuildWorkletBranch(ctx, presetOverride = null, source = null, opts = null) {
      const fail = (reason) => { throw new Error(`briq: ${String(reason).slice(0, 120)}`); };
      if (!window.AudioWorkletNode || !window.AudioContext || !window.isSecureContext) {
        fail("AudioWorklet/secure context unavailable");
      }
      const preset = presetOverride || state.preset;
      const hasBrir = !(opts && opts.bypassBrir) && !!(source?.channels || state.brirLoaded);
      const converted = pipelineToBriqChain(preset, hasBrir, { skipApo: !!(opts && opts.skipApo) });
      if (!converted) fail("unsupported preset stage");
      let mod;
      try {
        mod = await loadBriqModule();
      } catch (err) {
        fail(err?.message || "module load failed");
      }
      try {
        const irInfo = converted.hasIr ? await buildBriqIr(ctx.sampleRate, source) : null;
        const node = await BriqNode.create(ctx, converted.doc, {
          sampleRate: ctx.sampleRate,
          irChannels: irInfo ? irInfo.channels.length : 0,
          irFrames: irInfo ? irInfo.frames : 0,
          ir: irInfo ? flattenIrChannels(irInfo.channels) : null
        });
        const postGain = ctx.createGain();
        postGain.gain.value = 0.0;
        // MUSHRA LUFS match gain (opts.matchGainDb): separate node before
        // postGain so the caller's 0->1 fade ramp on branch.output (the
        // postGain) does not clobber it.
        let matchGain = null;
        const matchDb = opts && isFinite(opts.matchGainDb) ? Number(opts.matchGainDb) : 0.0;
        if (Math.abs(matchDb) > 1e-4) {
          matchGain = ctx.createGain();
          matchGain.gain.value = Math.pow(10.0, matchDb / 20.0);
          node.connect(matchGain);
          matchGain.connect(postGain);
        } else {
          node.connect(postGain);
        }
        const latencySamples = node.latencySamples || 0;
        setEngineInfo({
          kind: "worklet",
          version: "briq 1.0.0",
          variant: mod.simd ? "SIMD" : "scalar",
          latencySamples,
          latencyMs: latencySamples ? (latencySamples * 1000 / ctx.sampleRate) : 0,
          effects: converted.doc.chain.length,
          irFrames: irInfo ? irInfo.frames : 0
        });
        return {
          input: node,
          output: postGain,
          nodes: matchGain ? [node, matchGain, postGain] : [node, postGain],
          patch: {},
          liveWetGain: null,
          liveDryGain: null,
          workletNode: node,
          brirRawRef: source?.channels || state.brirRawChannels || null,
          chainDoc: structuredClone(converted.doc),
          summaryText: `Live DSP [briq WASM]: ${converted.doc.chain.length} effects`
            + (matchGain ? ` · LUFS ${matchDb >= 0 ? "+" : ""}${matchDb.toFixed(2)}dB` : ""),
          dispose() {
            try { node.close(); } catch (_) {}
            try { matchGain?.disconnect(); } catch (_) {}
            try { postGain.disconnect(); } catch (_) {}
          }
        };
      } catch (err) {
        if (err && err.message && err.message.startsWith("briq:")) throw err;
        fail(err?.message || "worklet create failed");
      }
    }

    // Channel-major concatenation of the prepared IR channels.
    function flattenIrChannels(channels) {
      const frames = channels[0].length;
      const out = new Float32Array(channels.length * frames);
      channels.forEach((ch, i) => out.set(ch, i * frames));
      return out;
    }

    // Offline render for MUSHRA stimulus generation (js/mushra-loudness-and-generation.js): same converted
    // chain + IR, rendered in an OfflineAudioContext with headroom for the
    // node's latency, then latency-aligned back to source timing.
    // briq is mandatory: failures throw (no mirror fallback).
    async function renderBriqOffline(decodedBuffer, presetObj = null, brirOverride = null) {
      if (!window.AudioWorkletNode || !window.isSecureContext) {
        throw new Error("briq: AudioWorklet/secure context unavailable");
      }
      const fs = decodedBuffer.sampleRate;
      const len = decodedBuffer.length;
      const preset = presetObj || state.preset;
      const hasBrir = !!(brirOverride?.channels || state.brirLoaded);
      const converted = pipelineToBriqChain(preset, hasBrir);
      if (!converted) throw new Error("briq: unsupported preset stage");
      const source = brirOverride?.channels
        ? {
            channels: brirOverride.channels,
            srcFs: brirOverride.fs,
            presetObj: presetObj || null,
            cacheId: `mushra:${(typeof mushraState !== "undefined" && mushraState.stimulusSetId) || 0}:${brirOverride.id}`
          }
        : null;
      try {
        const irInfo = converted.hasIr ? await buildBriqIr(fs, source) : null;
        const headroom = 8192;
        const offCtx = new OfflineAudioContext(2, len + headroom, fs);
        const node = await BriqNode.create(offCtx, converted.doc, {
          sampleRate: fs,
          irChannels: irInfo ? irInfo.channels.length : 0,
          irFrames: irInfo ? irInfo.frames : 0,
          ir: irInfo ? flattenIrChannels(irInfo.channels) : null
        });
        const lat = node.latencySamples || 0;
        const src = offCtx.createBufferSource();
        src.buffer = decodedBuffer;
        src.connect(node);
        node.connect(offCtx.destination);
        src.start(0);
        const rendered = await offCtx.startRendering();
        try { node.close(); } catch (_) {}
        if (lat === 0) {
          // Trim the headroom tail back to source length.
          const out = offCtx.createBuffer(2, len, fs);
          for (let c = 0; c < 2; c++) out.getChannelData(c).set(rendered.getChannelData(c).subarray(0, len));
          return out;
        }
        const out = offCtx.createBuffer(2, len, fs);
        for (let c = 0; c < 2; c++) {
          out.getChannelData(c).set(rendered.getChannelData(c).subarray(lat, lat + len));
        }
        return out;
      } catch (err) {
        if (err && err.message && err.message.startsWith("briq:")) throw err;
        throw new Error(`briq: offline render failed (${err?.message || err})`);
      }
    }
