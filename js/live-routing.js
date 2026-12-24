    /**
     * ============================================================================
     * 24. LIVE INPUT ROUTING + OUTPUT DEVICE SELECTION + CONTEXT LATENCY PREFS
     * ============================================================================
     * Routes a physical/virtual audio input device (e.g. BlackHole 2ch on
     * macOS, fed by other apps' output) through the existing EffeTune DSP
     * chain in realtime, and lets the user pick the playback output device
     * via AudioContext.setSinkId (Chromium). The stream source docks onto
     * the persistent input bus in parallel with the file <audio> element
     * (see js/audio-engine.js), so switching sources never rebuilds the DSP branch.
     * Requires a secure context (HTTPS or localhost): getUserMedia,
     * setSinkId is unavailable on file://.
     */
    const LIVE_PREFS_KEY = "pubic.live.v1";
    const liveRoutingState = {
      stream: null,
      sourceNode: null,
      gainNode: null,
      analyser: null,
      analyserBuf: null,
      meterRafId: null,
      active: false,
      busy: false,
      wantActive: false,
      restartTimer: null,
      restartAttempt: 0,
      activeDeviceId: "",
      sinkListenerAttached: false,
      ctxWatchdogAttached: false,
      sinkNeedsRebind: false,
      sinkTransitionInFlight: false,
      sinkOpChain: null,
      inRecoveryLadder: false,
      recoveryPromise: null,
      recoveryPending: false,
      wedgeLog: [],
      wedgeStage: 0,
      wedgeStuckCount: 0,
      wedgeSilentCount: 0,
      wedgeLastTime: null,
      wedgeLastContextTime: null,
      wedgeLastSampleTs: 0,
      wedgeLastRecoveryTs: 0,
      wedgeRecoveryInFlight: false,
      lastRecreateTs: 0,
      outputPresentPrev: true,
      outputAppearedTs: 0,
      lastInputActiveTs: 0,
      gestureResumeArmed: false,
      inputLabel: "",
      devicesKnown: false,
      battery: null,
      wakeLock: null,
      autoSuspended: false,
      lastActivityTs: 0,
      meterFrames: 0,
      meterFpsMeasured: 0,
      lastFpsTs: 0,
      lastFpsFrames: 0
    };
    let livePrefsCache = null;

    function loadLivePrefs() {
      if (livePrefsCache) return livePrefsCache;
      try {
        const raw = localStorage.getItem(LIVE_PREFS_KEY);
        livePrefsCache = raw ? JSON.parse(raw) : {};
      } catch (_) { livePrefsCache = {}; }
      return livePrefsCache;
    }

    function saveLivePrefs(patch) {
      const prefs = Object.assign({}, loadLivePrefs(), patch || {});
      livePrefsCache = prefs;
      try { localStorage.setItem(LIVE_PREFS_KEY, JSON.stringify(prefs)); } catch (_) {}
      return prefs;
    }

    // Wedge telemetry (Phase 0): timestamped ring buffer of every sink/resume
    // operation and ctx state transition, persisted to localStorage so a
    // wedged session can be pasted/dumped via dumpWedgeLog() in the console.
    function persistWedgeLog() {
      try { localStorage.setItem("pubic.wedge.v1", JSON.stringify(liveRoutingState.wedgeLog.slice(-200))); } catch (_) {}
    }

    function wedgeLog(kind, data) {
      const entry = { t: new Date().toISOString(), kind, ...(data || {}) };
      const log = liveRoutingState.wedgeLog;
      log.push(entry);
      if (log.length > 300) log.splice(0, log.length - 300);
      // Persist ALL kinds (throttled 1/s): filtering kinds here previously
      // discarded exactly the evidence needed from a wedged session.
      const now = Date.now();
      if (now - (liveRoutingState.wedgeLastPersistTs || 0) > 1000) {
        liveRoutingState.wedgeLastPersistTs = now;
        persistWedgeLog();
      }
    }

    function dumpWedgeLog() {
      persistWedgeLog();
      return liveRoutingState.wedgeLog.slice();
    }

    try {
      const savedLog = JSON.parse(localStorage.getItem("pubic.wedge.v1") || "[]");
      if (Array.isArray(savedLog)) liveRoutingState.wedgeLog = savedLog.slice(-200);
    } catch (_) {}
    window.addEventListener("beforeunload", persistWedgeLog);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") persistWedgeLog();
    });

    const liveSleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Serialized coordinator queue: every setSinkId/resume operation runs
    // through here, never overlapping. Chromium itself queues setSinkId
    // resolvers and suspends the ctx mid-switch (statechange), so callers
    // must not fire resume/rebind from event handlers while an op is live.
    function enqueueSinkOp(label, fn) {
      const run = async () => {
        wedgeLog("op-start", { label });
        try {
          const result = await fn();
          wedgeLog("op-end", { label });
          return result;
        } catch (err) {
          wedgeLog("op-error", { label, error: err?.name || String(err) });
          throw err;
        }
      };
      const prev = liveRoutingState.sinkOpChain || Promise.resolve();
      const p = prev.then(run, run);
      liveRoutingState.sinkOpChain = p.catch(() => {});
      return p;
    }

    function isLiveInputActive() {
      return !!liveRoutingState.active;
    }

    function liveEl(id) { return document.getElementById(id); }

    function setLiveRoutingStatus(text, live) {
      const dot = liveEl("liveRoutingStatusDot");
      const txt = liveEl("liveRoutingStatusText");
      if (txt) txt.textContent = text;
      if (dot) {
        dot.className = "w-2.5 h-2.5 shrink-0 " + (live
          ? "bg-accent"
          : "bg-mute");
      }
      const btn = liveEl("liveInputToggleBtn");
      if (btn) btn.textContent = liveRoutingState.busy ? "Working…" : ((live || liveRoutingState.wantActive) ? "Stop live input" : "Start live input");
    }

    // Device identity survives unplug/replug: deviceIds can change across
    // sessions, so match primarily on (label, groupId). Legacy flat fields
    // (inputDeviceId/inputLabel/outputLabel) are read as fallback and kept
    // updated alongside the identity objects.
    function getSavedInputIdentity() {
      const p = loadLivePrefs();
      if (p.inputDevice && (p.inputDevice.label || p.inputDevice.deviceId)) return p.inputDevice;
      if (p.inputDeviceId || p.inputLabel) return { deviceId: p.inputDeviceId || "", label: p.inputLabel || "", groupId: "" };
      return null;
    }

    function getSavedOutputIdentity() {
      const p = loadLivePrefs();
      if (p.outputDevice && (p.outputDevice.label || p.outputDevice.deviceId)) return p.outputDevice;
      if (p.outputLabel) return { deviceId: "", label: p.outputLabel, groupId: "" };
      return null;
    }

    function matchLiveDevice(devices, kind, saved) {
      if (!saved || !devices?.length) return null;
      const list = devices.filter((d) => d.kind === kind);
      return list.find((d) => saved.label && d.label === saved.label && saved.groupId && d.groupId === saved.groupId)
        || list.find((d) => saved.deviceId && d.deviceId === saved.deviceId)
        || list.find((d) => saved.label && d.label === saved.label)
        || null;
    }

    function persistSelectionIdentities() {
      const patch = {};
      const inSel = liveEl("liveInputSelect");
      const inOpt = inSel?.selectedOptions?.[0];
      const savedIn = getSavedInputIdentity();
      if (inSel?.value && inOpt) {
        const label = inOpt.dataset?.deviceLabel || "";
        if (label || !savedIn?.label) {
          patch.inputDevice = { deviceId: inSel.value, label, groupId: inOpt.dataset?.groupId || "" };
          patch.inputDeviceId = inSel.value;
          patch.inputLabel = label;
        }
      }
      const outSel = liveEl("liveOutputSelect");
      const outOpt = outSel?.selectedOptions?.[0];
      const savedOut = getSavedOutputIdentity();
      if (outSel?.value && outOpt) {
        const label = outOpt.dataset?.deviceLabel || "";
        if (label || !savedOut?.label) {
          patch.outputDevice = { deviceId: outSel.value, label, groupId: outOpt.dataset?.groupId || "" };
          patch.outputLabel = label;
        }
      }
      if (Object.keys(patch).length) saveLivePrefs(patch);
    }

    function waitingForLabel() {
      return liveRoutingState.inputLabel || getSavedInputIdentity()?.label || "input device";
    }

    // Backoff loop used while live intent is on but the device is absent
    // (unplugged) or gone: replug auto-restarts with no button press.
    function scheduleLiveRestart() {
      if (!liveRoutingState.wantActive || liveRoutingState.active || liveRoutingState.busy) return;
      if (liveRoutingState.restartTimer) return;
      liveRoutingState.restartAttempt = (liveRoutingState.restartAttempt || 0) + 1;
      const delay = Math.min(5000, 800 * Math.pow(1.6, liveRoutingState.restartAttempt - 1));
      liveRoutingState.restartTimer = setTimeout(() => {
        liveRoutingState.restartTimer = null;
        if (liveRoutingState.wantActive && !liveRoutingState.active && !liveRoutingState.busy) startLiveInput();
      }, Math.round(delay));
    }

    // Chrome suspends the AudioContext itself when the output/input device
    // vanishes; replug + setSinkId does not reliably resume it. While live
    // intent is on, watch statechange and resume (unless *we* suspended it
    // via the idle/hidden power option). If resume is gesture-gated by the
    // autoplay policy, fall back to a one-shot gesture resume.
    function armGestureResume() {
      if (liveRoutingState.gestureResumeArmed) return;
      liveRoutingState.gestureResumeArmed = true;
      const onGesture = () => {
        liveRoutingState.gestureResumeArmed = false;
        window.removeEventListener("pointerdown", onGesture);
        window.removeEventListener("keydown", onGesture);
        // A real user gesture is explicit intent: it supersedes any idle
        // auto-suspend, so clear the flag before resuming.
        liveRoutingState.autoSuspended = false;
        requestAudioRecovery("gesture");
      };
      window.addEventListener("pointerdown", onGesture);
      window.addEventListener("keydown", onGesture);
    }

    // All resume requests go through the recovery coordinator (serialized,
    // verified). Never call ctx.resume() directly from event handlers: a
    // resume landing mid-setSinkId transition races Chromium's own
    // suspend/resume bookkeeping and can strand the destination stopped.
    function resumeLiveContext() {
      const ctx = audioEngine.ctx;
      if (!ctx || ctx.state === "closed" || liveRoutingState.autoSuspended) return Promise.resolve(false);
      if (ctx.state !== "suspended" && ctx.state !== "interrupted") return Promise.resolve(true);
      return requestAudioRecovery("resume");
    }

    // Low-level sink switch. Awaits the browser's real completion (Chromium
    // queues resolvers internally and defers during device-list updates, so
    // abandoning via Promise.race only creates false failures). Sets
    // sinkTransitionInFlight for the whole switch: Chromium suspends the ctx
    // mid-switch and fires statechange, which the watchdog must ignore.
    async function doSetSink(deviceId) {
      const ctx = audioEngine.ctx;
      if (!ctx || !("setSinkId" in ctx) || ctx.state === "closed") return { ok: false, errorName: "unsupported" };
      const from = ctx.sinkId || "";
      const started = Date.now();
      liveRoutingState.sinkTransitionInFlight = true;
      let timedOut = false;
      wedgeLog("setsink-start", { from, to: deviceId || "", state: ctx.state });
      const sinkPromise = ctx.setSinkId(deviceId || "");
      // Bounded wait: Chromium's resolver can pend for many seconds while a
      // replugged device renegotiates (or indefinitely if its queue stalls).
      // Never await it unbounded — the coordinator queue would hang behind
      // it. On timeout the ladder escalates to context recreation (a new
      // context has its own resolver queue; retries on this ctx would just
      // queue behind the stuck one).
      sinkPromise.then(
        () => { if (timedOut) wedgeLog("setsink-late-ok", { to: deviceId || "", durMs: Date.now() - started, sinkId: ctx.sinkId || "", state: ctx.state }); },
        (err) => { if (timedOut) wedgeLog("setsink-late-error", { to: deviceId || "", errorName: err?.name || "Error", durMs: Date.now() - started }); }
      );
      try {
        await Promise.race([sinkPromise, liveSleep(3000).then(() => { timedOut = true; })]);
        if (timedOut) {
          wedgeLog("setsink-timeout", { from, to: deviceId || "", durMs: Date.now() - started, sinkId: ctx.sinkId || "", state: ctx.state });
          return { ok: false, errorName: "TimeoutError", timedOut: true };
        }
        wedgeLog("setsink-ok", { from, to: deviceId || "", durMs: Date.now() - started, sinkId: ctx.sinkId || "", state: ctx.state });
        return { ok: true };
      } catch (err) {
        if (timedOut) {
          wedgeLog("setsink-timeout", { from, to: deviceId || "", durMs: Date.now() - started, sinkId: ctx.sinkId || "", state: ctx.state });
          return { ok: false, errorName: "TimeoutError", timedOut: true };
        }
        const errorName = err?.name || "Error";
        wedgeLog("setsink-error", { from, to: deviceId || "", errorName, durMs: Date.now() - started, sinkId: ctx.sinkId || "", state: ctx.state });
        return { ok: false, errorName };
      } finally {
        liveRoutingState.sinkTransitionInFlight = false;
      }
    }

    async function safeSetSinkId(ctx, deviceId) {
      if (!ctx || ctx !== audioEngine.ctx) return false;
      return (await doSetSink(deviceId || "")).ok;
    }

    async function doResume() {
      const ctx = audioEngine.ctx;
      if (!ctx || ctx.state === "closed") return { ok: false, timedOut: false };
      if (ctx.state === "running") return { ok: true, timedOut: false };
      liveRoutingState.sinkTransitionInFlight = true;
      let timedOut = false;
      wedgeLog("resume-start", { state: ctx.state, sinkId: ctx.sinkId || "" });
      const resumePromise = ctx.resume();
      resumePromise.then(
        () => { if (timedOut) wedgeLog("resume-late-ok", { state: ctx.state }); },
        (err) => { if (timedOut) wedgeLog("resume-late-error", { error: err?.name || String(err) }); }
      );
      try {
        await Promise.race([resumePromise, liveSleep(1500).then(() => { timedOut = true; })]);
        if (timedOut) {
          wedgeLog("resume-timeout", { state: ctx.state });
          return { ok: false, timedOut: true };
        }
        wedgeLog("resume-ok", { state: ctx.state, sinkId: ctx.sinkId || "" });
        return { ok: ctx.state === "running", timedOut: false };
      } catch (err) {
        if (timedOut) {
          wedgeLog("resume-timeout", { state: ctx.state });
          return { ok: false, timedOut: true };
        }
        wedgeLog("resume-error", { error: err?.name || String(err), state: ctx.state });
        return { ok: false, timedOut: false };
      } finally {
        liveRoutingState.sinkTransitionInFlight = false;
      }
    }

    // Ground-truth flow probe: state running AND currentTime advancing AND
    // (when available) getOutputTimestamp().contextTime advancing. Moving
    // analysers prove nothing about the sink (they are pre-destination).
    async function probeFlow(label = "probe", waitMs = 300) {
      const ctx = audioEngine.ctx;
      if (!ctx || ctx.state === "closed") return { ok: false, why: "no-ctx" };
      const shouldFlow = liveRoutingState.active || !audioEl.paused;
      const sampleWindow = async () => {
        const c = audioEngine.ctx;
        if (!c || c.state === "closed") return null;
        const t0 = c.currentTime;
        let c0 = null;
        try { c0 = c.getOutputTimestamp().contextTime; } catch (_) {}
        await liveSleep(waitMs);
        const nowCtx = audioEngine.ctx;
        if (!nowCtx || nowCtx.state === "closed") return null;
        const t1 = nowCtx.currentTime;
        let c1 = null;
        try { c1 = nowCtx.getOutputTimestamp().contextTime; } catch (_) {}
        return { state: nowCtx.state, dt: t1 - t0, cdt: (c0 != null && c1 != null) ? c1 - c0 : null, sinkId: nowCtx.sinkId || "" };
      };
      // Require near-real-time advance: a just-created starved/dead device
      // stream can crawl at ~20% speed (observed dt=0.061/300ms) while
      // analysers still show signal — accepting it strands the user silent.
      // A healthy stream right after a switch may ramp (first window ~0.1),
      // so a low-but-moving first window gets one extension window; a
      // sustained crawl fails both.
      const minDt = Math.max(0.03, (waitMs / 1000) * 0.5);
      const windowOk = (s) => !!s && s.state === "running" && s.dt > minDt && (s.cdt == null || s.cdt > minDt * 0.5);
      let s = await sampleWindow();
      if (!s) return { ok: false, why: "ctx-replaced" };
      let ok;
      if (!shouldFlow) ok = s.state === "running" || s.state === "suspended";
      else if (windowOk(s)) ok = true;
      else if (s.state === "running" && s.dt > 0.03) {
        const s2 = await sampleWindow();
        wedgeLog("probe", { label: label + "-ext", ok: windowOk(s2), state: s2?.state || null, dt: s2 ? +s2.dt.toFixed(3) : null, cdt: s2 && s2.cdt != null ? +s2.cdt.toFixed(3) : null, minDt: +minDt.toFixed(3), sinkId: s2?.sinkId || "" });
        ok = windowOk(s2);
        if (s2) s = s2;
      } else ok = false;
      wedgeLog("probe", { label, ok, state: s.state, dt: +s.dt.toFixed(3), cdt: s.cdt == null ? null : +s.cdt.toFixed(3), minDt: +minDt.toFixed(3), sinkId: s.sinkId || "" });
      return { ok, state: s.state, dt: s.dt, cdt: s.cdt };
    }

    async function resolveTargetSinkId() {
      const saved = getSavedOutputIdentity();
      if (saved) {
        try {
          const enumP = navigator.mediaDevices.enumerateDevices().catch(() => null);
          const devs = await Promise.race([enumP, liveSleep(3000).then(() => null)]);
          if (devs) {
            const match = matchLiveDevice(devs, "audiooutput", saved);
            if (match && match.deviceId !== "default") return { targetId: match.deviceId, savedAbsent: false, saved };
            return { targetId: "", savedAbsent: true, saved };
          }
          wedgeLog("resolve-target-enumerate-timeout", {});
        } catch (_) {}
      }
      return { targetId: liveEl("liveOutputSelect")?.value || "", savedAbsent: false, saved };
    }

    // ---------------------------------------------------------------------
    // Recovery coordinator: the ONLY path that switches sinks / resumes the
    // ctx after a device change. Event handlers (watchdog, devicechange,
    // sinkchange, gesture, visibility, detector) request recovery; the
    // ladder runs serialized, verifies flow after every step, retries with
    // backoff while the device settles, and escalates to context recreation
    // as the last rung. Chromium facts this relies on:
    //  - setSinkId(sameValue) is a no-op; each different-value switch
    //    suspends the ctx mid-switch (statechange) and restores it on success.
    //  - A FAILED switch leaves the ctx suspended with rendering stopped
    //    (old destination retained) — hence the mandatory resume after any
    //    rejection below.
    // ---------------------------------------------------------------------
    async function recoveryStillNeeded() {
      const ctx = audioEngine.ctx;
      if (!ctx || ctx.state === "closed") return false;
      const shouldFlow = liveRoutingState.active || !audioEl.paused;
      if (shouldFlow && ctx.state !== "running" && !liveRoutingState.autoSuspended) return true;
      const info = await resolveTargetSinkId();
      if (info.targetId && (ctx.sinkId || "") !== info.targetId) return true;
      if (liveRoutingState.sinkNeedsRebind) {
        const v = await probeFlow("pending-check", 250);
        if (v.ok) { liveRoutingState.sinkNeedsRebind = false; return false; }
        return true;
      }
      return false;
    }

    function requestAudioRecovery(reason = "manual") {
      wedgeLog("recovery-request", { reason, state: audioEngine.ctx?.state || null, sinkId: audioEngine.ctx?.sinkId || "", inLadder: !!liveRoutingState.inRecoveryLadder, inFlight: !!liveRoutingState.recoveryPromise });
      if (liveRoutingState.inRecoveryLadder) {
        // Called from inside the ladder (e.g. startLiveInput during rung 5):
        // coalesce instead of deadlocking on our own queue.
        liveRoutingState.recoveryPending = true;
        return Promise.resolve(false);
      }
      if (liveRoutingState.recoveryPromise) {
        liveRoutingState.recoveryPending = true;
        return liveRoutingState.recoveryPromise;
      }
      const p = enqueueSinkOp(`ladder:${reason}`, () => runRecoveryLadder(reason));
      liveRoutingState.recoveryPromise = p;
      p.finally(() => {
        liveRoutingState.recoveryPromise = null;
        liveRoutingState.wedgeRecoveryInFlight = false;
        if (liveRoutingState.recoveryPending) {
          liveRoutingState.recoveryPending = false;
          recoveryStillNeeded().then((need) => {
            if (need) requestAudioRecovery(`${reason}:again`);
          }).catch(() => {});
        }
      });
      return p;
    }

    // A just-replugged device appears in enumerateDevices before the OS can
    // open a healthy stream; binding instantly can create a starved stream
    // that renders silence and errors seconds later (observed in wedge log).
    // Wait until ~1.2 s after appearance before the first bind attempt.
    async function waitForOutputSettle(info) {
      if (!info?.targetId) return;
      const appearedTs = liveRoutingState.outputAppearedTs || 0;
      if (!appearedTs) return;
      const wait = Math.min(2000, Math.max(0, 1200 - (Date.now() - appearedTs)));
      if (wait > 0) {
        wedgeLog("output-settle-wait", { waitMs: Math.round(wait) });
        await liveSleep(wait);
      }
    }

    async function runRecoveryLadder(reason) {
      const ctx0 = audioEngine.ctx;
      if (!ctx0 || ctx0.state === "closed") return false;
      liveRoutingState.inRecoveryLadder = true;
      liveRoutingState.wedgeRecoveryInFlight = true;
      liveRoutingState.wedgeStage = 1;
      const started = Date.now();
      // Consume the rebind flag up front: events during the ladder re-set it,
      // and the pending-request path re-runs us if still needed.
      const forceRebind = !!liveRoutingState.sinkNeedsRebind;
      liveRoutingState.sinkNeedsRebind = false;
      wedgeLog("recovery-start", { reason, forceRebind, state: ctx0.state, sinkId: ctx0.sinkId || "" });
      let verified = false;
      try {
        const backoffs = [700, 1400];
        for (let attempt = 1; attempt <= 3 && !verified; attempt++) {
          const ctx = audioEngine.ctx;
          if (!ctx || ctx.state === "closed") break;
          const info = await resolveTargetSinkId();
          wedgeLog("attempt-start", { attempt, targetId: info.targetId, savedAbsent: info.savedAbsent, curSink: audioEngine.ctx?.sinkId || "", state: audioEngine.ctx?.state || null, forceRebind });
          let resumeTimedOut = false;
          if (ctx.state !== "running") {
            const rr = await doResume();
            resumeTimedOut = !!rr?.timedOut;
          }
          const curSink = audioEngine.ctx?.sinkId || "";
          const tgt = info.targetId;
          if (tgt && curSink !== tgt) await waitForOutputSettle(info);
          let sinkTimedOut = false;
          const healAfterFail = async (r) => {
            if (!r.ok) {
              const rr = await doResume();
              if (rr?.timedOut) resumeTimedOut = true;
            }
          };
          if (tgt && curSink !== tgt) {
            const r = await doSetSink(tgt);
            sinkTimedOut = !!r.timedOut;
            await healAfterFail(r);
          } else if (!tgt && curSink) {
            const r = await doSetSink("");
            sinkTimedOut = !!r.timedOut;
            await healAfterFail(r);
          } else if (tgt && curSink === tgt && (forceRebind || attempt > 1)) {
            // Same-id replug wedge: "" -> deviceId cycle is the only way to
            // restart the stream (same-value setSinkId is a spec no-op).
            liveRoutingState.wedgeStage = 2;
            const r1 = await doSetSink("");
            sinkTimedOut = !!r1.timedOut;
            await healAfterFail(r1);
            if (!sinkTimedOut) {
              const r2 = await doSetSink(tgt);
              sinkTimedOut = !!r2.timedOut;
              await healAfterFail(r2);
            }
          }
          const v = await probeFlow(`attempt-${attempt}`, 300);
          verified = !!v.ok;
          if (!verified && (sinkTimedOut || resumeTimedOut)) {
            // Retries on this ctx queue behind the stuck operation: escalate.
            wedgeLog("ladder-timeout-escalate", { attempt, sinkTimedOut, resumeTimedOut });
            break;
          }
          if (!verified && attempt < 3) await liveSleep(backoffs[attempt - 1]);
        }
        if (!verified) {
          const shouldFlow = liveRoutingState.active || !audioEl.paused;
          if (shouldFlow) {
            liveRoutingState.wedgeStage = 3;
            verified = await recoverByContextRecreationInternal();
          }
        }
      } finally {
        liveRoutingState.inRecoveryLadder = false;
        liveRoutingState.wedgeStage = verified ? 0 : liveRoutingState.wedgeStage;
        if (!verified) liveRoutingState.sinkNeedsRebind = true;
        wedgeLog("recovery-end", { reason, verified, durMs: Date.now() - started, state: audioEngine.ctx?.state || null, sinkId: audioEngine.ctx?.sinkId || "" });
        updateLiveLatencyReadout();
      }
      if (!verified && (liveRoutingState.wantActive || !audioEl.paused)) {
        showToast("Audio output could not be restored automatically — replug the device or press Reset audio output.", "warn");
      }
      if (verified && liveRoutingState.active) {
        setLiveRoutingStatus(`Live: ${liveRoutingState.inputLabel || "audio input"}`, true);
      }
      return verified;
    }

    // Compatibility wrapper (direct bind/cycle through the coordinator queue).
    async function rebindOutputSink(ctx, deviceId, opts = {}) {
      if (!ctx || ctx !== audioEngine.ctx || !("setSinkId" in ctx)) return false;
      return enqueueSinkOp("rebind-compat", async () => {
        const sameId = (audioEngine.ctx?.sinkId || "") === deviceId;
        let ok = false;
        if (sameId && liveRoutingState.sinkNeedsRebind) {
          const r1 = await doSetSink("");
          if (!r1.ok) await doResume();
          ok = (await doSetSink(deviceId)).ok;
        } else {
          ok = (await doSetSink(deviceId)).ok;
        }
        if (!ok) await doResume();
        if (ok) {
          liveRoutingState.sinkNeedsRebind = false;
          liveRoutingState.sinkRebindFailCount = 0;
          if (opts.persist !== false) {
            saveLivePrefs({
              outputDevice: deviceId ? { deviceId, label: liveEl("liveOutputSelect")?.selectedOptions?.[0]?.dataset?.deviceLabel || "", groupId: liveEl("liveOutputSelect")?.selectedOptions?.[0]?.dataset?.groupId || "" } : null,
              outputLabel: deviceId ? (liveEl("liveOutputSelect")?.selectedOptions?.[0]?.dataset?.deviceLabel || "") : ""
            });
          }
        }
        updateLiveLatencyReadout();
        return ok;
      });
    }

    async function reassertOutputSink(reason) {
      return requestAudioRecovery(reason || "reassert");
    }

    function ensureCtxWatchdog() {
      const ctx = audioEngine.ctx;
      if (!ctx || liveRoutingState.ctxWatchdogAttached) return;
      liveRoutingState.ctxWatchdogAttached = true;
      ctx.addEventListener("statechange", () => {
        wedgeLog("statechange", { state: ctx.state, sinkId: ctx.sinkId || "" });
        updateLiveLatencyReadout();
        if ((ctx.state === "suspended" || ctx.state === "interrupted") && liveRoutingState.wantActive && !liveRoutingState.autoSuspended) {
          // Chromium also fires statechange=suspended *during* our own
          // setSinkId switches. Those are expected: the switch itself
          // restores running on success, and the ladder resumes on failure.
          // Only genuine OS/device suspends reach the coordinator here.
          if (liveRoutingState.sinkTransitionInFlight || liveRoutingState.inRecoveryLadder) {
            wedgeLog("statechange-suppressed", { state: ctx.state });
            return;
          }
          liveRoutingState.sinkNeedsRebind = true;
          requestAudioRecovery("statechange");
        }
      });
      ctx.addEventListener("error", () => {
        // Render error from audio device/renderer (Chromium HandleRenderError):
        // ctx goes to suspended; treat like a device-loss event.
        wedgeLog("ctx-error", { state: ctx.state, sinkId: ctx.sinkId || "" });
        if ((liveRoutingState.active || liveRoutingState.wantActive || !audioEl.paused) && !liveRoutingState.sinkTransitionInFlight) {
          liveRoutingState.sinkNeedsRebind = true;
          requestAudioRecovery("ctx-error");
        }
      });
      if (!liveRoutingState.sinkListenerAttached && "sinkchange" in ctx) {
        liveRoutingState.sinkListenerAttached = true;
        ctx.addEventListener("sinkchange", () => {
          // sinkchange only ever fires from setSinkId (spec) — i.e. from our
          // own switches. Never let it trigger another switch.
          wedgeLog("sinkchange", { sinkId: ctx.sinkId || "", transition: !!liveRoutingState.sinkTransitionInFlight });
          updateLiveLatencyReadout();
          if (liveRoutingState.sinkTransitionInFlight || liveRoutingState.inRecoveryLadder) return;
          const selectedId = liveEl("liveOutputSelect")?.value || "";
          if ((ctx.sinkId || "") !== selectedId && (liveRoutingState.wantActive || !audioEl.paused)) {
            liveRoutingState.sinkNeedsRebind = true;
            requestAudioRecovery("sinkchange");
          }
        });
      }
    }

    async function refreshLiveDeviceLists() {
      const inputSel = liveEl("liveInputSelect");
      const outputSel = liveEl("liveOutputSelect");
      if (!inputSel || !navigator.mediaDevices?.enumerateDevices) return;
      let devices = [];
      try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (_) { return; }
      liveRoutingState.devicesKnown = devices.length > 0;

      const fill = (sel, kind, fallbackLabel) => {
        const prev = sel.value;
        const prevLabel = sel.selectedOptions?.[0]?.dataset?.deviceLabel || "";
        const list = devices.filter((d) => d.kind === kind);
        sel.innerHTML = "";
        list.forEach((d, i) => {
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.dataset.deviceLabel = d.label || "";
          opt.dataset.groupId = d.groupId || "";
          opt.textContent = d.label || `${fallbackLabel} ${i + 1}`;
          sel.appendChild(opt);
        });
        const savedIn = kind === "audioinput" ? getSavedInputIdentity() : null;
        const savedMatch = savedIn ? matchLiveDevice(devices, kind, savedIn) : null;
        const wanted = (savedMatch && savedMatch.deviceId)
          || (prev && list.some((d) => d.deviceId === prev) ? prev : "")
          || (prevLabel && list.find((d) => d.label === prevLabel)?.deviceId)
          || list.find((d) => /blackhole/i.test(d.label || ""))?.deviceId
          || list[0]?.deviceId || "";
        if (wanted) sel.value = wanted;
        sel.disabled = list.length === 0;
        return list;
      };

      fill(inputSel, "audioinput", "Audio input");

      const sinkSupported = typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype;
      if (outputSel) {
        outputSel.innerHTML = "";
        const def = document.createElement("option");
        def.value = "";
        def.dataset.deviceLabel = "";
        def.textContent = "System default output";
        outputSel.appendChild(def);
        const outs = devices.filter((d) => d.kind === "audiooutput");
        outs.forEach((d, i) => {
          if (d.deviceId === "default") return;
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.dataset.deviceLabel = d.label || "";
          opt.dataset.groupId = d.groupId || "";
          opt.textContent = d.label || `Audio output ${i + 1}`;
          outputSel.appendChild(opt);
        });
        outputSel.disabled = !sinkSupported;
        // Remembered output survives unplug: absent from the list simply
        // leaves the saved identity untouched (and the select on default)
        // until the device reappears, when it is re-selected + re-applied.
        const savedOut = getSavedOutputIdentity();
        const matchOut = matchLiveDevice(devices, "audiooutput", savedOut);
        // Remembered output vanished: its sink stream is dead; flag a
        // forced unbind/rebind cycle when it reappears (even same-id).
        if (savedOut && !matchOut) liveRoutingState.sinkNeedsRebind = true;
        // Track (re)appearance time: a just-replugged USB device enumerates
        // before CoreAudio can open a clean stream; the ladder waits for a
        // short settle window before binding (see waitForOutputSettle).
        const presentNow = !!matchOut;
        if (presentNow && !liveRoutingState.outputPresentPrev) {
          liveRoutingState.outputAppearedTs = Date.now();
          wedgeLog("output-appeared", { deviceId: matchOut.deviceId });
        }
        liveRoutingState.outputPresentPrev = presentNow;
        if (matchOut && matchOut.deviceId !== "default") {
          outputSel.value = matchOut.deviceId;
          const ctxNow = audioEngine.ctx;
          if (ctxNow && "setSinkId" in ctxNow && (ctxNow.sinkId !== matchOut.deviceId || liveRoutingState.sinkNeedsRebind)) {
            requestAudioRecovery("device-list");
          }
        }
        const note = liveEl("liveOutputNote");
        if (note) note.textContent = sinkSupported
          ? "Output device (Chromium)"
          : "Output selection needs Chromium — using system default";
      }

      // Watchdog + sinkchange listeners attach once the context exists
      // (ensureCtxWatchdog owns both; sinkchange never triggers a refresh).
      ensureCtxWatchdog();

      // Active input vanished (unplugged): keep intent, go to waiting so
      // replug (devicechange or retry) restarts without a button press.
      if (liveRoutingState.active && liveRoutingState.activeDeviceId) {
        const stillThere = devices.some((d) => d.kind === "audioinput" && d.deviceId === liveRoutingState.activeDeviceId);
        if (!stillThere) {
          stopLiveInput({ keepIntent: true });
          setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
          scheduleLiveRestart();
        }
      }
    }

    function updateLiveLatencyReadout() {
      const readout = liveEl("liveLatencyReadout");
      const note = liveEl("liveCtxReloadNote");
      const ctx = audioEngine.ctx;
      if (readout) {
        if (!ctx) {
          readout.textContent = "Context not created yet";
        } else {
          const baseMs = ((ctx.baseLatency || 0) * 1000).toFixed(1);
          const outMs = ctx.outputLatency != null ? (ctx.outputLatency * 1000).toFixed(1) : "n/a";
          const total = ctx.outputLatency != null ? (((ctx.baseLatency || 0) + ctx.outputLatency) * 1000).toFixed(1) : "n/a";
          readout.textContent = `ctx ${ctx.sampleRate} Hz · base ${baseMs} ms · out ${outMs} ms · ≈${total} ms`;
        }
      }
      if (note) {
        const srSel = liveEl("liveCtxSampleRateSelect");
        const lhSel = liveEl("liveLatencyHintSelect");
        const applied = audioEngine.ctxPrefsApplied;
        const mismatch = ctx && applied && srSel && lhSel && (
          parseInt(srSel.value, 10) !== applied.sampleRate ||
          lhSel.value !== applied.latencyHint);
        note.classList.toggle("hidden", !mismatch);
        if (mismatch) note.textContent = "Sample-rate/latency changes apply on reload (the audio context is created once).";
      }
    }

    function applyLiveOutputSink() {
      const sel = liveEl("liveOutputSelect");
      const ctx = audioEngine.ctx;
      if (!sel || !ctx || !("setSinkId" in ctx)) return Promise.resolve(false);
      const deviceId = sel.value || "";
      const opt = sel.selectedOptions?.[0];
      const label = opt?.dataset?.deviceLabel || opt?.textContent || "";
      return enqueueSinkOp("manual-sink", async () => {
        const r = await doSetSink(deviceId);
        if (r.ok) {
          liveRoutingState.sinkNeedsRebind = false;
          liveRoutingState.sinkRebindFailCount = 0;
          saveLivePrefs({
            outputDevice: deviceId ? { deviceId, label, groupId: opt?.dataset?.groupId || "" } : null,
            outputLabel: deviceId ? label : ""
          });
          wedgeLog("manual-sink-ok", { deviceId });
        } else {
          // Keep the previously remembered device (never wipe the pref on a
          // failed switch). A failed Chromium switch leaves the ctx suspended
          // with rendering stopped on the old destination — resume heals it.
          wedgeLog("manual-sink-failed", { deviceId, errorName: r.errorName });
          await doResume();
          const cur = audioEngine.ctx;
          if (sel && cur) sel.value = cur.sinkId || "";
          showToast(`Output device switch failed (${r.errorName}): kept previous output.`, "error");
        }
        updateLiveLatencyReadout();
        if (liveRoutingState.wantActive && audioEngine.ctx?.state !== "running" && !liveRoutingState.autoSuspended) {
          armGestureResume();
        }
        return r.ok;
      });
    }

    async function startLiveInput(opts = {}) {
      if (liveRoutingState.busy || liveRoutingState.active) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        showToast("Live input needs getUserMedia (HTTPS or localhost, Chromium recommended).", "error");
        return;
      }
      if (typeof mushraState !== "undefined" && mushraState.active) {
        showToast("Live input is unavailable during a MUSHRA session — end or leave the MUSHRA tab first.", "error");
        return;
      }
      liveRoutingState.busy = true;
      liveRoutingState.wantActive = true;
      // Explicit start supersedes an idle auto-suspend (resumeLiveContext
      // otherwise refuses to resume an auto-suspended context).
      liveRoutingState.autoSuspended = false;
      setLiveRoutingStatus("Requesting device…", false);
      try {
        const ctx = ensureAudioContextInitialized();
        const prefs = readLiveCtxPrefs();
        const sel = liveEl("liveInputSelect");
        // Resolve the remembered device by identity; if it is currently
        // absent (unplugged), wait for it instead of failing — the retry
        // loop (scheduleLiveRestart) picks it up when it reappears.
        let enumerated = [];
        try { enumerated = await navigator.mediaDevices.enumerateDevices(); } catch (_) {}
        const savedIn = getSavedInputIdentity();
        const savedMatch = matchLiveDevice(enumerated, "audioinput", savedIn);
        if (savedIn && enumerated.length > 0 && !savedMatch) {
          setLiveRoutingStatus(`Waiting for ${savedIn.label || "input device"}…`, false);
          scheduleLiveRestart();
          return;
        }
        const deviceId = savedMatch?.deviceId || sel?.value || "";
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: deviceId ? { exact: deviceId } : undefined,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 2,
            sampleRate: { ideal: prefs.sampleRate }
          }
        });
        const track = stream.getAudioTracks()[0];
        liveRoutingState.inputLabel = track?.label || sel?.selectedOptions?.[0]?.textContent || "";
        try { liveRoutingState.activeDeviceId = track?.getSettings?.().deviceId || deviceId || ""; }
        catch (_) { liveRoutingState.activeDeviceId = deviceId || ""; }
        saveLivePrefs({ inputLabel: liveRoutingState.inputLabel, inputDeviceId: liveRoutingState.activeDeviceId || deviceId });

        const sourceNode = ctx.createMediaStreamSource(stream);
        const gainNode = ctx.createGain();
        const gainDb = parseFloat(liveEl("liveInputGainSlider")?.value ?? "0") || 0;
        gainNode.gain.value = Math.pow(10.0, gainDb / 20.0);
        sourceNode.connect(gainNode);
        gainNode.connect(audioEngine.dspInputBus);
        gainNode.connect(audioEngine.dryBypassGain);

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        gainNode.connect(analyser);
        liveRoutingState.analyserConnected = true;

        liveRoutingState.stream = stream;
        liveRoutingState.sourceNode = sourceNode;
        liveRoutingState.gainNode = gainNode;
        liveRoutingState.analyser = analyser;
        liveRoutingState.analyserBuf = new Float32Array(analyser.fftSize);
        liveRoutingState.active = true;

        if (track) {
          track.addEventListener("ended", () => {
            if (liveRoutingState.stream === stream && liveRoutingState.wantActive) {
              stopLiveInput({ keepIntent: true });
              setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
              scheduleLiveRestart();
            }
          });
        }

        // File element is paused while live dominates (saves CPU; the
        // element source stays connected and silent).
        if (!audioEl.paused) audioEl.pause();

        // Feedback guard: a physical microphone routed to speakers can
        // howl — force the safety limiter on unless the (virtual) input
        // looks like BlackHole.
        if (!/blackhole/i.test(liveRoutingState.inputLabel) && !audioEngine.limiterEnabled) {
          liveEl("audioLimiterBtn")?.click();
          showToast("Live input is not BlackHole — safety limiter enabled (feedback protection).", "warn");
        }

        liveRoutingState.lastActivityTs = performance.now();
        liveRoutingState.restartAttempt = 0;
        saveLivePrefs({ liveWasActive: true });
        refreshWakeLock();
        await refreshLiveDeviceLists();
        persistSelectionIdentities();
        // Device switch (unplug/replug) suspends the context in Chrome and
        // can leave the sink stream dead; run the verified recovery ladder
        // now that stream + sink are in place, with gesture fallback. When
        // called from the ladder's recreation rung this returns immediately
        // (coalesced) and the ctx identity check below bails out.
        ensureCtxWatchdog();
        await requestAudioRecovery(opts?.fromRecreation ? "start-recreated" : "start");
        if (!audioEngine.ctx || audioEngine.ctx !== ctx) {
          // Context was recreated during recovery; the recreation path
          // already reattached the live stream on the new context.
          wedgeLog("start-ctx-replaced", { fromRecreation: !!opts?.fromRecreation });
          return;
        }
        if (audioEngine.ctx.state !== "running") armGestureResume();
        startLiveInputMeterLoop();
        if (typeof wakeAudioMeterLoop === "function") wakeAudioMeterLoop();
        updateLiveLatencyReadout();
        setLiveRoutingStatus(`Live: ${liveRoutingState.inputLabel || "audio input"}`, true);
        showToast(`Live input: ${liveRoutingState.inputLabel || "audio input"} — route app audio to the matching virtual device output.`, "success");
      } catch (err) {
        const name = err?.name || "";
        if ((name === "NotFoundError" || name === "OverconstrainedError") && liveRoutingState.wantActive) {
          // Device absent (unplugged): wait quietly and retry on replug.
          setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
          scheduleLiveRestart();
        } else if (name === "NotAllowedError") {
          liveRoutingState.wantActive = false;
          saveLivePrefs({ liveWasActive: false });
          showToast("Live input failed: Microphone permission denied — allow it in the browser site settings (see the mic prompt).", "error");
          setLiveRoutingStatus("Live input idle", false);
        } else {
          showToast(`Live input failed: ${err?.message || String(err)}`, "error");
          setLiveRoutingStatus("Live input idle", false);
        }
      } finally {
        liveRoutingState.busy = false;
        if (liveRoutingState.active) {
          const suspended = audioEngine.ctx?.state === "suspended";
          setLiveRoutingStatus(suspended
            ? `Live: ${liveRoutingState.inputLabel || "audio input"} (suspended — click anywhere to resume)`
            : `Live: ${liveRoutingState.inputLabel || "audio input"}`, true);
        } else if (liveRoutingState.wantActive) {
          setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
          // Transient failures (device busy, aborted) keep intent: keep
          // the backoff retry loop alive (no-op if a retry is pending).
          scheduleLiveRestart();
        } else {
          setLiveRoutingStatus("Live input idle", false);
        }
      }
    }

    // Driven by the main audio meter timer chain (js/audio-engine.js calls
    // this each meter frame) instead of a second 30 fps timeout chain. The
    // main chain runs whenever live input is active (wakeAudioMeterLoop), so
    // readout cadence still follows window.__liveMeterFps.
    let liveInputMeterHooked = false;
    const liveInputDbEl = liveEl("liveInputDb");
    let liveInputLastDbText = null;
    function startLiveInputMeterLoop() {
      if (liveInputMeterHooked) return;
      liveInputMeterHooked = true;
      window.__liveInputMeterTick = (ts) => {
        if (!liveRoutingState.active) return;
        if (!liveRoutingState.analyser) return;
        // Input analyser only feeds the Live-tab readout: disconnect it
        // while another tab is shown so it costs no render-thread work.
        const liveTabNow = (window.__uiActiveTab || "analyze") === "live";
        if (!liveTabNow && liveRoutingState.analyserConnected) {
          try { liveRoutingState.gainNode?.disconnect(liveRoutingState.analyser); } catch (_) {}
          liveRoutingState.analyserConnected = false;
        }
        if (liveTabNow && !liveRoutingState.analyserConnected) {
          try { liveRoutingState.gainNode?.connect(liveRoutingState.analyser); } catch (_) {}
          liveRoutingState.analyserConnected = true;
        }
        if (!liveRoutingState.analyserConnected) return;
        liveRoutingState.lastMeterTs = ts;
        liveRoutingState.meterFrames++;
        liveRoutingState.analyser.getFloatTimeDomainData(liveRoutingState.analyserBuf);
        let peak = 0;
        for (let i = 0; i < liveRoutingState.analyserBuf.length; i++) {
          const a = Math.abs(liveRoutingState.analyserBuf[i]);
          if (a > peak) peak = a;
        }
        if (liveInputDbEl && ts - (liveRoutingState.lastMeterTextTs || 0) >= 100) {
          liveRoutingState.lastMeterTextTs = ts;
          const db = peak > 1e-6 ? 20.0 * Math.log10(peak) : -96;
          const txt = `in ${db <= -90 ? "-∞" : db.toFixed(1) + " dBFS"}`;
          if (txt !== liveInputLastDbText) { liveInputLastDbText = txt; liveInputDbEl.textContent = txt; }
        }
      };
    }

    // opts.keepIntent: teardown for unplug/restart paths — live intent
    // (wantActive + persisted liveWasActive) survives so replug restarts.
    function stopLiveInput(opts = {}) {
      const keepIntent = !!opts.keepIntent;
      if (!keepIntent) {
        liveRoutingState.wantActive = false;
        liveRoutingState.restartAttempt = 0;
        if (liveRoutingState.restartTimer) {
          clearTimeout(liveRoutingState.restartTimer);
          liveRoutingState.restartTimer = null;
        }
        saveLivePrefs({ liveWasActive: false });
      }
      if (!liveRoutingState.active) {
        if (!keepIntent) setLiveRoutingStatus("Live input idle", false);
        return;
      }
      const ctx = audioEngine.ctx;
      const gainNode = liveRoutingState.gainNode;
      const sourceNode = liveRoutingState.sourceNode;
      const stream = liveRoutingState.stream;
      liveRoutingState.active = false;
      liveRoutingState.stream = null;
      liveRoutingState.sourceNode = null;
      liveRoutingState.gainNode = null;
      liveRoutingState.analyser = null;
      const dbEl = liveEl("liveInputDb");
      if (dbEl) dbEl.textContent = "in -∞ dBFS";
      if (ctx && gainNode) {
        try { gainNode.gain.setTargetAtTime(0, ctx.currentTime, 0.015); } catch (_) {}
        setTimeout(() => {
          try { gainNode.disconnect(); } catch (_) {}
          try { sourceNode?.disconnect(); } catch (_) {}
        }, 80);
      }
      if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      liveRoutingState.lastActivityTs = performance.now();
      liveRoutingState.analyserConnected = false;
      liveRoutingState.activeDeviceId = "";
      refreshWakeLock();
      if (!keepIntent) setLiveRoutingStatus("Live input idle", false);
    }

    // Stream restart for settings that only apply to a fresh stream
    // (input device). Gain patches live; output sink switches live;
    // context rate/latency apply on reload (auto-start then reopens).
    function restartLiveInput() {
      if (liveRoutingState.busy) return;
      if (liveRoutingState.active) stopLiveInput({ keepIntent: true });
      startLiveInput();
    }

    // Auto-start after reload when the previous session left live input on
    // (persisted liveWasActive). Permission previously granted = no prompt;
    // a suspended context (autoplay policy) resumes on first gesture.
    function maybeAutoStartLiveInput() {
      if (!loadLivePrefs().liveWasActive) return;
      let savedTab = "";
      try { savedTab = localStorage.getItem("biriUiActiveTab") || ""; } catch (_) {}
      if (savedTab === "mushra" || (window.__uiActiveTab || "") === "mushra") return;
      armGestureResume();
      setTimeout(() => {
        if (liveRoutingState.active || liveRoutingState.busy) return;
        // startLiveInput manages intent: absent device -> waiting + retry;
        // permission denied -> intent cleared there.
        startLiveInput();
      }, 600);
    }

    function initLiveRoutingUi() {
      const toggleBtn = liveEl("liveInputToggleBtn");
      const refreshBtn = liveEl("liveInputRefreshBtn");
      const gainSlider = liveEl("liveInputGainSlider");
      const gainLabel = liveEl("liveInputGainLabel");
      const outputSel = liveEl("liveOutputSelect");
      const srSel = liveEl("liveCtxSampleRateSelect");
      const lhSel = liveEl("liveLatencyHintSelect");
      if (!toggleBtn) return;

      const prefs = loadLivePrefs();
      if (gainSlider && isFinite(prefs.inputGainDb)) {
        gainSlider.value = String(prefs.inputGainDb);
        if (gainLabel) gainLabel.textContent = `${Number(prefs.inputGainDb) >= 0 ? "+" : ""}${Number(prefs.inputGainDb).toFixed(1)} dB`;
      }

      toggleBtn.addEventListener("click", () => {
        if (liveRoutingState.active || liveRoutingState.wantActive) stopLiveInput();
        else startLiveInput();
      });
      liveEl("liveResetAudioBtn")?.addEventListener("click", () => {
        liveRoutingState.autoSuspended = false;
        liveRoutingState.lastRecreateTs = 0;
        liveRoutingState.sinkNeedsRebind = true;
        requestAudioRecovery("manual-reset").then((ok) => {
          showToast(ok ? "Audio output reset: sound path verified." : "Audio output reset failed — see console dumpWedgeLog().", ok ? "success" : "error");
        });
      });
      refreshBtn?.addEventListener("click", () => {
        refreshLiveDeviceLists().then(() => showToast("Audio device list refreshed.", "info"));
      });
      gainSlider?.addEventListener("input", (e) => {
        const db = parseFloat(e.target.value) || 0;
        if (gainLabel) gainLabel.textContent = `${db >= 0 ? "+" : ""}${db.toFixed(1)} dB`;
        saveLivePrefs({ inputGainDb: db });
        if (audioEngine.ctx && liveRoutingState.gainNode) {
          liveRoutingState.gainNode.gain.setTargetAtTime(Math.pow(10.0, db / 20.0), audioEngine.ctx.currentTime, 0.015);
        }
      });
      outputSel?.addEventListener("change", () => { applyLiveOutputSink(); });
      const inputSel = liveEl("liveInputSelect");
      inputSel?.addEventListener("change", () => {
        persistSelectionIdentities();
        if (liveRoutingState.active || liveRoutingState.wantActive) restartLiveInput();
      });
      const onCtxPrefChange = () => {
        if (typeof saveSettingsNow === "function") saveSettingsNow();
        updateLiveLatencyReadout();
      };
      srSel?.addEventListener("change", onCtxPrefChange);
      lhSel?.addEventListener("change", onCtxPrefChange);

      if (navigator.mediaDevices?.addEventListener) {
        navigator.mediaDevices.addEventListener("devicechange", async () => {
          // Device replug can leave the sink stream dead while ctx looks
          // healthy; force a single rebind on the next refresh when audio should flow.
          if (liveRoutingState.wantActive || !audioEl.paused) {
            liveRoutingState.sinkNeedsRebind = true;
          }
          await refreshLiveDeviceLists();
          // Replug while waiting: start immediately (the backoff retry
          // would also catch it within a few seconds).
          if (liveRoutingState.wantActive && !liveRoutingState.active && !liveRoutingState.busy) {
            startLiveInput();
          }
        });
      }
      // Restore the saved output sink once the (single) context exists.
      const restoreSink = setInterval(() => {
        if (!audioEngine.ctx) return;
        clearInterval(restoreSink);
        if (audioEngine.ctx && !("sinkchange" in audioEngine.ctx)) {
          // sinkchange unsupported here; still try the saved label.
        }
        if (audioEngine.ctx && "setSinkId" in audioEngine.ctx && loadLivePrefs().outputLabel) {
          if (outputSel && outputSel.value) applyLiveOutputSink();
        }
        updateLiveLatencyReadout();
      }, 400);

      refreshLiveDeviceLists();
      updateLiveLatencyReadout();
      setLiveRoutingStatus("Live input idle", false);
    }

    // =========================================================================
    // POWER / PERFORMANCE SETTINGS + LIVE DETAILS INSTRUMENTATION
    // =========================================================================
    function effectiveLiveMeterFps() {
      const prefs = loadLivePrefs();
      let fps = parseInt(prefs.meterFps, 10);
      if (![60, 30, 10].includes(fps)) fps = 30;
      const b = liveRoutingState.battery;
      if (prefs.powerSaver && b && !b.charging) fps = Math.min(fps, 10);
      return fps;
    }

    function applyLiveMeterFps() {
      window.__liveMeterFps = effectiveLiveMeterFps();
    }

    async function refreshWakeLock() {
      const want = loadLivePrefs().keepAwake && liveRoutingState.active;
      try {
        if (want && !liveRoutingState.wakeLock && navigator.wakeLock) {
          liveRoutingState.wakeLock = await navigator.wakeLock.request("screen");
          liveRoutingState.wakeLock.addEventListener("release", () => { liveRoutingState.wakeLock = null; });
        } else if (!want && liveRoutingState.wakeLock) {
          await liveRoutingState.wakeLock.release();
          liveRoutingState.wakeLock = null;
        }
      } catch (_) { liveRoutingState.wakeLock = null; }
    }

    function maybeAutoSuspendContext() {
      const ctx = audioEngine.ctx;
      const idleMs = performance.now() - (liveRoutingState.lastActivityTs || 0);
      let should = null;
      if (typeof appShouldAutoSuspend === "function") {
        should = appShouldAutoSuspend(!!ctx && ctx.state === "running", loadLivePrefs().suspendIdle !== false, liveRoutingState.active, audioEl.paused, idleMs);
      }
      if (should === null) {
        should = !!ctx && ctx.state === "running" && loadLivePrefs().suspendIdle !== false && !liveRoutingState.active && !!audioEl.paused && idleMs >= 60000;
      }
      if (!should) return;
      ctx.suspend().then(() => {
        // Conditions may have changed while suspend() was in flight
        // (live started / playback began): undo instead of flagging.
        if (liveRoutingState.active || !audioEl.paused) ctx.resume().catch(() => {});
        else liveRoutingState.autoSuspended = true;
      }).catch(() => {});
    }

    function resumeAutoSuspendedContext() {
      if (!liveRoutingState.autoSuspended) return;
      liveRoutingState.autoSuspended = false;
      audioEngine.ctx?.resume().catch(() => {});
    }

    const liveDetailCache = {};
    function setLiveDetail(id, txt) {
      if (liveDetailCache[id] === txt) return;
      liveDetailCache[id] = txt;
      const el = liveEl(id);
      if (el) el.textContent = txt;
    }

    // Rung 5 (last resort, runs inside the ladder with the coordinator lock
    // held): recreate the AudioContext + graph. This is the in-page
    // equivalent of the browser restart that used to be required. Safe for
    // live input (stream reattaches); REFUSED while file playback is active
    // on a real media-element source (an <audio> element can only bind to
    // its first context — recreating would silently kill file audio).
    async function recoverByContextRecreationInternal() {
      const wasLive = liveRoutingState.wantActive || liveRoutingState.active;
      const fileWasPlaying = !audioEl.paused && !audioEl.ended;
      wedgeLog("recreate-start", { wasLive, fileWasPlaying, dummy: !!audioEngine.mediaSourceIsDummy });
      if (fileWasPlaying && audioEngine.mediaSource && !audioEngine.mediaSourceIsDummy) {
        wedgeLog("recreate-refused-file", {});
        showToast("Audio output stalled during file playback — reload the page to restore it (live monitoring has been reset).", "warn");
        return false;
      }
      if (!wasLive && !fileWasPlaying) return false;
      // One recreation per 10 s per wedge episode: repeated recreations in a
      // pending-rerun loop churn contexts without getting closer to sound.
      // The manual Reset button clears this cooldown.
      const nowTs = Date.now();
      if (liveRoutingState.lastRecreateTs && nowTs - liveRoutingState.lastRecreateTs < 10000) {
        wedgeLog("recreate-cooldown", { sinceMs: nowTs - liveRoutingState.lastRecreateTs });
        return false;
      }
      liveRoutingState.lastRecreateTs = nowTs;
      try {
        if (wasLive) stopLiveInput({ keepIntent: true });
        await liveSleep(150);
        await recreateAudioEngineContext();
        liveRoutingState.ctxWatchdogAttached = false;
        liveRoutingState.sinkListenerAttached = false;
        ensureCtxWatchdog();
        await refreshLiveDeviceLists();
        const info = await resolveTargetSinkId();
        if (info.targetId && (audioEngine.ctx?.sinkId || "") !== info.targetId) {
          const r = await doSetSink(info.targetId);
          if (!r.ok) await doResume();
        }
        if (audioEngine.ctx?.state !== "running") await doResume();
        if (wasLive) await startLiveInput({ fromRecreation: true });
        const v = await probeFlow("post-recreate", 400);
        if (audioEngine.mediaSourceIsDummy) {
          showToast("Audio engine was reset after a wedge; file playback needs a page refresh. Live input was restored.", "warn");
        }
        wedgeLog("recreate-end", { verified: !!v.ok });
        return !!v.ok;
      } catch (err) {
        wedgeLog("recreate-error", { error: err?.name || String(err) });
        showToast("Audio recovery failed — refresh the page if sound is missing.", "error");
        return false;
      }
    }

    // Kept name for compatibility: routes through the coordinator ladder.
    async function recoverByContextRecreation() {
      return requestAudioRecovery("recreate-request");
    }

    async function recoverAudioWedge() {
      liveRoutingState.sinkNeedsRebind = true;
      return requestAudioRecovery("wedge-manual");
    }

    // Called every 1 s from the details interval (and directly by tests).
    // Wedge = audio should be flowing but is not, in any of three guises:
    //   a) ctx suspended/interrupted (incl. the state a FAILED Chromium
    //      setSinkId leaves behind) while live/file should be playing;
    //   b) ctx "running" but currentTime frozen (renderer stopped);
    //   c) currentTime advancing but getOutputTimestamp().contextTime
    //      frozen (destination not pulling frames).
    // Two consecutive stuck samples trigger the coordinator ladder.
    // Wedge classification lives in app-core (wedge_decide); JS owns the
    // detector state writes, logging and the recovery ladder. The inline
    // classifier below mirrors it exactly as the bootstrap fallback.
    function wedgeClassifyJs(gateOpen, stateCode, hasLast, advanced, wallDelta, outTsDelta, stuckCount, busy, sinceRecovery) {
      if (!gateOpen) return 0;
      let stuck = false;
      if (stateCode === 1) stuck = true;
      else if (stateCode === 0) {
        if (!hasLast) return 1;
        if (advanced < 0.05) stuck = true;
        else if (wallDelta >= 400 && isFinite(outTsDelta) && outTsDelta < 0.02) stuck = true;
      } else return 0;
      if (!stuck) return 0;
      if (stuckCount + 1 < 2) return 2;
      if (busy) return 2;
      if (sinceRecovery < 8000) return 2;
      return 3;
    }
    function detectAndRecoverWedge() {
      const ctx = audioEngine.ctx;
      const shouldFlow = liveRoutingState.active || (!audioEl.paused && !audioEl.ended);
      const reset = () => {
        liveRoutingState.wedgeStuckCount = 0;
        liveRoutingState.wedgeLastTime = null;
        liveRoutingState.wedgeLastContextTime = null;
        liveRoutingState.wedgeLastSampleTs = 0;
      };
      const gateOpen = shouldFlow && !!ctx && ctx.state !== "closed" && !liveRoutingState.autoSuspended;
      if (!gateOpen) {
        reset();
        return;
      }
      const wallNow = performance.now();
      const wallDelta = liveRoutingState.wedgeLastSampleTs ? wallNow - liveRoutingState.wedgeLastSampleTs : 0;
      const stateCode = ctx.state === "running" ? 0 : (ctx.state === "suspended" || ctx.state === "interrupted") ? 1 : 2;
      const hasLast = liveRoutingState.wedgeLastTime != null;
      const advanced = stateCode === 0 && hasLast ? ctx.currentTime - liveRoutingState.wedgeLastTime : 0;
      // The ~1 s output-timestamp check reads (and stores) contextTime
      // exactly as before; only the classification moved to app-core.
      let outTsDelta = NaN;
      if (stateCode === 0 && hasLast && advanced >= 0.05 && wallDelta >= 400) {
        try {
          const ct = ctx.getOutputTimestamp().contextTime;
          const lastCt = liveRoutingState.wedgeLastContextTime;
          liveRoutingState.wedgeLastContextTime = ct;
          if (lastCt != null) outTsDelta = ct - lastCt;
        } catch (_) {}
      }
      const busy = !!(liveRoutingState.wedgeRecoveryInFlight || liveRoutingState.recoveryPromise || liveRoutingState.inRecoveryLadder);
      const sinceRecovery = Date.now() - (liveRoutingState.wedgeLastRecoveryTs || 0);
      let action = null;
      if (typeof appWedgeDecide === "function") {
        action = appWedgeDecide(true, stateCode, hasLast, advanced, wallDelta, outTsDelta, liveRoutingState.wedgeStuckCount || 0, busy, sinceRecovery);
      }
      if (action === null || action === undefined) {
        action = wedgeClassifyJs(true, stateCode, hasLast, advanced, wallDelta, outTsDelta, liveRoutingState.wedgeStuckCount || 0, busy, sinceRecovery);
      }
      if (action === 0) { // RESET (not stuck / unusable state)
        reset();
        return;
      }
      if (action === 1) { // SEED (first running sample)
        liveRoutingState.wedgeLastTime = ctx.currentTime;
        liveRoutingState.wedgeLastSampleTs = wallNow;
        try { liveRoutingState.wedgeLastContextTime = ctx.getOutputTimestamp().contextTime; } catch (_) { liveRoutingState.wedgeLastContextTime = null; }
        return;
      }
      // WAIT (stuck counted) or TRIGGER: apply the sampled-state writes.
      if (stateCode === 1) {
        liveRoutingState.wedgeLastTime = ctx.currentTime;
        liveRoutingState.wedgeLastContextTime = null;
      } else {
        liveRoutingState.wedgeLastTime = ctx.currentTime;
      }
      liveRoutingState.wedgeLastSampleTs = wallNow;
      liveRoutingState.wedgeStuckCount = (liveRoutingState.wedgeStuckCount || 0) + 1;
      if (action !== 3) return;
      // TRIGGER: recovery ladder (busy/8 s gates already applied by the
      // classifier; re-checked here as before).
      if (liveRoutingState.wedgeRecoveryInFlight || liveRoutingState.recoveryPromise || liveRoutingState.inRecoveryLadder) return;
      const ts = Date.now();
      if (ts - (liveRoutingState.wedgeLastRecoveryTs || 0) < 8000) return;
      liveRoutingState.wedgeLastRecoveryTs = ts;
      wedgeLog("detector-trigger", { state: ctx.state, sinkId: ctx.sinkId || "", count: liveRoutingState.wedgeStuckCount });
      liveRoutingState.sinkNeedsRebind = true;
      requestAudioRecovery("detector");
    }

    function refreshLiveDetails() {
      const ctx = audioEngine.ctx;
      // Context line
      if (!ctx) {
        setLiveDetail("liveDetailCtx", "not created");
      } else {
        const totalMs = ctx.outputLatency != null ? (((ctx.baseLatency || 0) + ctx.outputLatency) * 1000).toFixed(1) : "n/a";
        let extra = "";
        try {
          const ps = ctx.playbackStats;
          if (ps && ps.totalFramesCount != null) extra = ` · ${ps.totalFramesCount.toLocaleString()} fr`;
        } catch (_) {}
        setLiveDetail("liveDetailCtx", `${ctx.state} · ${(ctx.sampleRate / 1000).toFixed(1)} kHz · ≈${totalMs} ms${extra}`);
      }
      // Input track actual settings (proves AEC/NS/AGC state)
      const track = liveRoutingState.stream?.getAudioTracks?.()[0];
      if (track) {
        try {
          const s = track.getSettings();
          setLiveDetail("liveDetailInput", `${track.label || "input"} · ${s.sampleRate || "?"} Hz · ${s.channelCount || "?"}ch · AEC ${s.echoCancellation ? "on" : "off"}`);
        } catch (_) {
          setLiveDetail("liveDetailInput", track.label || "input");
        }
      } else {
        setLiveDetail("liveDetailInput", "stopped");
      }
      // Output sink
      if (ctx && "sinkId" in ctx) {
        const outSel = liveEl("liveOutputSelect");
        const lbl = ctx.sinkId
          ? (outSel?.selectedOptions?.[0]?.dataset?.deviceLabel || outSel?.selectedOptions?.[0]?.textContent || ctx.sinkId)
          : "system default";
        setLiveDetail("liveDetailOutput", String(lbl).slice(0, 44));
      } else {
        setLiveDetail("liveDetailOutput", "system default");
      }
      // DSP engine (upstream WASM via js/briq-worklet.js, or WebAudio mirror fallback)
      const ei = audioEngine.engineInfo;
      if (!ei) {
        setLiveDetail("liveDetailEngine", "—");
      } else if (ei.kind === "worklet") {
        const ctxExtraMs = ctx ? (((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000) : 0;
        const totMs = (ei.latencyMs || 0) + ctxExtraMs;
        setLiveDetail("liveDetailEngine", `briq WASM ${ei.version} (${ei.variant}) · ${ei.effects} eff · lat ${ei.latencyMs ? ei.latencyMs.toFixed(1) + " ms" : "0 ms"} · tot ~${totMs.toFixed(1)} ms${ei.irFrames ? ` · IR ${ei.irFrames}` : ""}`);
      } else {
        setLiveDetail("liveDetailEngine", `WebAudio fallback${ei.reason ? ` — ${ei.reason}` : ""}`);
      }
      if (state.upmix71?.enabled) {
        const ub = (typeof upmix71StageBackend === "function") ? upmix71StageBackend() : null;
        setLiveDetail("liveDetailEngine", `${document.getElementById("liveDetailEngine")?.textContent || ""} · Virtual Surround exp${ub ? ` (${ub})` : ""}`);
      }
      // DSP graph stats
      const branch = audioEngine.activeBranch;
      if (branch) {
        const patchKeys = audioEngine.activePatch ? Object.keys(audioEngine.activePatch).filter((k) => audioEngine.activePatch[k]).length : 0;
        setLiveDetail("liveDetailGraph", `${branch.nodes.length} nodes · rebuild #${audioEngine.rebuildSeq} · ${patchKeys} patch pts`);
      } else {
        setLiveDetail("liveDetailGraph", "—");
      }
      maybeAutoSuspendContext();
    }

    // Cached-value guards (like setLiveDetail): this runs every 1 s while
    // the Live tab is shown; unguarded writes feed style recalc and the
    // Tailwind runtime observer even when nothing changed.
    const liveLabelCache = {};
    function setLiveLabel(id, txt) {
      if (!id || liveLabelCache[id] === txt) return;
      liveLabelCache[id] = txt;
      const el = liveEl(id);
      if (el && el.textContent !== txt) el.textContent = txt;
    }
    function setLiveClass(id, cls) {
      if (!id || liveLabelCache[id] === cls) return;
      liveLabelCache[id] = cls;
      const el = liveEl(id);
      if (el && el.className !== cls) el.className = cls;
    }
    function refreshLiveControlLabels() {
      setLiveLabel("liveOutVolLabel", audioEngine.muted
        ? "MUTE"
        : `${audioEngine.outputGainDb >= 0 ? "+" : ""}${audioEngine.outputGainDb.toFixed(1)} dB`);
      const volSlider = liveEl("liveOutVolSlider");
      if (volSlider && document.activeElement !== volSlider) volSlider.value = String(audioEngine.outputGainDb);
      setLiveLabel("liveMuteBtn", audioEngine.muted ? "Unmute" : "Mute");
      setLiveLabel("liveDspToggleLabel", audioEngine.dspActive ? "DSP on" : "DSP bypassed");
      setLiveClass("liveDspToggleDot", "w-2 h-2 " + (audioEngine.dspActive
        ? "bg-ink"
        : "bg-warn"));
      setLiveClass("liveDspToggleBtn", "lg-btn px-3 py-1.5 text-xs font-semibold flex items-center gap-1.5 " + (audioEngine.dspActive ? "lg-btn-on" : "lg-btn-amber"));
      setLiveLabel("liveLimiterBtn", audioEngine.limiterEnabled ? "Limiter on" : "Limiter off");
      setLiveClass("liveLimiterBtnCls", audioEngine.limiterEnabled
        ? "lg-btn lg-btn-on px-3 py-1.5 text-xs tabular-nums"
        : "lg-btn px-3 py-1.5 text-xs tabular-nums text-ink-2");
      const limBtn = liveEl("liveLimiterBtn");
      if (limBtn && limBtn.className !== liveLabelCache.liveLimiterBtnCls) {
        limBtn.className = liveLabelCache.liveLimiterBtnCls;
      }
    }

    function initLivePowerAndDetails() {
      const prefs = loadLivePrefs();
      const rateSel = liveEl("liveMeterRateSelect");
      const saverChk = liveEl("livePowerSaverCheck");
      const awakeChk = liveEl("liveKeepAwakeCheck");
      const suspendChk = liveEl("liveSuspendIdleCheck");
      const irLatSel = liveEl("liveIrLatencySelect");
      if (irLatSel && [0, 128, 256, 512, 1024].includes(parseInt(prefs.irLatency, 10))) irLatSel.value = String(parseInt(prefs.irLatency, 10));
      if (rateSel && [60, 30, 10].includes(parseInt(prefs.meterFps, 10))) rateSel.value = String(prefs.meterFps);
      if (saverChk) saverChk.checked = !!prefs.powerSaver;
      if (awakeChk) awakeChk.checked = !!prefs.keepAwake;
      if (suspendChk) suspendChk.checked = prefs.suspendIdle !== false;
      liveRoutingState.lastActivityTs = performance.now();

      try {
        if (navigator.getBattery) {
          navigator.getBattery().then((b) => {
            liveRoutingState.battery = b;
            const onBattChange = () => { applyLiveMeterFps(); refreshLiveDetails(); };
            b.addEventListener("chargingchange", onBattChange);
            b.addEventListener("levelchange", onBattChange);
          }).catch(() => {});
        }
      } catch (_) {}

      rateSel?.addEventListener("change", () => {
        saveLivePrefs({ meterFps: parseInt(rateSel.value, 10) || 30 });
        applyLiveMeterFps();
        refreshLiveDetails();
      });
      saverChk?.addEventListener("change", () => {
        saveLivePrefs({ powerSaver: !!saverChk.checked });
        applyLiveMeterFps();
        refreshLiveDetails();
      });
      irLatSel?.addEventListener("change", () => {
        // Persisted override read by the js/briq-worklet.js converter; null = preset value.
        const v = irLatSel.value === "preset" ? null : parseInt(irLatSel.value, 10);
        saveLivePrefs({ irLatency: v });
        if (typeof scheduleAudioDspUpdate === "function") scheduleAudioDspUpdate();
        refreshLiveDetails();
      });
      awakeChk?.addEventListener("change", () => {
        saveLivePrefs({ keepAwake: !!awakeChk.checked });
        refreshWakeLock();
      });
      suspendChk?.addEventListener("change", () => {
        saveLivePrefs({ suspendIdle: !!suspendChk.checked });
        liveRoutingState.lastActivityTs = performance.now();
        if (!suspendChk.checked) resumeAutoSuspendedContext();
      });

      audioEl.addEventListener("play", () => { liveRoutingState.lastActivityTs = performance.now(); resumeAutoSuspendedContext(); });
      audioEl.addEventListener("pause", () => { liveRoutingState.lastActivityTs = performance.now(); });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          if (loadLivePrefs().suspendIdle !== false && !liveRoutingState.active && audioEl.paused && audioEngine.ctx?.state === "running") {
            const ctxNow = audioEngine.ctx;
            ctxNow.suspend().then(() => {
              if (document.visibilityState !== "hidden" || liveRoutingState.active || !audioEl.paused) ctxNow.resume().catch(() => {});
              else liveRoutingState.autoSuspended = true;
            }).catch(() => {});
          }
        } else {
          resumeAutoSuspendedContext();
          refreshWakeLock();
          // Device switches while hidden can leave a running ctx with a
          // dead sink stream; re-verify when we become visible again.
          if (liveRoutingState.sinkNeedsRebind || (audioEngine.ctx?.state === "suspended" && liveRoutingState.wantActive && !liveRoutingState.autoSuspended)) {
            requestAudioRecovery("visibility");
          }
        }
      });

      // Duplicated player controls (synced through the Analyze-tab handlers)
      const liveMuteBtn = liveEl("liveMuteBtn");
      liveMuteBtn?.addEventListener("click", () => {
        liveEl("audioMuteBtn")?.click();
        refreshLiveControlLabels();
      });
      const liveDspBtn = liveEl("liveDspToggleBtn");
      liveDspBtn?.addEventListener("click", () => {
        liveEl("audioDspToggleBtn")?.click();
        refreshLiveControlLabels();
      });
      const liveLimBtn = liveEl("liveLimiterBtn");
      liveLimBtn?.addEventListener("click", () => {
        liveEl("audioLimiterBtn")?.click();
        refreshLiveControlLabels();
      });
      const liveVol = liveEl("liveOutVolSlider");
      liveVol?.addEventListener("input", (e) => {
        const main = liveEl("audioOutputVolSlider");
        if (main) {
          main.value = e.target.value;
          main.dispatchEvent(new Event("input", { bubbles: true }));
        }
        refreshLiveControlLabels();
      });
      const liveClip = liveEl("liveClipLed");
      liveClip?.addEventListener("click", () => {
        liveEl("audioClipLed")?.click();
        liveClip.className = "lg-pill px-2.5 py-1 text-[11px] tabular-nums font-bold text-mute shrink-0 transition cursor-pointer";
      });

      applyLiveMeterFps();
      refreshLiveControlLabels();
      refreshLiveDetails();
      // DOM readouts only exist on the Live tab; off-tab, only the cheap
      // idle auto-suspend check runs (refreshLiveDetails also calls it, but
      // keeping it here preserves auto-suspend on every tab).
      setInterval(() => {
        detectAndRecoverWedge();
        maybeAutoSuspendContext();
        if ((window.__uiActiveTab || "analyze") === "live") {
          refreshLiveDetails();
          refreshLiveControlLabels();
        }
      }, 1000);
      maybeAutoStartLiveInput();
    }

    window.dumpWedgeLog = dumpWedgeLog;
    initLiveRoutingUi();
    initLivePowerAndDetails();
