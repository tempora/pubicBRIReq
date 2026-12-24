/** Static Tailwind build; run css/build.sh after changing class strings.
 * Colours are the --c-* variables in index.html, so utilities follow the
 * theme. chl/chr are the left and right channel. */
const v = (name) => `rgb(var(--c-${name}) / <alpha-value>)`;
/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./index.html", "./js/*.js"],
  theme: {
    colors: {
      transparent: "transparent",
      current: "currentColor",
      ink: v("ink"),
      "ink-2": v("ink-2"),
      mute: v("mute"),
      panel: v("panel"),
      accent: v("accent"),
      warn: v("warn"),
      chl: v("chl"),
      chr: v("chr"),
      line: "var(--line)",
    },
    borderRadius: { none: "0", DEFAULT: "0" },
    fontFamily: { mono: "var(--mono)" },
  },
  plugins: [],
};
