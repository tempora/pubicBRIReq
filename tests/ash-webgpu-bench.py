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
ASSETS = ("index.html", "js/ash-synthesis.js", "js/ash-webgpu.js", "js/ash-worker.js",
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
            assert not errors, errors
            browser.close()
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
