    function syncPlayPauseIcons() {
      const playing = !audioEl.paused && !audioEl.ended;
      document.getElementById("iconPlay").classList.toggle("hidden", playing);
      document.getElementById("iconPause").classList.toggle("hidden", !playing);
      document.getElementById("audioTrackDot").className = playing
        ? "w-2.5 h-2.5 bg-ink shrink-0"
        : audioEngine.trackLoaded
          ? "w-2.5 h-2.5 bg-ink shrink-0"
          : "w-2.5 h-2.5 bg-mute shrink-0";
      const mBtn = document.getElementById("mushraPlayPauseBtn");
      if (mBtn) {
        mBtn.textContent = playing ? "Pause Track" : "Play Track";
      }
    }

    function syncAudioTrackSelectors() {
      const topSel = document.getElementById("audioTrackSelect");
      const mushraSel = document.getElementById("mushraTrackSelect");
      const tracks = audioEngine.tracks;
      if (topSel) {
        if (tracks.length > 1) {
          topSel.classList.remove("hidden");
          topSel.innerHTML = tracks.map((t, i) => `<option value="${i}" ${i === audioEngine.activeTrackIdx ? "selected" : ""}>${i + 1}. ${t.name}</option>`).join("");
        } else {
          topSel.classList.add("hidden");
          topSel.innerHTML = "";
        }
      }
      if (mushraSel) {
        if (tracks.length === 0) {
          mushraSel.innerHTML = `<option value="-1">No track loaded</option>`;
        } else {
          mushraSel.innerHTML = tracks.map((t, i) => `<option value="${i}" ${i === audioEngine.activeTrackIdx ? "selected" : ""}>Track ${i + 1}/${tracks.length}: ${t.name}</option>`).join("");
        }
      }
    }

    async function selectAudioTrack(idx, autoPlayIfWasPlaying = true) {
      if (idx < 0 || idx >= audioEngine.tracks.length) return;
      const wasPlaying = autoPlayIfWasPlaying && !audioEl.paused && !audioEl.ended;
      audioEngine.activeTrackIdx = idx;
      // Release cached decodes of non-active tracks: AudioBuffer backing
      // stores are native memory (invisible to JS-heap accounting) and
      // each is ~0.4 MB/s of stereo audio retained forever otherwise.
      // Non-active tracks re-decode on demand (getDecodedTrackBuffer).
      audioEngine.tracks.forEach((t, i) => { if (i !== idx) t.decodedBuffer = null; });
      const track = audioEngine.tracks[idx];
      audioEngine.objectUrl = track.url;
      audioEl.src = track.url;
      audioEl.load();
      audioEngine.trackLoaded = true;

      document.getElementById("audioTrackName").textContent = audioEngine.tracks.length > 1
        ? `[${idx + 1}/${audioEngine.tracks.length}] ${track.name}`
        : track.name;
      document.getElementById("unloadAudioBtn").classList.remove("hidden");
      document.getElementById("audioScrubber").disabled = false;
      document.getElementById("audioCurrentTime").textContent = "00:00";
      document.getElementById("audioScrubFill").style.width = "0%";
      document.getElementById("audioScrubber").value = "0";
      const mScrub = document.getElementById("mushraScrubber");
      if (mScrub) {
        mScrub.disabled = false;
        mScrub.value = "0";
      }
      const mFill = document.getElementById("mushraScrubFill");
      if (mFill) mFill.style.width = "0%";
      const mCur = document.getElementById("mushraCurrentTime");
      if (mCur) mCur.textContent = "00:00";
      syncAudioTrackSelectors();
      syncPlayPauseIcons();

      const ctx = ensureAudioContextInitialized();
      if (typeof mushraState !== "undefined" && mushraState.active && typeof loudnessMatchMushraStimuli === "function") {
        loudnessMatchMushraStimuli();
      }
      if (wasPlaying) {
        if (ctx.state === "suspended") await ctx.resume().catch(() => {});
        audioEl.play().then(() => syncPlayPauseIcons()).catch(() => {});
      }
    }

    function addAudioTrackFiles(fileList) {
      const files = Array.from(fileList || []).filter((f) => f && (f.type.startsWith("audio/") || /\.(flac|mp3|wav|ogg|m4a|aac|opus|webm)$/i.test(f.name)));
      if (files.length === 0) return;
      const firstNewIdx = audioEngine.tracks.length;
      for (const file of files) {
        audioEngine.tracks.push({
          name: file.name,
          url: URL.createObjectURL(file),
          file
        });
      }
      if (audioEngine.activeTrackIdx < 0) {
        selectAudioTrack(firstNewIdx, false);
      } else {
        const cur = audioEngine.tracks[audioEngine.activeTrackIdx];
        document.getElementById("audioTrackName").textContent = audioEngine.tracks.length > 1
          ? `[${audioEngine.activeTrackIdx + 1}/${audioEngine.tracks.length}] ${cur.name}`
          : cur.name;
        syncAudioTrackSelectors();
      }
      showToast(`Added ${files.length} audio test track${files.length === 1 ? "" : "s"} (${audioEngine.tracks.length} total).`, "success");
    }

    // Template test track bundled with the project: load it automatically so
    // playback is ready with no upload step (silent if unavailable).
    (async function loadTemplateTestTrack() {
      try {
        const res = await fetch(encodeURI("test_suite/20 - 看花.flac"));
        if (!res.ok) return;
        const blob = await res.blob();
        if (!blob.size) return;
        const file = new File([blob], "20 - 看花.flac", { type: blob.type || "audio/flac" });
        if (audioEngine.tracks.some((tr) => tr.name === file.name)) return;
        addAudioTrackFiles([file]);
      } catch (err) {
        console.warn("Template test track unavailable:", err);
      }
    })();

    document.getElementById("audioFileInput").addEventListener("change", (e) => {
      if (e.target.files?.length) addAudioTrackFiles(e.target.files);
      e.target.value = "";
    });
    document.getElementById("mushraAddTracksInput").addEventListener("change", (e) => {
      if (e.target.files?.length) addAudioTrackFiles(e.target.files);
      e.target.value = "";
    });
    document.getElementById("audioTrackSelect").addEventListener("change", (e) => {
      selectAudioTrack(parseInt(e.target.value, 10), true);
    });
    document.getElementById("mushraTrackSelect").addEventListener("change", (e) => {
      const idx = parseInt(e.target.value, 10);
      if (idx >= 0) selectAudioTrack(idx, true);
    });
    bindDropZone("audioPlayerSection", (files) => {
      if (files?.length) addAudioTrackFiles(files);
    });
    bindDropZone("mushraStudioSection", (files) => {
      if (files?.length) addAudioTrackFiles(files);
    });

    document.getElementById("unloadAudioBtn").addEventListener("click", () => {
      if (audioEngine.activeTrackIdx >= 0 && audioEngine.activeTrackIdx < audioEngine.tracks.length) {
        const removed = audioEngine.tracks.splice(audioEngine.activeTrackIdx, 1)[0];
        if (removed?.url) URL.revokeObjectURL(removed.url);
      }
      if (audioEngine.tracks.length > 0) {
        const nextIdx = Math.min(audioEngine.activeTrackIdx, audioEngine.tracks.length - 1);
        selectAudioTrack(nextIdx, false);
        showToast("Removed track; switched to next loaded test track.", "info");
        return;
      }
      audioEl.pause();
      audioEl.removeAttribute("src");
      audioEl.load();
      audioEngine.activeTrackIdx = -1;
      audioEngine.objectUrl = null;
      audioEngine.trackLoaded = false;
      state.liveFftActive = false;
      document.getElementById("audioTrackName").textContent = "No track loaded";
      document.getElementById("unloadAudioBtn").classList.add("hidden");
      document.getElementById("audioScrubber").disabled = true;
      document.getElementById("audioScrubber").value = "0";
      document.getElementById("audioScrubFill").style.width = "0%";
      document.getElementById("audioCurrentTime").textContent = "00:00";
      document.getElementById("audioDuration").textContent = "00:00";
      const mScrubU = document.getElementById("mushraScrubber");
      if (mScrubU) { mScrubU.disabled = true; mScrubU.value = "0"; }
      const mFillU = document.getElementById("mushraScrubFill");
      if (mFillU) mFillU.style.width = "0%";
      const mCurU = document.getElementById("mushraCurrentTime");
      if (mCurU) mCurU.textContent = "00:00";
      const mDurU = document.getElementById("mushraDuration");
      if (mDurU) mDurU.textContent = "00:00";
      syncAudioTrackSelectors();
      syncPlayPauseIcons();
      renderCanvas();
      showToast("Unloaded all audio tracks.", "info");
    });

    async function toggleAudioPlayPause() {
      if (!audioEngine.trackLoaded) {
        showToast("Upload an audio file (FLAC, MP3, WAV, etc.) to play.", "warn");
        return;
      }
      const ctx = ensureAudioContextInitialized();
      if (ctx.state === "suspended") await ctx.resume();
      if (audioEl.paused) {
        try {
          await audioEl.play();
        } catch (err) {
          showToast(`Audio playback error: ${err.message}`, "error");
        }
      } else {
        audioEl.pause();
      }
      syncPlayPauseIcons();
    }

    function syncAllScrubbersUI(frac, duration) {
      const pctStr = `${(frac * 100).toFixed(2)}%`;
      const valStr = String(Math.round(frac * 1000));
      const curStr = formatTimeMMSS(frac * duration);
      document.getElementById("audioScrubFill").style.width = pctStr;
      document.getElementById("audioScrubber").value = valStr;
      document.getElementById("audioCurrentTime").textContent = curStr;
      const mFill = document.getElementById("mushraScrubFill");
      if (mFill) mFill.style.width = pctStr;
      const mScrub = document.getElementById("mushraScrubber");
      if (mScrub) mScrub.value = valStr;
      const mCur = document.getElementById("mushraCurrentTime");
      if (mCur) mCur.textContent = curStr;
    }

    function syncLoopButtonsUI() {
      document.getElementById("audioLoopBtn").className = audioEl.loop
        ? "lg-btn lg-btn-on p-2 shrink-0"
        : "lg-btn p-2 text-ink-2 shrink-0";
      const mLoop = document.getElementById("mushraLoopBtn");
      if (mLoop) {
        mLoop.className = audioEl.loop
          ? "lg-btn lg-btn-on p-1.5 shrink-0"
          : "lg-btn p-1.5 text-ink-2 shrink-0";
      }
    }

    document.getElementById("audioPlayPauseBtn").addEventListener("click", toggleAudioPlayPause);
    document.getElementById("audioRestartBtn").addEventListener("click", () => {
      if (!audioEngine.trackLoaded) return;
      audioEl.currentTime = 0;
    });
    document.getElementById("mushraRestartBtn").addEventListener("click", () => {
      if (!audioEngine.trackLoaded) return;
      audioEl.currentTime = 0;
    });
    document.getElementById("audioLoopBtn").addEventListener("click", () => {
      audioEl.loop = !audioEl.loop;
      syncLoopButtonsUI();
    });
    document.getElementById("mushraLoopBtn").addEventListener("click", () => {
      audioEl.loop = !audioEl.loop;
      syncLoopButtonsUI();
    });

    audioEl.addEventListener("loadedmetadata", () => {
      const durStr = formatTimeMMSS(audioEl.duration);
      document.getElementById("audioDuration").textContent = durStr;
      const mDur = document.getElementById("mushraDuration");
      if (mDur) mDur.textContent = durStr;
    });
    audioEl.addEventListener("timeupdate", () => {
      if (audioEngine.isScrubbing || !isFinite(audioEl.duration) || audioEl.duration <= 0) return;
      const frac = Math.max(0, Math.min(1, audioEl.currentTime / audioEl.duration));
      syncAllScrubbersUI(frac, audioEl.duration);
    });
    audioEl.addEventListener("play", () => {
      syncPlayPauseIcons();
      if (typeof wakeAudioMeterLoop === "function") wakeAudioMeterLoop();
    });
    audioEl.addEventListener("pause", syncPlayPauseIcons);
    audioEl.addEventListener("ended", syncPlayPauseIcons);

    function bindScrubberElement(el) {
      if (!el) return;
      el.addEventListener("pointerdown", () => { audioEngine.isScrubbing = true; });
      el.addEventListener("input", () => {
        if (!isFinite(audioEl.duration) || audioEl.duration <= 0) return;
        const frac = Math.max(0, Math.min(1, parseFloat(el.value) / 1000.0));
        syncAllScrubbersUI(frac, audioEl.duration);
      });
      const commitSeek = () => {
        if (isFinite(audioEl.duration) && audioEl.duration > 0) {
          const frac = Math.max(0, Math.min(1, parseFloat(el.value) / 1000.0));
          audioEl.currentTime = frac * audioEl.duration;
          syncAllScrubbersUI(frac, audioEl.duration);
        }
        audioEngine.isScrubbing = false;
      };
      el.addEventListener("change", commitSeek);
      el.addEventListener("pointerup", () => { audioEngine.isScrubbing = false; });
      el.addEventListener("pointercancel", () => { audioEngine.isScrubbing = false; });
    }
    bindScrubberElement(document.getElementById("audioScrubber"));
    bindScrubberElement(document.getElementById("mushraScrubber"));

    // Clickless Instant A/B DSP Bypass Toggle
    document.getElementById("audioDspToggleBtn").addEventListener("click", () => {
      audioEngine.dspActive = !audioEngine.dspActive;
      const btn = document.getElementById("audioDspToggleBtn");
      const dot = document.getElementById("audioDspToggleDot");
      const lbl = document.getElementById("audioDspToggleLabel");
      if (audioEngine.dspActive) {
        btn.className = "lg-btn lg-btn-on px-3.5 py-1.5 text-xs font-semibold flex items-center gap-1.5";
        dot.className = "w-2 h-2 bg-ink";
        lbl.textContent = "DSP on";
      } else {
        btn.className = "lg-btn px-3.5 py-1.5 text-xs font-semibold flex items-center gap-1.5";
        dot.className = "w-2 h-2 bg-warn";
        lbl.textContent = "DSP bypassed";
      }
      if (audioEngine.ctx) {
        const now = audioEngine.ctx.currentTime;
        audioEngine.dspMasterGain.gain.setTargetAtTime(audioEngine.dspActive ? 1.0 : 0.0, now, 0.012);
        audioEngine.dryBypassGain.gain.setTargetAtTime(audioEngine.dspActive ? 0.0 : 1.0, now, 0.012);
      }
    });

    // Safety Limiter Toggle
    document.getElementById("audioLimiterBtn").addEventListener("click", () => {
      audioEngine.limiterEnabled = !audioEngine.limiterEnabled;
      const btn = document.getElementById("audioLimiterBtn");
      btn.textContent = audioEngine.limiterEnabled ? "Limiter on" : "Limiter off";
      btn.className = audioEngine.limiterEnabled
        ? "lg-btn lg-btn-on px-3 py-1.5 text-xs tabular-nums"
        : "lg-btn px-3 py-1.5 text-xs tabular-nums text-ink-2";
      wireOutputStage();
    });

    // Output Gain Slider & Mute Button
    function syncAudioOutputGain() {
      const lbl = document.getElementById("audioOutputVolLabel");
      lbl.textContent = audioEngine.muted
        ? "MUTE"
        : `${audioEngine.outputGainDb >= 0 ? "+" : ""}${audioEngine.outputGainDb.toFixed(1)} dB`;
      document.getElementById("iconVolOn").classList.toggle("hidden", audioEngine.muted);
      document.getElementById("iconVolMute").classList.toggle("hidden", !audioEngine.muted);
      if (audioEngine.ctx && audioEngine.outputGainNode) {
        const lin = audioEngine.muted ? 0.0 : Math.pow(10.0, audioEngine.outputGainDb / 20.0);
        audioEngine.outputGainNode.gain.setTargetAtTime(lin, audioEngine.ctx.currentTime, 0.01);
      }
    }

    document.getElementById("audioOutputVolSlider").addEventListener("input", (e) => {
      audioEngine.outputGainDb = parseFloat(e.target.value);
      if (audioEngine.muted) audioEngine.muted = false;
      syncAudioOutputGain();
    });
    document.getElementById("audioMuteBtn").addEventListener("click", () => {
      audioEngine.muted = !audioEngine.muted;
      syncAudioOutputGain();
    });
    document.getElementById("audioClipLed").addEventListener("click", () => {
      audioEngine.clipped = false;
      document.getElementById("audioClipLed").className =
        "lg-pill px-2.5 py-1 text-[11px] tabular-nums font-bold text-mute shrink-0 transition";
    });

    // Spacebar Play/Pause shortcut when not typing in an input
    document.addEventListener("keydown", (e) => {
      if (e.code !== "Space") return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
      if (audioEngine.trackLoaded) {
        e.preventDefault();
        toggleAudioPlayPause();
      }
    });

    /**
     * ============================================================================
     * 13. ECO GLASS SEGMENTED CONTROL THUMB SYNC
     * ============================================================================
     */
    function syncSegmentedThumb(containerId, activeBtn, tint) {
      const container = document.getElementById(containerId);
      if (!container || !activeBtn) return;
      const thumb = container.querySelector(".lg-seg-thumb");
      if (!thumb) return;
      const x = activeBtn.offsetLeft;
      const w = activeBtn.offsetWidth;
      if (w <= 0) return;
      if (tint) thumb.setAttribute("data-tint", tint);
      thumb.style.width = `${w}px`;
      thumb.style.transform = `translate3d(${x}px, 0, 0)`;
      thumb.style.opacity = "1";
    }

    function syncAllSegmentedThumbs() {
      syncSegmentedThumb(
        "toolModeSeg",
        document.getElementById(state.graphToolMode === "eq" ? "toolModeEqBtn" : "toolModePanBtn"),
        state.graphToolMode === "eq" ? "purple" : "sky"
      );
      syncSegmentedThumb(
        "anchorModeSeg",
        document.getElementById(
          state.anchorMode === "linked"
            ? "btnNormLinked"
            : state.anchorMode === "independent"
              ? "btnNormIndep"
              : "btnRawSpl"
        ),
        "emerald"
      );
      syncSegmentedThumb(
        "workbenchTabSeg",
        document.getElementById(state.activeWorkbenchTab === "effetune" ? "tabEffeTuneWorkbench" : "tabApoWorkbench"),
        state.activeWorkbenchTab === "effetune" ? "purple" : "amber"
      );
    }

    window.addEventListener("resize", () => {
      syncAllSegmentedThumbs();
    }, { passive: true });

    window.addEventListener("load", () => {
      requestAnimationFrame(() => syncAllSegmentedThumbs());
    });

    // Resync on any geometry change of a segmented container: popover
    // show/hide, late Tailwind class generation, font swap. The thumb is
    // absolutely positioned, so syncing cannot retrigger the observer.
    if (typeof ResizeObserver === "function") {
      const segObserver = new ResizeObserver(() => syncAllSegmentedThumbs());
      document.querySelectorAll(".lg-segmented").forEach((el) => segObserver.observe(el));
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => syncAllSegmentedThumbs()).catch(() => {});
    }

