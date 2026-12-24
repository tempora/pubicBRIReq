/**
 * Theme: follows the system setting. The inline script in index.html sets it
 * before first paint; this updates the page when the system setting changes.
 */
(function initTheme() {
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  dark.addEventListener("change", () => {
    document.documentElement.setAttribute("data-theme", dark.matches ? "dark" : "light");
    document.getElementById("theme-color-meta").content = dark.matches ? "#0d0e0e" : "#efefef";
    // The graph canvas paints its own palette.
    renderCanvas();
  });
})();
