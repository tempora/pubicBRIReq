"""Measure full warm synthesizeAsh4chBrir calls with pinned local ASH data.

python tests/ash-warm.py --upstream /path/to/ASH-Toolset [--chrome /path/to/chrome]
Requires Playwright and the repoNPY data for the selected tests/ash-wasm.py cases.
Use ASH-Toolset commit 8e36665b24880e4abd73f6dd924f1d839a2aab0e.
Run with and without --isolated on both builds. Compare SHA-256, frame count
and peak for the same case, mode, hardware concurrency and repetition count.

Each case starts with a golden-checked generation. Each subsequent series
reports its first call separately, skips four calls including that first one,
and times the next --reps calls in microseconds. Every gain, target and factor
edit uses a new value, "revisit" returns to one of the last two targets. Edits
accumulate across series. The timer includes control reads and publication, excluding deferred
analysis, persistence and playback rebuilds. Hashing and validation run
outside the timer. See ash-warm.lean for the scheduling and reuse proofs.
"""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import sys
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
GATES = runpy.run_path(str(ROOT / "tests/ash-wasm.py"))
ORIGIN = "http://127.0.0.1:8123"
RAW = "https://raw.githubusercontent.com/ShanonPearce/ASH-Toolset/8e36665b24880e4abd73f6dd924f1d839a2aab0e/"

RUN = r"""
async ({reps, edit}) => {
  const times = [];
  let first;
  const set = (id, value) => document.getElementById(id).value = String(value);
  const targets = Array.from(document.getElementById("ashRoomTargetSelect").options, o => o.value)
    .filter(v => ASH_ROOM_TARGET_FIR_INDEX[v] !== undefined);
  for (const t of targets) await fetchAshEqFir("room", t);
  for (let i = 0; i < reps + 4; ++i) {
    if (edit === "gain") set("ashFlGainInput", -(i + 1) / 10);
    if (edit === "target") set("ashRoomTargetSelect", targets[i % targets.length]);
    if (edit === "revisit") set("ashRoomTargetSelect", targets[i % 2]);
    if (edit === "factor") set("advCalibFactor", 1 - 0.7 * i / (reps + 4));
    const prev = state.brirRawChannels;
    const t = performance.now();
    await synthesizeAsh4chBrir();
    const us = (performance.now() - t) * 1000;
    if (!i) first = Math.round(us);
    if (!state.brirRawChannels || state.brirRawChannels === prev) throw Error("synthesis failed");
    if (i >= 4) times.push(us);
  }
  times.sort((a,b) => a-b);
  const digest = async () => {
    const bytes = new Float32Array(4 * state.brirLengthSamples);
    state.brirRawChannels.forEach((v,i) => bytes.set(v, i * v.length));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
  };
  const sha256 = await digest(), peak = state.brirMaxAmpEst;
  // Verify caller ownership, then force a recalculation outside the timer.
  state.brirRawChannels[0].fill(NaN);
  await synthesizeAsh4chBrir();
  if (await digest() !== sha256) throw Error("cached output aliased a published array");
  releaseAshEdits();
  const prev = state.brirRawChannels;
  await synthesizeAsh4chBrir();
  if (prev === state.brirRawChannels || await digest() !== sha256 || peak !== state.brirMaxAmpEst)
    throw Error("warm output differs from recomputation: " + edit);
  return {first, p50: Math.round(times[Math.floor(reps/2)]), p95: Math.round(times[Math.ceil(reps*0.95)-1]),
    frames: state.brirLengthSamples, peak, sha256};
}
"""

# Legacy targets both have no target FIR, so this transition checks the
# separate biquad key. Captures must still render the requested directions.
CHECK_EDITS = r"""
async () => {
  const captureDirs = [{azimDeg:30, elevDeg:0}, {azimDeg:200, elevDeg:-30}];
  const render = async () => {
    const cap = await synthesizeAsh4chBrir({captureDirs, capturePairGainsDb:[-1, 0]});
    if (!cap || cap.taps !== state.brirLengthSamples) throw Error("capture failed");
    return [...state.brirRawChannels, ...cap.pairs.flat()];
  };
  for (const [id, value] of [["ashSampleRateSelect","96000"], ["advMaxOutLen","12345"],
      ["ashRoomTargetSelect","bk1974"], ["ashRoomTargetSelect","tilt1db"],
      ["ashFlElevSelect","15"], ["advGeneralFirLen","2048"], ["advCalibMethod","Min. Phase FIR - Simple"],
      ["ashDirectGainSlider","4"], ["advCalibFactor","0.4"], ["ashSampleRateSelect","44100"]]) {
    const el = document.getElementById(id);
    el.value = value;
    if (el.value !== value) throw Error("missing test value " + id);
    const actual = await render();
    const repeated = await render();
    releaseAshEdits();
    const fresh = await render();
    for (const result of [actual, repeated]) {
      if (result.some((ch,c) => ch.length !== fresh[c].length ||
          !ch.every((v,i) => Object.is(v, fresh[c][i])))) throw Error("stale render " + id + "=" + value);
    }
  }
}
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path, required=True)
    parser.add_argument("--chrome")
    parser.add_argument("--cases", default="G1_AS043,G9_AS043_48k,G5_AS003_long")
    parser.add_argument("--reps", type=int, default=31)
    parser.add_argument("--isolated", action="store_true", help="use cross-origin isolated shared jobs")
    args = parser.parse_args()
    errors = []

    def route(r):
        url = r.request.url
        if args.isolated and url.split("?")[0] in (ORIGIN + "/index.html", ORIGIN + "/js/ash-worker.js"):
            return r.fulfill(path=ROOT / urlsplit(url).path.lstrip("/"), headers={
                "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless"})
        if url.startswith(ORIGIN + "/"):
            return r.continue_()
        if url.startswith(RAW):
            local = (args.upstream / urlsplit(url[len(RAW):]).path).resolve()
            if local.is_relative_to(args.upstream.resolve()) and local.is_file():
                return r.fulfill(path=local, headers={"Access-Control-Allow-Origin": "*"})
        r.abort()

    server = subprocess.Popen([sys.executable, "-m", "http.server", "8123", "--bind", "127.0.0.1"],
                              cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=args.chrome, headless=True,
                args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
                      "--autoplay-policy=no-user-gesture-required", "--disable-webgpu"])
            print("Chromium", browser.version, "n =", args.reps, "times in us")
            for key in args.cases.split(","):
                page = browser.new_page(service_workers="block")
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.on("console", lambda m: print(m.text) if "synthesis failed" in m.text else None)
                page.route("**/*", route)
                page.goto(ORIGIN + "/index.html", wait_until="domcontentloaded")
                if page.evaluate("crossOriginIsolated") != args.isolated:
                    raise RuntimeError("unexpected cross-origin isolation")
                page.wait_for_timeout(1200)
                page.evaluate("document.querySelector('.intro-x')?.click()")
                cfg = GATES["cfg_for"](key, GATES["EXP"][key])
                cold = page.evaluate(GATES["SYNTH_JS"], cfg)
                print(key, "first", round(cold["sec"] * 1e6), cold["golden"])
                if not cold["golden"] or not cold["golden"]["lenMatch"] or (
                        cfg["calibMethod"] != "Parametric EQ" and cold["golden"]["relDb"] > -80):
                    raise RuntimeError(cold)
                for edit in ("repeat", "gain", "target", "revisit", "factor"):
                    row = page.evaluate(RUN, dict(reps=args.reps, edit=edit))
                    print(key, edit, json.dumps(row))
                if key == "G1_AS043":
                    page.evaluate(CHECK_EDITS)
                    print("G1 capture and cache invalidation checks passed")
                page.close()
            browser.close()
        if errors:
            raise RuntimeError(errors)
    finally:
        server.terminate()
        server.wait()


if __name__ == "__main__":
    main()
