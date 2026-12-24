    /**
     * ============================================================================
     * 19. THEME (dark/light/auto) — 1:1 port of pubicStaticBlog js/ui.js theme
     * logic: cookie `theme_preference` (365 days), Auto follows
     * prefers-color-scheme with a live system-change listener, resolved value
     * written to <html data-theme>, theme-color meta synced. The inline head
     * script in index.html resolves the theme before first paint (no flash);
     * this file wires the tab-bar toggle buttons and the system listener.
     * ============================================================================
     */
    (function initTheme() {
      function setCookie(name, value, days) {
        const d = new Date();
        d.setTime(d.getTime() + days * 24 * 60 * 60 * 1000);
        document.cookie = name + "=" + value + ";expires=" + d.toUTCString() + ";path=/";
      }
      function getCookie(name) {
        const match = document.cookie.match(new RegExp("(^| )" + name + "=([^;]+)"));
        return match ? match[2] : null;
      }
      function isFirstVisit() {
        return getCookie("theme_preference") === null;
      }
      function getSavedTheme() {
        if (isFirstVisit()) return "auto";
        return getCookie("theme_preference") || "auto";
      }
      function saveThemePreference(theme) {
        setCookie("theme_preference", theme, 365);
      }
      function syncThemeColor() {
        let m = document.getElementById("theme-color-meta");
        if (!m) m = document.querySelector('meta[name="theme-color"]');
        if (!m) return;
        const t = document.documentElement.getAttribute("data-theme");
        const dark = "#0d0e0e", light = "#efefef";
        if (t === "dark") m.content = dark;
        else if (t === "light") m.content = light;
        else m.content = window.matchMedia("(prefers-color-scheme: dark)").matches ? dark : light;
      }
      function applyTheme(themeName) {
        const root = document.documentElement;
        if (themeName === "auto") {
          const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
          applyTheme(prefersDark ? "dark" : "light");
          return;
        }
        root.setAttribute("data-theme", themeName);
        syncThemeColor();
        // Graph canvas paints its own theme-dependent palette: repaint it.
        try {
          if (typeof window.renderCanvas === "function") {
            requestAnimationFrame(() => { try { window.renderCanvas(); } catch (_) {} });
          }
        } catch (_) {}
      }
      // Single toggle button cycling Auto -> Light -> Dark (same cookie values
      // and resolution semantics as the blog's three-button chooser).
      const THEME_CYCLE = ["auto", "light", "dark"];
      const THEME_META = {
        auto: { label: "Auto", title: "Auto theme — click to cycle Auto / Light / Dark" },
        light: { label: "Light", title: "Light theme — click to cycle Auto / Light / Dark" },
        dark: { label: "Dark", title: "Dark theme — click to cycle Auto / Light / Dark" }
      };
      function syncThemeToggle(pref) {
        const btn = document.getElementById("themeToggleBtn");
        if (!btn) return;
        const p = THEME_CYCLE.includes(pref) ? pref : "auto";
        btn.setAttribute("data-theme", p);
        btn.title = THEME_META[p].title;
        for (const name of THEME_CYCLE) {
          const icon = document.getElementById("themeIcon" + name[0].toUpperCase() + name.slice(1));
          if (icon) icon.classList.toggle("hidden", name !== p);
        }
      }
      function setupThemeButtons() {
        const btn = document.getElementById("themeToggleBtn");
        const savedTheme = getSavedTheme();
        syncThemeToggle(savedTheme);
        applyTheme(savedTheme);
        if (btn) {
          btn.addEventListener("click", () => {
            const cur = btn.getAttribute("data-theme") || "auto";
            const next = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
            syncThemeToggle(next);
            applyTheme(next);
            saveThemePreference(next);
          });
        }
      }
      function setupSystemThemeListener() {
        const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
        const onChange = () => {
          if (getSavedTheme() === "auto") {
            applyTheme("auto");
          }
        };
        if (typeof mediaQuery.addEventListener === "function") mediaQuery.addEventListener("change", onChange);
        else if (typeof mediaQuery.addListener === "function") mediaQuery.addListener(onChange);
      }

      setupThemeButtons();
      setupSystemThemeListener();
    })();
