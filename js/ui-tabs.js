    /**
     * ============================================================================
     * 18. WORKSPACE TABS & PERSISTENT SOURCE CHIPS (presentation only)
     * Analyze (default, combined page incl. Binaural studio in the graph sidebar) / MUSHRA
     * tab panels wrap the existing sections via [data-ui-tab-panel]. This
     * script relocates existing nodes into their tab homes (slot grid ->
     * player section, pipeline-utilities card -> EQ workbench, header export
     * buttons -> Export) without recreating them, so all IDs, handlers, and
     * state behavior are preserved exactly.
     * ============================================================================
     */
    (function initUiTabs() {
      const TAB_IDS = ["analyze", "live", "mushra"];
      const TAB_MIGRATE = { listen: "analyze", eq: "analyze", synthesize: "binaural", binaural: "mushra", export: "analyze" };
      const LS_KEY = "biriUiActiveTab";

      // --- Relocate existing nodes into tab homes (move, don't recreate) ---

      const utilList = document.getElementById("utilityPipelineList");
      const utilCard = utilList ? utilList.closest(".lg-panel") : null;
      const effetuneHost = document.getElementById("effetuneHost");
      if (utilCard && effetuneHost) effetuneHost.appendChild(utilCard);

      // --- Display popover: Y-span presets (static) + Smoothing/Calibration cards (moved) ---
      const displayCardsHost = document.getElementById("displayCardsHost");
      if (displayCardsHost) {
        for (const anchorId of ["smoothBadge", "anchorModeSeg"]) {
          const hostEl = document.getElementById(anchorId);
          const card = hostEl ? hostEl.closest(".lg-panel") : null;
          if (card) displayCardsHost.appendChild(card);
        }
      }
      // Shared dropdown wiring (portal to <body>: the graph section's
      // stacking context/canvas would otherwise paint over the popover).
      function wireDropdown(btnId, popId, onOpen) {
        const btn = document.getElementById(btnId);
        const pop = document.getElementById(popId);
        if (!btn || !pop) return () => {};
        document.body.appendChild(pop);
        // Scroll-lock the page while open: wheel/trackpad scrolling inside
        // the popover can then never chain to the window (which would
        // scroll the page behind and trip the auto-close below).
        let scrollLocked = false;
        let prevOverflow = "";
        let prevPaddingRight = "";
        const setOpen = (open) => {
          if (open) {
            if (onOpen) onOpen();
            if (!scrollLocked) {
              // Compensate for the scrollbar gutter collapsing under
              // overflow:hidden (not preserved on the root in every
              // browser): pad <html> by exactly the measured shift, so
              // the layout width stays put. Shift is 0 when the gutter
              // is preserved or overlay scrollbars are used. The forced
              // reflows matter: root clientWidth can read stale right
              // after an overflow change in Chromium — including the
              // restore above when onOpen just closed another popover.
              void document.documentElement.offsetWidth;
              const widthBefore = document.documentElement.clientWidth;
              prevOverflow = document.documentElement.style.overflow;
              prevPaddingRight = document.documentElement.style.paddingRight;
              document.documentElement.style.overflow = "hidden";
              void document.documentElement.offsetWidth;
              const shift = document.documentElement.clientWidth - widthBefore;
              if (shift > 0) document.documentElement.style.paddingRight = shift + "px";
              scrollLocked = true;
            }
            pop.classList.remove("hidden");
            const r = btn.getBoundingClientRect();
            pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 388)) + "px";
            pop.style.top = r.bottom + 8 + "px";
            // Keep the whole popover inside the viewport (short windows):
            // otherwise its lower part is unreachable and hover scrolls miss it.
            const pr = pop.getBoundingClientRect();
            if (pr.bottom > window.innerHeight - 8) {
              pop.style.top = Math.max(8, window.innerHeight - pr.height - 8) + "px";
            }
            // Segmented thumbs hosted in popovers measure 0 while hidden;
            // resync now that layout is available.
            requestAnimationFrame(() => {
              if (typeof syncAllSegmentedThumbs === "function") syncAllSegmentedThumbs();
            });
          } else if (scrollLocked) {
            document.documentElement.style.overflow = prevOverflow;
            document.documentElement.style.paddingRight = prevPaddingRight;
            scrollLocked = false;
          }
          pop.classList.toggle("hidden", !open);
          btn.setAttribute("aria-expanded", open ? "true" : "false");
        };
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          setOpen(pop.classList.contains("hidden"));
        });
        // Hover intent: open shortly after entering the button, close after a
        // grace period once the pointer leaves button+popovers (the popover
        // is portaled below the button with an 8px gap to bridge).
        if (window.matchMedia("(hover: hover)").matches) {
          let hoverOpenTimer = null, hoverCloseTimer = null;
          const scheduleHoverClose = () => {
            clearTimeout(hoverCloseTimer);
            hoverCloseTimer = setTimeout(() => setOpen(false), 300);
          };
          btn.addEventListener("mouseenter", () => {
            clearTimeout(hoverCloseTimer);
            clearTimeout(hoverOpenTimer);
            hoverOpenTimer = setTimeout(() => setOpen(true), 120);
          });
          btn.addEventListener("mouseleave", () => {
            clearTimeout(hoverOpenTimer);
            scheduleHoverClose();
          });
          pop.addEventListener("mouseenter", () => clearTimeout(hoverCloseTimer));
          pop.addEventListener("mouseleave", scheduleHoverClose);
        }
        pop.addEventListener("click", (e) => e.stopPropagation());
        // Keep scroll inside the popover: block chaining only when NO element
        // from the event target up to the popover can scroll in that
        // direction (inner scrollers like the utility list must stay usable).
        const findScrollInDir = (startEl, dy) => {
          let el = startEl;
          while (el && el !== document.body) {
            const max = el.scrollHeight - el.clientHeight;
            if (max > 0) {
              if (dy > 0 && el.scrollTop < max) return el;
              if (dy < 0 && el.scrollTop > 0) return el;
            }
            if (el === pop) break;
            el = el.parentElement;
          }
          return null;
        };
        pop.addEventListener("wheel", (e) => {
          if (!findScrollInDir(e.target, e.deltaY)) e.preventDefault();
        }, { passive: false });
        let lastTouchY = null;
        pop.addEventListener("touchstart", (e) => { lastTouchY = e.touches[0]?.clientY ?? null; }, { passive: true });
        pop.addEventListener("touchmove", (e) => {
          if (lastTouchY === null || !e.touches[0]) return;
          const dy = e.touches[0].clientY - lastTouchY;
          lastTouchY = e.touches[0].clientY;
          if (!findScrollInDir(e.target, dy > 0 ? -1 : 1)) e.preventDefault();
        }, { passive: false });
        document.addEventListener("click", () => setOpen(false));
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && !pop.classList.contains("hidden")) {
            setOpen(false);
            btn.focus();
          }
        });
        window.addEventListener("scroll", (e) => {
          if (!pop.classList.contains("hidden") && !pop.contains(e.target)) setOpen(false);
        }, true);
        window.addEventListener("resize", () => setOpen(false));
        return setOpen;
      }
      let setSumOpen = () => {};
      let setEffetuneOpen = () => {};
      const setDisplayOpen = wireDropdown("displayPopoverBtn", "displayPopover", () => { setSumOpen(false); setEffetuneOpen(false); });
      setSumOpen = wireDropdown("sumPopoverBtn", "sumPopover", () => { setDisplayOpen(false); setEffetuneOpen(false); });
      setEffetuneOpen = wireDropdown("effetunePopoverBtn", "effetunePopover", () => { setDisplayOpen(false); setSumOpen(false); });


      // --- SUM Config card -> toolbar host beside Display ---
      const sumHost = document.getElementById("sumConfigHost");
      const sumModeEl = document.getElementById("brirSumMode");
      const sumCard = sumModeEl ? sumModeEl.closest(".lg-panel") : null;
      if (sumHost && sumCard) sumHost.appendChild(sumCard);

      // --- Drawers: one per dock (side, bottom), remembered per tab ---
      const DRAWER_KEY = "mybrirOpenDrawers";
      const narrow = window.matchMedia("(max-width: 1023px)");
      const drawerButtons = Array.from(document.querySelectorAll("[data-drawer]"));
      const docks = Array.from(document.querySelectorAll("[data-dock]"));
      let openDrawers = { analyze: { side: "files" }, live: {}, mushra: { side: "setup" } };
      try { openDrawers = { ...openDrawers, ...JSON.parse(localStorage.getItem(DRAWER_KEY)) }; } catch (_) {}
      if (narrow.matches) openDrawers = { analyze: {}, live: {}, mushra: {} };

      function syncDrawers() {
        const tab = window.__uiActiveTab;
        const open = openDrawers[tab];
        for (const btn of drawerButtons) {
          btn.setAttribute("aria-expanded", String(btn.dataset.tabs === tab && open[btn.dataset.dockTarget] === btn.dataset.drawer));
        }
        for (const dock of docks) {
          const id = open[dock.dataset.dock];
          dock.hidden = !id;
          for (const panel of dock.querySelectorAll("[data-drawer-panel]")) panel.hidden = panel.dataset.drawerPanel !== id;
          if (id) dock.querySelector("h2").textContent = drawerButtons.find((b) => b.dataset.drawer === id).textContent;
        }
      }
      function setDrawer(tab, dock, id) {
        if (narrow.matches) openDrawers[tab] = {};
        openDrawers[tab][dock] = id;
        if (!narrow.matches) {
          try { localStorage.setItem(DRAWER_KEY, JSON.stringify(openDrawers)); } catch (_) {}
        }
        syncDrawers();
      }
      function closeDock(dock) {
        const tab = window.__uiActiveTab;
        const btn = drawerButtons.find((b) => b.dataset.drawer === openDrawers[tab][dock]);
        setDrawer(tab, dock, null);
        if (btn) btn.focus();
      }
      for (const btn of drawerButtons) {
        btn.addEventListener("click", () => {
          const dock = btn.dataset.dockTarget;
          const isOpen = btn.getAttribute("aria-expanded") === "true";
          if (btn.dataset.tabs !== window.__uiActiveTab) activateTab(btn.dataset.tabs);
          setDrawer(btn.dataset.tabs, dock, isOpen ? null : btn.dataset.drawer);
          if (!isOpen) document.querySelector(`[data-dock="${dock}"] .drawer-body`).scrollTop = 0;
        });
      }
      for (const dock of docks) {
        dock.querySelector("[data-drawer-close]").addEventListener("click", () => closeDock(dock.dataset.dock));
        dock.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDock(dock.dataset.dock); });
      }
      narrow.addEventListener("change", () => {
        openDrawers = { analyze: {}, live: {}, mushra: {} };
        syncDrawers();
      });

      // MUSHRA: setup gives way to the stimuli, results open on reveal.
      const deck = document.getElementById("mushraDeckGrid");
      const results = document.getElementById("mushraResultsPanel");
      const resultsBtn = drawerButtons.find((b) => b.dataset.drawer === "results");
      const isShown = (el) => !el.classList.contains("hidden");
      let deckShown = isShown(deck);
      let resultsShown = isShown(results);
      resultsBtn.disabled = !resultsShown;
      new MutationObserver(() => {
        if (isShown(deck) !== deckShown) {
          deckShown = !deckShown;
          if (deckShown && openDrawers.mushra.side === "setup") setDrawer("mushra", "side", null);
        }
        if (isShown(results) !== resultsShown) {
          resultsShown = !resultsShown;
          resultsBtn.disabled = !resultsShown;
          setDrawer("mushra", "bottom", resultsShown ? "results" : null);
        }
      }).observe(document.getElementById("app"), { subtree: true, attributes: true, attributeFilter: ["class"] });

      // --- Tab activation ---
      const tabButtons = Array.from(document.querySelectorAll("[data-ui-tab-btn]"));
      const panels = Array.from(document.querySelectorAll("[data-ui-tab-panel]"));

      function activateTab(id, focusBtn = false) {
        if (TAB_MIGRATE[id]) id = TAB_MIGRATE[id];
        if (!TAB_IDS.includes(id)) id = "analyze";
        for (const btn of tabButtons) {
          const on = btn.getAttribute("data-ui-tab-btn") === id;
          btn.setAttribute("aria-selected", on ? "true" : "false");
          btn.tabIndex = on ? 0 : -1;
          if (on && focusBtn) btn.focus();
        }
        for (const panel of panels) {
          // Multi-value panels ("analyze live") show on every listed tab.
          panel.hidden = !panel.getAttribute("data-ui-tab-panel").split(/\s+/).includes(id);
        }
        window.__uiActiveTab = id;
        document.getElementById("app").dataset.tab = id;
        syncSlotChips(true);
        // Re-sync analyser taps immediately: the meter loop may be asleep
        // (js/audio-engine.js rAF sleep), so it cannot be relied on to notice the switch.
        if (typeof syncMeterTap === "function") syncMeterTap();
        if (typeof syncFftTap === "function") syncFftTap();
        syncDrawers();
        try { localStorage.setItem(LS_KEY, id); } catch (_) {}
        if (id === "analyze") {
          // Canvas was sized at min-clamp while hidden; redraw at true size.
          requestAnimationFrame(() => {
            if (typeof renderCanvas === "function") renderCanvas();
          });
        }
      }

      for (const btn of tabButtons) {
        btn.addEventListener("click", () => activateTab(btn.getAttribute("data-ui-tab-btn"), false));
      }
      const tabBar = document.getElementById("uiTabBar");
      if (tabBar) {
        tabBar.addEventListener("keydown", (e) => {
          const cur = tabButtons.findIndex((b) => b.getAttribute("aria-selected") === "true");
          let next = null;
          if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (cur + 1) % tabButtons.length;
          else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (cur - 1 + tabButtons.length) % tabButtons.length;
          else if (e.key === "Home") next = 0;
          else if (e.key === "End") next = tabButtons.length - 1;
          if (next !== null && next >= 0) {
            e.preventDefault();
            activateTab(tabButtons[next].getAttribute("data-ui-tab-btn"), true);
          }
        });
      }

      let initialTab = "analyze";
      try {
        const saved = localStorage.getItem(LS_KEY);
        const migrated = saved && TAB_MIGRATE[saved] ? TAB_MIGRATE[saved] : saved;
        if (migrated && TAB_IDS.includes(migrated)) initialTab = migrated;
      } catch (_) {}

      // --- Persistent source chips (header) ---
      function shortLabel(s, n = 26) {
        const t = String(s || "");
        return t.length > n ? t.slice(0, n - 1) + "…" : t;
      }
      var slotChipsLastSyncTs = 0;
      function syncSlotChips(force) {
        // Event-driven (tab switches + recalculateAll via __syncSlotChips);
        // the recalc hook self-throttles to 700 ms so drags stay free.
        const nowTs = performance.now();
        if (!force && nowTs - slotChipsLastSyncTs < 700) return;
        slotChipsLastSyncTs = nowTs;
        const apoCount = state.apoOverlay?.filters?.length || 0;
        const chipState = {
          iem: {
            on: Boolean(state.iemLoaded),
            text: state.iemLoaded ? `1 · Headphone FR: ${shortLabel(state.iemLabel)}` : "1 · Headphone FR: none"
          },
          preset: {
            on: Boolean(state.preset),
            text: state.preset ? `2 · Preset: ${shortLabel(state.presetFileName || state.preset?.name || "loaded")}` : "2 · Preset: none"
          },
          brir: {
            on: Boolean(state.brirLoaded),
            text: state.brirLoaded ? `3 · BRIR: ${shortLabel(state.brirFileName)}` : "3 · BRIR: none"
          },
          apo: {
            on: apoCount > 0,
            text: apoCount > 0 ? `4 · APO: ${shortLabel(state.apoOverlay.fileName || `${apoCount} filters`)}` : "4 · APO: none"
          }
        };
        document.querySelectorAll("[data-chip]").forEach((chip) => {
          const c = chipState[chip.getAttribute("data-chip")];
          if (!c) return;
          const dot = chip.querySelector("[data-chip-dot]");
          const txt = chip.querySelector("[data-chip-text]");
          if (txt && txt.textContent !== c.text) txt.textContent = c.text;
          if (dot) {
            const dotCls = "w-2 h-2 " + (c.on ? "bg-ink" : "bg-mute");
            if (dot.className !== dotCls) dot.className = dotCls;
          }
        });
      }
      document.querySelectorAll("[data-chip]").forEach((chip) => {
        chip.addEventListener("click", () => {
          const tab = chip.getAttribute("data-chip-tab") || "analyze";
          activateTab(tab, false);
        });
      });

      window.__syncSlotChips = () => syncSlotChips(false);
      activateTab(initialTab, false);
      syncSlotChips(true);
    })();
