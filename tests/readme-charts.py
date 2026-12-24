#!/usr/bin/env python3
"""Render the README performance charts from the benchmark JSON files.

Inputs (written by the bench scripts; readme-webgpu-bench.json holds medians):
  tests/readme-ash-bench.json   -> media/readme/perf-vs-ash-toolset.png
  tests/readme-dsp-bench.json   -> media/readme/perf-dsp-briq-vs-effetune.png
  tests/readme-webgpu-bench.json -> media/readme/perf-webgpu-{before-after,progress,stages}.png
"""
import json, os, statistics
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BG = "#0b1220"
GRID = "#253045"
TEXT = "#e2e8f0"
MUTED = "#cbd5e1"
ORANGE = "#f59e0b"
CYAN = "#22d3ee"
PURPLE = "#a78bfa"

plt.rcParams.update({
    "font.family": "DejaVu Sans",
    "figure.facecolor": BG,
    "axes.facecolor": BG,
    "savefig.facecolor": BG,
    "text.color": TEXT,
    "axes.labelcolor": MUTED,
    "xtick.color": MUTED,
    "ytick.color": MUTED,
    "axes.edgecolor": "#334155",
})


def style_axes(ax):
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.grid(axis="y", color=GRID, linewidth=0.8, alpha=0.9)
    ax.set_axisbelow(True)
    ax.tick_params(length=0, labelsize=10)


def grouped_chart(labels, a_vals, b_vals, a_label, b_label, title, ylabel,
                  out_path, fmt, ratio_fn, footnote=None):
    fig, ax = plt.subplots(figsize=(10, 4.2), dpi=150)
    n = len(labels)
    xs = list(range(n))
    w = 0.38
    ax.bar([x - w / 2 for x in xs], a_vals, width=w, color=ORANGE, label=a_label)
    ax.bar([x + w / 2 for x in xs], b_vals, width=w, color=CYAN, label=b_label)
    ymax = max(max(a_vals), max(b_vals))
    for x, a, b in zip(xs, a_vals, b_vals):
        ax.text(x - w / 2, a + ymax * 0.015, fmt(a), ha="center", va="bottom",
                color=MUTED, fontsize=9.5)
        ax.text(x + w / 2, b + ymax * 0.015, fmt(b), ha="center", va="bottom",
                color=MUTED, fontsize=9.5)
        ax.text(x, max(a, b) + ymax * 0.10, ratio_fn(a, b), ha="center", va="bottom",
                color=PURPLE, fontsize=12, fontweight="bold")
    ax.set_xticks(xs)
    ax.set_xticklabels(labels, fontsize=10)
    ax.set_ylabel(ylabel, fontsize=11)
    ax.set_ylim(0, ymax * 1.23)
    style_axes(ax)
    ax.set_title(title, color=TEXT, fontsize=12.5, pad=12, loc="left")
    leg = ax.legend(loc="upper left", frameon=False, fontsize=10,
                    bbox_to_anchor=(0.0, 0.98), handlelength=1.4)
    for t in leg.get_texts():
        t.set_color(MUTED)
    if footnote:
        fig.text(0.075, 0.018, footnote, color="#94a3b8", fontsize=8.2, linespacing=1.4)
    fig.subplots_adjust(left=0.075, right=0.985, top=0.86, bottom=0.21 if footnote else 0.14)
    fig.savefig(out_path, dpi=150)
    plt.close(fig)


def render_ash():
    data = json.load(open(os.path.join(ROOT, "tests", "readme-ash-bench.json")))
    labels = [c["label"] for c in data["configs"]]
    keys = [c["key"] for c in data["configs"]]
    up = [statistics.median(data["upstream"][k]) for k in keys]
    br = [statistics.median(data["browser"][k]["times"]) for k in keys]
    out = os.path.join(ROOT, "media", "readme", "perf-vs-ash-toolset.png")
    grouped_chart(
        labels, up, br,
        "ASH-Toolset (upstream, Python)", "MyBRIR (Rust/WASM, browser)",
        "BRIR synthesis speed: ASH-Toolset vs MyBRIR  (SADIE-KEMAR, same settings, same machine)",
        "BRIR synthesis time (seconds, lower is better)",
        out,
        lambda v: f"{v:.2f}s",
        lambda a, b: f"{a / b:.1f}× faster",
    )
    ratios = [a / b for a, b in zip(up, br)]
    print("ASH medians upstream:", [round(v, 3) for v in up])
    print("ASH medians browser: ", [round(v, 3) for v in br])
    print("ASH ratios:          ", [round(v, 2) for v in ratios])


def render_dsp():
    data = json.load(open(os.path.join(ROOT, "tests", "readme-dsp-bench.json")))
    briq = data["briq"]
    eff = data["effetune"]
    groups = [
        ("Full chain", "full"),
        ("IR only\nlatency 1024", "ir"),
        ("IR only\nlatency 0", "ir_l0"),
        ("PEQ only\n(4 × 15 band)", "peq"),
        ("Node create\n(per build)", "create"),
    ]
    labels = [g[0] for g in groups]
    a_vals, b_vals = [], []
    for _, key in groups:
        if key == "create":
            a_vals.append(eff["workloads"]["full"]["createMsMedian"])
            b_vals.append(briq["workloads"]["full"]["createMsMedian"])
        else:
            a_vals.append(eff["workloads"][key]["renderMsMedian"])
            b_vals.append(briq["workloads"][key]["renderMsMedian"])

    b_bytes = briq["artifacts"]["vendor/briq/briq-simd.wasm"]["bytes"]
    b_compile = briq["artifacts"]["vendor/briq/briq-simd.wasm"]["compileMs"]
    e_art = eff["artifacts"]["vendor/@effetune/dsp/dist/assets/effetune-dsp.simd.wasm"]
    footnote = (f"WASM binary: briq {b_bytes / 1e6:.1f} MB (compile {b_compile:.1f} ms) vs "
                f"EffeTune {e_art['bytes'] / 1e6:.1f} MB (compile {e_art['compileMs']:.1f} ms).\n"
                "Lower is better; factory preset + reference BRIR, 5 s stereo render, 5-rep medians.")

    def ratio(a, b):
        r = a / b
        if r >= 1.05:
            return f"{r:.1f}× faster"
        if r <= 0.95:
            return f"{r:.2f}×"
        return "parity"

    out = os.path.join(ROOT, "media", "readme", "perf-dsp-briq-vs-effetune.png")
    grouped_chart(
        labels, a_vals, b_vals,
        "EffeTune (upstream SIMD WASM)", "briq (Rust/WASM)",
        "DSP efficiency: EffeTune vs briq  (same preset, same BRIR, same machine)",
        "Time (milliseconds, lower is better)",
        out,
        lambda v: f"{v:.0f} ms" if v >= 10 else f"{v:.1f} ms",
        ratio,
        footnote=footnote,
    )
    print("DSP EffeTune:", [round(v, 2) for v in a_vals])
    print("DSP briq:    ", [round(v, 2) for v in b_vals])
    print("DSP ratios:  ", [round(a / b, 2) for a, b in zip(a_vals, b_vals)])


# Keeps gridlines out of value labels.
PAD = dict(facecolor=BG, edgecolor="none", pad=1.5)
# Phases of a WebGPU generation; validated against BG for colour blindness.
PHASES = [("Grid + room", "#338ced"), ("Calibration", "#e76624"), ("EQ and output", "#00a888")]


def webgpu_figure(size, title, footnote, legend, left, bottom, top=0.84):
    fig = plt.figure(figsize=size, dpi=150)
    fig.text(0.02, 0.955, title, fontsize=14.5, fontweight="bold", va="top")
    fig.text(0.02, 0.025, footnote, color="#94a3b8", fontsize=8.6, linespacing=1.5)
    handles = [plt.Rectangle((0, 0), 1, 1, color=c) for _, c in legend]
    fig.legend(handles, [n for n, _ in legend], loc="upper right", bbox_to_anchor=(0.985, 0.975),
               ncol=len(legend), frameon=False, fontsize=10.5, labelcolor=MUTED, handlelength=1.6)
    fig.subplots_adjust(left=left, right=0.975, top=top, bottom=bottom)
    return fig


def hbar_axes(ax, xmax):
    style_axes(ax)
    ax.grid(axis="y", visible=False)
    ax.grid(axis="x", color=GRID, linewidth=0.8)
    ax.spines["bottom"].set_visible(False)
    ax.set_xlim(0, xmax)
    ax.invert_yaxis()


def render_webgpu():
    data = json.load(open(os.path.join(ROOT, "tests", "readme-webgpu-bench.json")))
    media = os.path.join(ROOT, "media", "readme")
    machine = data["machine"] + "."

    rows = data["progress"]
    fig = webgpu_figure((12, 5.4), "BRIR generation time, change by change",
                        f"AS-043, High, new listener and room each time. Medians of {rows[0]['runs']} generations over 4 browser launches, "
                        f"all versions interleaved.\nFrom \"Graph analysis after delivery\" on, the graphs follow about 2 ms after the BRIR. {machine}",
                        PHASES, 0.275, 0.2)
    ax = fig.add_subplot()
    hbar_axes(ax, 34)
    for y, r in enumerate(rows):
        x = 0
        for (_, color), end in zip(PHASES, (r["gridRoom"], r["calibrated"], r["total"])):
            ax.barh(y, end - x, left=x, height=0.56, color=color, edgecolor=BG, linewidth=1.4)
            x = end
        ax.text(x + 0.35, y, f"{x:.1f} ms", va="center", fontsize=11, color=TEXT, bbox=PAD,
                fontweight="bold" if y in (0, len(rows) - 1) else "normal")
    ax.set_yticks(range(len(rows)), [r["label"] for r in rows], fontsize=11, color=TEXT)
    ax.set_xlabel("Milliseconds until the BRIR is ready (lower is better)", fontsize=10.5)
    fig.savefig(os.path.join(media, "perf-webgpu-progress.png"))
    plt.close(fig)

    s = data["stages"]
    ms = dict(s["meanMs"])
    groups = [
        (0, "Settings, handing out jobs", ["settings, filters", "post grid+room jobs"]),
        (0, "Workers build grid and room", ["grid + room (workers)"]),
        (1, "Upload to the GPU", ["send upload to GPU"]),
        (1, "Levels and bass alignment", ["levels + sub alignment"]),
        (1, "GPU wait", ["submit calibration", "CPU work during GPU", "rest of GPU wait"]),
        (1, "Read the result back", ["read back result"]),
        (2, "EQ design", ["EQ design"]),
        (2, "Hand outputs to workers", ["prepare 4 output channels"]),
        (2, "Peak search", ["peak search"]),
        (2, "Wait for output convolution", ["wait for output convolution"]),
        (2, "Export scaling, status text", ["export scaling", "status text, toast, hand over"]),
    ]
    assert sorted(k for _, _, ks in groups for k in ks) == sorted(ms)
    fig = webgpu_figure((12, 5.8), "Where the time goes in one BRIR generation",
                        f"AS-043, High, new listener and room. Mean of {s['runs']} generations over 5 browser launches, commit {data['commit']}. "
                        f"Main thread, left to right in time.\nThe main thread builds the room base and output channels for about 1 ms of the GPU wait. {machine}",
                        PHASES, 0.235, 0.185)
    ax = fig.add_subplot()
    hbar_axes(ax, 11.6)
    x = 0
    for y, (phase, label, keys) in enumerate(groups):
        w = sum(ms[k] for k in keys)
        ax.barh(y, w, left=x, height=0.56, color=PHASES[phase][1])
        x += w
        ax.text(x + 0.1, y, f"{w:.1f} ms", va="center", fontsize=10.5, color=TEXT, bbox=PAD)
    ax.set_yticks(range(len(groups)), [g[1] for g in groups], fontsize=11, color=TEXT)
    ax.set_xticks(range(0, 12, 2))
    ax.set_xlabel("Milliseconds since the start of the generation", fontsize=10.5)
    fig.savefig(os.path.join(media, "perf-webgpu-stages.png"))
    plt.close(fig)

    v = data["vsMain"]
    versions = [("Before (main)", "#d97706"), ("After (engine-rework)", "#0e9fbc")]
    fig = webgpu_figure((15, 5.4), "BRIR generation on WebGPU, before and after the engine rework",
                        f"Median of {v['runs']} generations per bar, workers warm, datasets already loaded. An EQ change needs no calibration.\n"
                        f"Before includes the graph update; after, the graphs follow 2 to 7 ms later. {machine}",
                        versions, 0.05, 0.23, 0.8)
    configs = [("low", "AS-043\nLow"), ("medium", "AS-043\nMedium"), ("high", "AS-043\nHigh"), ("long", "AS-003\nlong room"), ("5sector", "AS-015\n5-sector")]
    axes = fig.subplots(1, 3, sharey=True)
    fig.subplots_adjust(wspace=0.06)
    for ax, (kind, name) in zip(axes, [("new", "New listener and room"), ("gain", "Direct gain changed"), ("eq", "EQ setting changed")]):
        style_axes(ax)
        ax.spines["left"].set_visible(False)
        for i, (key, _) in enumerate(configs):
            a, b = v["cases"][kind][key]["main"][0], v["cases"][kind][key]["now"][0]
            for dx, val, (_, color) in ((-0.195, a, versions[0]), (0.195, b, versions[1])):
                ax.bar(i + dx, val, width=0.36, color=color)
                ax.text(i + dx, val + 1, f"{val:.0f}", ha="center", va="bottom", fontsize=10, color=MUTED, bbox=PAD)
            ax.text(i, a + 6, f"{a / b:.1f}×", ha="center", va="bottom", fontsize=12.5, fontweight="bold", bbox=PAD)
        ax.set_xticks(range(len(configs)), [c[1] for c in configs], fontsize=9.5)
        ax.set_title(name, loc="left", fontsize=12, color=TEXT, pad=10)
        ax.set_ylim(0, 90)
        ax.set_yticks(range(0, 81, 20))
    axes[0].set_ylabel("Generation time (ms, lower is better)", fontsize=10.5)
    fig.savefig(os.path.join(media, "perf-webgpu-before-after.png"))
    plt.close(fig)


if __name__ == "__main__":
    render_ash()
    render_dsp()
    render_webgpu()
