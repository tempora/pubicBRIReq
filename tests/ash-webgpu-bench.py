"""Warm High-grid ASH benchmark. Run with --compare HEAD to A/B local edits.

Requires Chrome with hardware WebGPU, Playwright and ASH dataset access.
Both sides process the same loaded listener and room from scratch each run.
"""
import argparse
import functools
import http.server
import math
import runpy
import statistics
import subprocess
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
GATE = runpy.run_path(str(ROOT / "tests/ash-wasm.py"))
KEY = "G8_AS043_high"
URL = "http://127.0.0.1:8123/"
ASSETS = ("index.html", "js/ash-synthesis.js", "js/ash-webgpu-ahead.js", "js/ash-webgpu.js", "js/ash-worker.js",
          "js/ash-worker-pool.js", "js/ash-shared-jobs.js", "js/ash-toolset.js", "js/upmix71.js",
          "vendor/ash-core/ash-core-simd.wasm")
# What sw.js adds in the app; without them the worker messages are measured.
ISOLATION = {"Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless"}


class Handler(http.server.SimpleHTTPRequestHandler):
    isolate = True

    def log_message(self, *args):
        pass

    def end_headers(self):
        for k, v in ISOLATION.items() if self.isolate else ():
            self.send_header(k, v)
        super().end_headers()


SETUP = """async () => {
  await ashWebGpu.start();
  if (!ashWebGpu.ready()) throw Error("Hardware WebGPU required");
  const adapter = await navigator.gpu.requestAdapter({powerPreference: "high-performance"});
  return [adapter.info.vendor, navigator.hardwareConcurrency];
}"""

BENCH = """async () => {
  const rows = [];
  let grid, room, cal, start;
  const build = ashHrirGridFlat, stage = stageAshRoom, gpu = ashWebGpu.calibrate;
  ashHrirGridFlat = async (...args) => {
    const v = await build(...args);
    grid = performance.now() - start;
    return v;
  };
  stageAshRoom = async (...args) => {
    const v = await stage(...args);
    room = performance.now() - start;
    return v;
  };
  ashWebGpu.calibrate = async (...args) => {
    const t = performance.now();
    const v = await gpu(...args);
    cal = performance.now() - t;
    return v;
  };
  try {
    for (let i = -6; i < 30; i++) {
      ashPrepared = ashGridCache = ashEngineHolds.room = null;
      // Let the page paint the previous result first.
      for (let f = 0; f < 3; f++) await new Promise(requestAnimationFrame);
      await new Promise(r => setTimeout(r, 20));
      const before = state.brirRawChannels;
      grid = room = cal = null;
      start = performance.now();
      await synthesizeAsh4chBrir();
      const total = performance.now() - start;
      if (!grid || !room || !cal || !ashPrepared || state.brirRawChannels === before)
        throw Error("Incomplete WebGPU synthesis");
      if (i >= 0) rows.push([grid, room, cal, total]);
    }
    return rows;
  } finally {
    ashHrirGridFlat = build;
    stageAshRoom = stage;
    ashWebGpu.calibrate = gpu;
  }
}"""

# Error (dB) of the filter designed on the GPU against the double-precision
# design of the same average, over the settings that change the shader's work.
DESIGN = """async () => {
  const calibrate = ashWebGpu.calibrate, set = (id, v) => { document.getElementById(id).value = String(v); };
  let got, args;
  ashWebGpu.calibrate = async (x) => {
    args = x.design;
    got = null;
    const avg = await calibrate({...x, onDesign(s, f) { got = {fir: f.slice()}; x.onDesign(s, f); }});
    if (got) got.avg = Float64Array.from(avg);
    return avg;
  };
  const rows = [];
  try {
    for (const [id, v] of [["advCalibFactor", 0.5], ["advCalibSmoothN", 3], ["advCalibSmoothN", 24], ["advGeneralFirLen", 8192],
        ["advGeneralFirLen", 700], ["advCalibMethod", "Min. Phase FIR - Simple"]]) {
      set(id, v);
      ashPrepared = null;
      await synthesizeAsh4chBrir();
      if (!got) throw Error("no GPU design for " + id + "=" + v);
      const p = Float64Array.of(args.lowHz, args.highHz, args.fs, args.smoothN, args.factor, args.firLen, args.simple ? 1 : 0);
      const ref = withAshMainHeap((ex, heap) => {
        const n = ex.eq_design(heap.put(got.avg), heap.put(p), args.adjDb ? heap.put(args.adjDb) : 0, 0, 0, 0, 0);
        return heap.read(Float32Array, ex.eq_ptr(), n);
      });
      releaseAshEdits();
      let e = 0, s = 0;
      ref.forEach((y, i) => { e += (got.fir[i] - y) ** 2; s += y * y; });
      rows.push([id + "=" + v, 10 * Math.log10(e / s)]);
    }
  } finally {
    ashWebGpu.calibrate = calibrate;
  }
  return rows;
}"""

# Settings served from the batch rendered ahead, against rendering them on demand:
# [setting, error in dB, peak ratio - 1, us from the batch, us on demand].
AHEAD = """async () => {
  const ahead = ashWebGpu.ahead(), find = ahead.find, rows = [];
  const set = (id, v) => { document.getElementById(id).value = String(v); };
  const wait = async () => {
    await new Promise(r => setTimeout(r, 100));
    while (ahead.busy()) await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 30));
  };
  let hits = 0, off = false;
  ahead.find = (...args) => { const hit = off ? null : find(...args); if (hit) hits++; return hit; };
  // On demand: everything from the direct gain on again.
  const run = async (whole) => {
    if (whole) ashPrepared.key = "";
    else ashPrepared.renders.length = 0;
    const t = performance.now();
    await synthesizeAsh4chBrir();
    return [Math.round((performance.now() - t) * 1000), state.brirRawChannels, state.brirMaxAmpEst];
  };
  try {
    set("advCalibMethod", "Min. Phase FIR - Enhanced");
    set("advGeneralFirLen", 4096);
    ashPrepared = null;
    await synthesizeAsh4chBrir();
    for (const rate of ["44100", "48000", "96000"]) {
      set("ashSampleRateSelect", rate);
      await synthesizeAsh4chBrir();
      await wait();
      await wait();
      for (const [id, v] of [["ashRoomTargetSelect", "toole"], ["advCalibFactor", "0.35"], ["ashDriverEarSelect", "ffku"], ["ashLoudnessSelect", "iso80"],
          ["ashDirectGainSlider", "-6.5"], ["ashDirectGainSlider", "7.2"]]) {
        hits = 0;
        set(id, v);
        const [us, a, peak] = await run();
        if (hits !== 1) throw Error("not rendered ahead: " + id + " at " + rate);
        off = true;
        const [slow, b, ref] = await run(id === "ashDirectGainSlider");
        off = false;
        let e = 0, s = 0;
        b.forEach((ch, c) => ch.forEach((y, i) => { e += (a[c][i] - y) ** 2; s += y * y; }));
        rows.push([id + "=" + v + "@" + rate, 10 * Math.log10(e / s), Math.abs(peak / ref - 1), us, slow]);
        await wait();
      }
      set("ashDirectGainSlider", "3");
      set("ashRoomTargetSelect", "flat");
      set("advCalibFactor", "1");
      set("ashDriverEarSelect", "none");
      set("ashLoudnessSelect", "none");
    }
  } finally {
    ahead.find = find;
  }
  return rows;
}"""

HASH = """() => Promise.all(state.brirRawChannels.map(async x => {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", x));
  return Array.from(bytes, v => v.toString(16).padStart(2, "0")).join("");
}))"""


def setup(browser, revision, errors):
    page = browser.new_page(service_workers="block")
    page.on("pageerror", lambda e: errors.append(str(e)))
    if revision:
        for path in ASSETS:
            show = subprocess.run(["git", "show", f"{revision}:{path}"], cwd=ROOT, capture_output=True)
            if show.returncode:
                continue  # not in that revision
            mime = {"wasm": "application/wasm", "html": "text/html"}.get(path.rsplit(".")[-1], "application/javascript")
            headers = ISOLATION if Handler.isolate else {}
            page.route(URL + path + "*", lambda route, request, b=show.stdout, m=mime, h=headers:
                       route.fulfill(body=b, content_type=m, headers=h))
    page.goto(URL + "index.html", wait_until="domcontentloaded")
    page.wait_for_timeout(3000)
    page.evaluate("document.querySelector('.intro-x')?.click()")
    print(revision or "local", page.evaluate(SETUP))
    cfg = GATE["cfg_for"](KEY, GATE["EXP"][KEY])
    golden = page.evaluate(GATE["SYNTH_JS"], cfg)["golden"]
    print(page.evaluate("ashState.loadedListenerSofa.loadedKind"), golden)
    assert golden and golden["lenMatch"] and golden["relDb"] <= -80
    return page


def report(label, rows):
    print(label, len(rows), "runs, median ms (grid ready, room ready, calibration, total)",
          [round(statistics.median(x), 2) for x in zip(*rows)])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compare", help="Git revision for the ASH assets")
    parser.add_argument("--no-isolation", action="store_true", help="measure without shared memory")
    args = parser.parse_args()
    rev, Handler.isolate = args.compare, not args.no_isolation
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 8123), functools.partial(Handler, directory=str(ROOT)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            errors = []
            pages = {k: setup(browser, k, errors) for k in ([rev, None] if rev else [None])}
            read = "() => state.brirRawChannels.map(ch => Array.from(ch))"
            expected = pages[rev].evaluate(read)
            hashes = {}
            for k, page in pages.items():
                actual = page.evaluate(read)
                assert len(actual) == len(expected) == 4
                assert all(len(a) == len(b) for a, b in zip(actual, expected))
                energy = sum(x*x for ch in expected for x in ch)
                error = sum((x-y)**2 for a, b in zip(actual, expected) for x, y in zip(a, b))
                db = 10 * math.log10(error / energy) if error else -math.inf
                print(k or "local", "vs reference", round(db, 2), "dB relative RMS")
                assert db <= -80
                hashes[k] = page.evaluate(HASH)
            totals = {k: [] for k in pages}
            for k in ([rev, None, None, rev] if rev else [None]):
                page = pages[k]
                page.bring_to_front()
                rows = page.evaluate(BENCH)
                assert page.evaluate(HASH) == hashes[k], "BRIR changed across repeated runs"
                report(k or "local", rows)
                totals[k].extend(rows)
            if rev:
                for k, rows in totals.items():
                    report(k or "local", rows)
            design = pages[None].evaluate(DESIGN)
            print("GPU filter design vs CPU, dB:", [(name, round(db, 1)) for name, db in design])
            assert all(db <= -110 for _, db in design)
            for name, db, peak, us, slow in pages[None].evaluate(AHEAD):
                print(f"rendered ahead {name}: {db:.1f} dB, peak {peak:.0e}, {us} us, on demand {slow} us")
                assert db <= -110 and peak < 1e-5
            assert not errors, errors
            browser.close()
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
