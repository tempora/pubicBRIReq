/**
 * Grid, room, input and render jobs on the main core's shared memory. Loaded by the page and
 * by js/ash-worker.js. The page fills in a batch (js/ash-worker-pool.js
 * runAshSharedJobs), then both sides claim jobs until none are left. A job
 * copies its input into its own core's memory and its result straight into the
 * engine's buffers.
 *
 * Control block, Int32: [0] batch counter the workers wait on, [1] size of the
 * shared memory in 64 KiB pages, then one slot per job type: next job, job
 * count, jobs done, jobs failed, arguments; from ASH_JOB_FLAGS on, one word
 * per job that is 1 once it is done.
 */
const ASH_JOB_SLOTS = { room: 16, grid: 48, render: 400, inputs: 480 };
const ASH_JOB_FLAGS = { [ASH_JOB_SLOTS.room]: 80, [ASH_JOB_SLOTS.grid]: 144, [ASH_JOB_SLOTS.render]: 416, [ASH_JOB_SLOTS.inputs]: 496 };
const ASH_JOB_CTL_WORDS = 496 + 64;
const ASH_JOB_CLOSED = 1 << 30; // "next job" of a slot without a batch
const ASH_ROOM_ARGS = ["src", "srcLen", "nFft", "dst", "spec", "sample", "sampleGroup", "sums", "fade", "fadeLen", "fadeStart", "delay", "sos", "nSec", "fb"];
const ASH_GRID_ARGS = ["src", "dirs", "perJob", "nRecv", "irLen", "keep", "lp", "nSec", "dst", "cells", "stride", "stats", "hp", "hpSec", "fb"];

const ASH_RENDER_ARGS = ["inputs", "eq", "n", "lead", "hop", "blocks", "dst", "crop", "peaks"];
const ASH_INPUT_ARGS = ["src", "len", "n", "hop", "blocks", "dst"];

function ashJobArgs(ctl, slot, names) {
  return Object.fromEntries(names.map((k, i) => [k, ctl[slot + 4 + i]]));
}

// Buffers of one core, kept between batches.
function ashJobBuffer(ex, own, name, bytes) {
  const b = own[name];
  if (b && b.bytes >= bytes) return b.ptr;
  if (b) ex.free_bytes(b.ptr, b.bytes);
  own[name] = { ptr: ex.alloc_bytes(bytes), bytes };
  return own[name].ptr;
}

function ashRoomJob(ex, own, shared, a, g) {
  const n = a.nFft, len = Math.min(a.srcLen, n), half = 4 * 32769;
  const buf = (name, bytes) => ashJobBuffer(ex, own, name, bytes);
  const pair = buf("pair", 8 * n), fade = buf("fade", 8 * a.fadeLen), sos = buf("sos", 40 * a.nSec), out = buf("out", 24);
  const spec = a.spec ? buf("spec", 4 * half) : 0, sample = g === a.sampleGroup ? buf("sample", 4 * n) : 0;
  const mem = ex.memory.buffer;
  const x = new Float32Array(mem, pair, 2 * n);
  for (let ear = 0; ear < 2; ear++) x.set(new Float32Array(shared, a.src + (2 * g + ear) * a.srcLen * 4, len), ear * n);
  // The buffer still holds the previous room.
  x.fill(0, len, n);
  x.fill(0, n + len);
  new Float64Array(mem, fade, a.fadeLen).set(new Float64Array(shared, a.fade, a.fadeLen));
  new Float64Array(mem, sos, 5 * a.nSec).set(new Float64Array(shared, a.sos, 5 * a.nSec));
  ex.room_pair(pair, n, len, fade, a.fadeLen, a.fadeStart, a.delay, sos, a.nSec, a.fb, spec, sample, out);
  new Float32Array(shared, a.dst + g * 8 * n, 2 * n).set(x);
  if (spec) new Float32Array(shared, a.spec + g * 4 * half, half).set(new Float32Array(mem, spec, half));
  if (sample) new Float32Array(shared, a.sample, n).set(new Float32Array(mem, sample, n));
  new Float64Array(shared, a.sums + g * 16, 2).set(new Float64Array(mem, out, 2));
}

function ashGridJob(ex, own, shared, a, j) {
  const from = j * a.perJob, n = Math.min(a.perJob, a.dirs - from), per = a.nRecv * a.irLen;
  const ir = ashJobBuffer(ex, own, "ir", 4 * a.perJob * per), lp = ashJobBuffer(ex, own, "lp", 40 * a.nSec);
  const out = ashJobBuffer(ex, own, "pairs", 4 * a.perJob * 512);
  const mem = ex.memory.buffer;
  new Float32Array(mem, ir, n * per).set(new Float32Array(shared, a.src + 4 * from * per, n * per));
  new Float64Array(mem, lp, 5 * a.nSec).set(new Float64Array(shared, a.lp, 5 * a.nSec));
  ex.align_pairs(ir, n, a.nRecv, a.irLen, a.keep, lp, a.nSec, out);
  new Float32Array(shared, a.dst + 4 * from * 512, n * 512).set(new Float32Array(mem, out, n * 512));
  if (!a.cells) return;
  const hp = ashJobBuffer(ex, own, "hp", 40 * a.hpSec), stats = ashJobBuffer(ex, own, "stats", 24 * a.perJob);
  const cells = ashJobBuffer(ex, own, "cells", 8 * a.perJob * a.stride);
  // Building the filter's model may have grown the memory.
  new Float64Array(ex.memory.buffer, hp, 5 * a.hpSec).set(new Float64Array(shared, a.hp, 5 * a.hpSec));
  ex.filter_pairs(out, 2 * n, hp, a.hpSec, a.fb, cells, stats);
  new Float32Array(shared, a.cells + 8 * from * a.stride, 2 * n * a.stride).set(new Float32Array(ex.memory.buffer, cells, 2 * n * a.stride));
  new Float32Array(shared, a.stats + 24 * from, 6 * n).set(new Float32Array(ex.memory.buffer, stats, 6 * n));
}

// One block of an output channel: its input's spectrum times the EQ's.
function ashRenderJob(ex, own, shared, a, j) {
  const from = (j % a.blocks) * a.hop, len = Math.min(a.hop, a.crop - from), half = a.n + 2;
  const spec = ashJobBuffer(ex, own, "renderIn", 8 * half), out = ashJobBuffer(ex, own, "renderOut", 4 * a.hop);
  const x = new Float32Array(ex.memory.buffer, spec, 2 * half);
  x.set(new Float32Array(shared, a.inputs + 4 * j * half, half));
  x.set(new Float32Array(shared, a.eq, half), half);
  const peak = ex.convolve_spectra(spec, spec + 4 * half, a.n, a.lead, out, len);
  const at = Math.floor(j / a.blocks) * a.crop + from;
  new Float32Array(shared, a.dst + 4 * at, len).set(new Float32Array(ex.memory.buffer, out, len));
  new Float32Array(shared, a.peaks, 4 * a.blocks)[j] = peak;
}

// Spectrum of one block of a render input.
function ashInputJob(ex, own, shared, a, j) {
  const from = (j % a.blocks) * a.hop, len = Math.min(a.n, a.len - from), half = a.n + 2;
  const x = ashJobBuffer(ex, own, "inputIn", 4 * a.n), out = ashJobBuffer(ex, own, "inputOut", 4 * half);
  new Float32Array(ex.memory.buffer, x, len).set(new Float32Array(shared, a.src + 4 * (Math.floor(j / a.blocks) * a.len + from), len));
  ex.transform_block(x, len, a.n, out);
  new Float32Array(shared, a.dst + 4 * j * half, half).set(new Float32Array(ex.memory.buffer, out, half));
}

// Claim and run jobs until every slot is empty, calling `between` after each.
// The next batch may open, and the memory may have grown, between any two claims.
function ashRunSharedJobs(ex, own, memory, ctl, between) {
  for (const [slot, names, job] of [[ASH_JOB_SLOTS.room, ASH_ROOM_ARGS, ashRoomJob], [ASH_JOB_SLOTS.grid, ASH_GRID_ARGS, ashGridJob],
    [ASH_JOB_SLOTS.render, ASH_RENDER_ARGS, ashRenderJob],
    [ASH_JOB_SLOTS.inputs, ASH_INPUT_ARGS, ashInputJob]]) {
    for (;;) {
      const i = Atomics.add(ctl, slot, 1);
      if (i >= Atomics.load(ctl, slot + 1)) break;
      try {
        // Growing by nothing refreshes a buffer object from before a growth.
        if (memory.buffer.byteLength < ctl[1] * 65536) memory.grow(0);
        job(ex, own, memory.buffer, ashJobArgs(ctl, slot, names), i);
      } catch (err) {
        console.error("ASH shared job failed:", err);
        Atomics.add(ctl, slot + 3, 1);
      }
      Atomics.store(ctl, ASH_JOB_FLAGS[slot] + i, 1);
      Atomics.add(ctl, slot + 2, 1);
      if (between) between();
    }
  }
}
