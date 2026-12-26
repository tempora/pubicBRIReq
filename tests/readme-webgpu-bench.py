#!/usr/bin/env python3
"""README WebGPU benchmark: BRIR generation time of several revisions.

Medians of --reps generations for a new listener and room, a direct gain change
and a room target change, in five configurations. Times run from asking for the
BRIR to having it. "new" really picks another listener and room, as the menus do,
and asks --pause ms after they are loaded; "rush" is the same with everything
computed after asking. Gains and targets are never used twice, so revisions that
render ahead have done so; "miss" is a direct gain that found nothing ready. Needs
Chrome with hardware WebGPU, Playwright and the ASH data (network, or a local
copy with --upstream). One browser at a time: do not run anything else.

python tests/readme-webgpu-bench.py --revs b67cce9,948c5cf,HEAD --out x.json
"""
import argparse, http.server, functools, io, json, runpy, statistics, subprocess, tarfile, tempfile, threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
GATE = runpy.run_path(str(ROOT / "tests/ash-wasm.py"))
PIN = "https://raw.githubusercontent.com/ShanonPearce/ASH-Toolset/8e36665b24880e4abd73f6dd924f1d839a2aab0e/"
CONFIGS = {"low": "G1_AS043", "medium": "G7_AS043_medium", "high": "G8_AS043_high", "long": "G5_AS003_long", "5sector": "G12_AS015_5sector"}

RUN = r"""async ({kind, reps, pause}) => {
  const set = (id, v) => { document.getElementById(id).value = String(v); }, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ahead = () => (typeof ashWebGpu !== "undefined" && ashWebGpu.ahead ? ashWebGpu.ahead() : null);
  const settle = async () => {
    await sleep(150);
    while (ahead()?.busy()) await sleep(10);
    await sleep(100);
  };
  const targets = Object.keys(ASH_ROOM_TARGET_FIR_INDEX).filter((v) => [...document.getElementById("ashRoomTargetSelect").options].some((o) => o.value === v));
  for (const t of targets) await fetchAshEqFir("room", t);
  const find = ahead()?.find, times = [];
  const pick = (id, v) => { set(id, v); document.getElementById(id).dispatchEvent(new Event("change", { bubbles: true })); };
  // The menus' change handlers load the datasets.
  const load = async (dataset, space) => {
    pick("ashDatasetSelect", dataset);
    pick("ashListenerSelect", "0");
    pick("ashSpaceSelect", space);
    const listener = ashState.datasets.dummy.find((d) => d.id === dataset).listeners[0].id;
    while (ashState.loadedRoomIr?.id !== space || !String(ashState.loadedListenerSofa?.loadedListenerKey || "").startsWith(listener + "|")) await sleep(2);
  };
  const space = document.getElementById("ashSpaceSelect").value, crossover = document.getElementById("ashLfXoverSlider").value;
  document.getElementById("ashLfAutoCheck").checked = false;
  const synthesize = typeof runAshSynthesis === "function" ? runAshSynthesis : null;
  if (kind === "gain" || kind === "eq" || kind === "miss") { await synthesizeAsh4chBrir(); await settle(); }
  if (kind === "rush" && synthesize) runAshSynthesis = async (opts, t) => (opts?.early ? undefined : synthesize(opts, t));
  if (kind === "miss" && find) ahead().find = () => null;
  for (let i = -3; i < reps; i++) {
    const n = i + 3;
    if (kind === "new" || kind === "rush") {
      await load("MMHR", "AS-001");
      await synthesizeAsh4chBrir();
      await load("SADIE", space);
      set("ashLfXoverSlider", crossover);
      await sleep(pause);
    }
    // Steps of 3.7 dB around the range, never the same value twice.
    else if (kind === "eq") set("ashRoomTargetSelect", targets[n % targets.length]);
    else set("ashDirectGainSlider", (((n * 37 + (kind === "miss" ? 5 : 0)) % 160) / 10 - 8).toFixed(1));
    const before = state.brirRawChannels, t = performance.now();
    await synthesizeAsh4chBrir();
    if (i >= 0) times.push(performance.now() - t);
    if (state.brirRawChannels === before) throw Error("generation failed");
    await sleep(pause);
  }
  if (find) ahead().find = find;
  if (synthesize) runAshSynthesis = synthesize;
  return times;
}"""

# A new listener and room, cut at the main thread's milestones: mean ms of each
# stretch, and the medians of [grid and room ready, calibrated, finished].
STAGES = r"""async ({reps}) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), at = {}, sums = {}, phases = [];
  const mark = (name) => { at[name] = performance.now(); };
  const before = { ashHrirGridFlat, stageAshRoom, calibrate: ashWebGpu.calibrate, ashKeep, runAshSharedJobs, ex: ashMainCoreState.ex };
  ashHrirGridFlat = async (...a) => { const v = await before.ashHrirGridFlat(...a); mark("grid"); return v; };
  stageAshRoom = async (...a) => { const v = await before.stageAshRoom(...a); mark("room"); return v; };
  ashWebGpu.calibrate = async (o) => {
    mark("calibrate");
    const v = await before.calibrate({ ...o, onSubmitted() { mark("submitted"); o.onSubmitted(); mark("overlapped"); },
      ...(o.onDesign ? { onDesign(...a) { mark("arrived"); o.onDesign(...a); } } : {}) });
    mark("calibrated");
    return v;
  };
  runAshSharedJobs = (...a) => { const v = before.runAshSharedJobs(...a); mark("joined"); return v; };
  ashKeep = (name, ...a) => { if (name.startsWith("render")) mark("outputs"); return before.ashKeep(name, ...a); };
  const ex = { ...before.ex };
  ex.engine_peak = (...a) => { mark("peak"); const v = before.ex.engine_peak(...a); mark("peaked"); return v; };
  ashMainCoreState.ex = ex;
  try {
    for (let i = -5; i < reps; i++) {
      ashPrepared = ashGridCache = ashEngineHolds.room = null;
      for (const k in at) delete at[k];
      mark("start");
      await synthesizeAsh4chBrir();
      mark("end");
      if (i >= 0) {
        const ready = Math.max(at.grid, at.room), done = Math.max(at.peaked, at.outputs || 0, at.joined > at.peaked ? at.joined : 0);
        const cuts = [["Grid and room, with upload", at.start, ready], ["Levels and bass alignment", ready, at.calibrate], ["Record and submit", at.calibrate, at.submitted],
          ["CPU work while the GPU runs", at.submitted, at.overlapped], ["Rest of the GPU wait", at.overlapped, at.arrived || at.calibrated],
          ["Take over the filter", at.arrived || at.calibrated, at.calibrated], ["Combine the EQ", at.calibrated, at.peak], ["Peak search", at.peak, at.peaked],
          ["Wait for output convolution", at.peaked, done], ["Scale, publish, status text", done, at.end]];
        for (const [k, a, b] of cuts) sums[k] = (sums[k] || 0) + (b - a) / reps;
        phases.push([ready - at.start, at.calibrated - at.start, at.end - at.start]);
      }
      await sleep(40);
    }
  } finally {
    ({ ashHrirGridFlat, stageAshRoom, ashKeep, runAshSharedJobs } = before);
    ashWebGpu.calibrate = before.calibrate;
    ashMainCoreState.ex = before.ex;
  }
  return { stages: Object.entries(sums), phases };
}"""


class Server(http.server.ThreadingHTTPServer):
    def handle_error(self, *args):
        pass  # pages close with requests open


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
        super().end_headers()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--revs", required=True)
    ap.add_argument("--configs", default=",".join(CONFIGS))
    ap.add_argument("--reps", type=int, default=20)
    ap.add_argument("--pause", type=int, default=300)
    ap.add_argument("--stages", action="store_true", help="only the stages of a new listener and room")
    ap.add_argument("--upstream", type=Path)
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    out = {}

    def route(r):
        url = r.request.url
        if args.upstream and url.startswith(PIN):
            local = args.upstream / url[len(PIN):].split("?")[0]
            return r.fulfill(path=local, headers={"Access-Control-Allow-Origin": "*"}) if local.is_file() else r.abort()
        r.continue_()

    for rev in args.revs.split(","):
        with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
            tar = subprocess.run(["git", "archive", rev], cwd=ROOT, capture_output=True, check=True).stdout
            tarfile.open(fileobj=io.BytesIO(tar)).extractall(tmp, filter="data")
            server = Server(("127.0.0.1", 0), functools.partial(Handler, directory=tmp))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            browser = pw.chromium.launch(channel="chrome")
            for name in args.configs.split(","):
                page = browser.new_page(service_workers="block")
                page.route("**/*", route)
                page.goto(f"http://127.0.0.1:{server.server_port}/index.html", wait_until="domcontentloaded")
                page.wait_for_timeout(2500)
                page.evaluate("document.querySelector('.intro-x')?.click()")
                if not page.evaluate("ashWebGpu.ready() && crossOriginIsolated"):
                    raise RuntimeError("hardware WebGPU and isolation required")
                key = CONFIGS[name]
                golden = page.evaluate(GATE["SYNTH_JS"], GATE["cfg_for"](key, GATE["EXP"][key]))["golden"]
                assert golden["lenMatch"] and golden["relDb"] <= -80, golden
                if args.stages:
                    got = page.evaluate(STAGES, dict(reps=args.reps))
                    out.setdefault(rev, {})[name] = {"phases": [round(statistics.median(p), 2) for p in zip(*got["phases"])],
                                                     "stages": [[k, round(v, 3)] for k, v in got["stages"]]}
                    print(rev, name, out[rev][name], flush=True)
                    page.close()
                    continue
                for kind in ("new", "rush", "gain", "eq", "miss"):
                    times = page.evaluate(RUN, dict(kind=kind, reps=args.reps, pause=args.pause))
                    out.setdefault(rev, {}).setdefault(kind, {})[name] = round(statistics.median(times), 2)
                print(rev, name, {k: v[name] for k, v in out[rev].items()}, flush=True)
                page.close()
            browser.close()
            server.shutdown()
    if args.out:
        args.out.write_text(json.dumps(out, indent=1) + "\n")


if __name__ == "__main__":
    main()
