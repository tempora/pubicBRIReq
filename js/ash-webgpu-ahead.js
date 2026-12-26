/**
 * Renders ahead: after a generation, one GPU submission renders every setting
 * that is one EQ change away (room target, driver ear, loudness, roll-off,
 * calibration factor) with its peak, so the edit itself only looks it up.
 * tests/ash-warm.lean has the proofs of the shortcuts taken here. Created by
 * js/ash-webgpu.js once the device is up; without it edits render on demand.
 *
 * Transforms have length 65536 (two passes of 256 x 256 points), the search for
 * the peak 1024. Buffers, in elements:
 *   V (complex): spectra of the EQ parts, calibration FIRs and inputs, `N` each,
 *     then the first taps of each EQ and first samples of each direction, 1024 each.
 *   F (real): EQ parts, calibration FIRs, EQs, inputs, first samples, bounds, peaks.
 */
function createAshAhead(device, twiddles) {
  const N = 65536, PARTS = 64, CALS = 24, INPUTS = 8, SETS = 96, DIRS = 1800, CHUNK = 32, MOST = 192 * 2 ** 20, EARLY = 512, TAPS = 16384, CROP = 131072;
  const V = { part: 0, cal: PARTS * N, input: (PARTS + CALS) * N, head: (PARTS + CALS + INPUTS) * N };
  V.early = V.head + SETS * 1024;
  V.end = V.early + DIRS * 1024;
  const F = { part: 0, cal: PARTS * 4096 };
  F.eq = F.cal + CALS * 8192;
  F.input = F.eq + SETS * TAPS;
  F.early = F.input + 4 * CROP;
  F.bound = F.early + DIRS * 2 * EARLY;
  F.norm = F.bound + DIRS * 8;
  F.peak = F.norm + SETS * 4;
  F.taps = F.peak + SETS * DIRS * 2;
  F.end = F.taps + 8192;

  const common = `
struct P { first: u32, lead: u32, hop: u32, blocks: u32, crop: u32, taps: u32, firLen: u32, m: u32, dirs: u32, sets: u32, basis: u32, window: u32, up: u32, frames: u32, results: u32, resampled: u32 };
struct Setting { cal: u32, room: u32, ear: u32, roll: u32, loud: u32 };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> tw: array<vec2f>;
@group(0) @binding(2) var<storage, read> tab: array<f32>;
@group(0) @binding(3) var<storage, read> settings: array<u32>;
@group(0) @binding(4) var<storage, read_write> V: array<vec2f>;
@group(0) @binding(5) var<storage, read_write> T: array<vec2f>;
@group(0) @binding(6) var<storage, read_write> F: array<f32>;
@group(0) @binding(7) var<storage, read_write> O: array<f32>;
const NN = ${N}u; const NONE = 0xffffffffu;
fn cmul(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
fn fft4(v: ptr<function, array<vec2f, 4>>) {
  let a = (*v)[0] + (*v)[2]; let b = (*v)[0] - (*v)[2];
  let c = (*v)[1] + (*v)[3]; let d = (*v)[1] - (*v)[3];
  let e = vec2f(d.y, -d.x);
  (*v)[0] = a + c; (*v)[1] = b + e; (*v)[2] = a - c; (*v)[3] = b - e;
}`;
  // Rounds of radix 4 over `size` points in one workgroup; output i of
  // invocation j is j + (size / 4) i.
  const fftWgsl = (size) => {
    const rounds = Math.log2(size) / 2;
    return `
var<workgroup> A: array<vec2f, ${size}>;
var<workgroup> B: array<vec2f, ${size}>;
fn fft(j: u32, v: ptr<function, array<vec2f, 4>>) {
  fft4(v);
${Array.from({ length: rounds - 1 }, (_, r) => {
      const n = 4 ** r, to = "AB"[r % 2];
      return `  for (var i = 0u; i < 4u; i++) { ${to}[(j / ${n}u) * ${4 * n}u + j % ${n}u + ${n}u * i] = (*v)[i]; }
  workgroupBarrier();
  for (var i = 0u; i < 4u; i++) { (*v)[i] = cmul(${to}[j + ${size / 4}u * i], tw[i * (j % ${4 * n}u) * ${N / (16 * n)}u]); }
  fft4(v);`;
    }).join("\n")}
}`;
  };
  // One length N transform per workgroup row: `load` sets v[i] for input n of
  // transform t, `store` takes output k.
  const transform = (name, load, store) => `
@compute @workgroup_size(64) fn ${name}A(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  let t = p.first + g.y;
  var v: array<vec2f, 4>;
  for (var i = 0u; i < 4u; i++) { let n = 256u * (j + 64u * i) + g.x; ${load} }
  fft(j, &v);
  for (var i = 0u; i < 4u; i++) { let c = j + 64u * i; T[g.y * NN + c * 256u + g.x] = cmul(v[i], tw[g.x * c]); }
}
@compute @workgroup_size(64) fn ${name}B(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  let t = p.first + g.y;
  var v: array<vec2f, 4>;
  for (var i = 0u; i < 4u; i++) { v[i] = T[g.y * NN + g.x * 256u + j + 64u * i]; }
  fft(j, &v);
  for (var i = 0u; i < 4u; i++) { let k = g.x + 256u * (j + 64u * i); ${store} }
}`;
  const longWgsl = `${common}${fftWgsl(256)}
fn part(i: u32, k: u32) -> vec2f { return V[i * NN + k]; }
// Spectrum of a setting's EQ.
fn eq(s: u32, k: u32) -> vec2f {
  var e = V[${V.cal}u + settings[8u * s] * NN + k];
  for (var i = 1u; i < 5u; i++) { let at = settings[8u * s + i]; if (at != NONE) { e = cmul(e, part(at, k)); } }
  return e;
}
fn folded(k: u32) -> vec2f {
  let step = NN / p.m; let r = k % step;
  if (r <= step / 2u) { return V[p.basis + r * p.m + k / step]; }
  let c = NN - k;
  return V[p.basis + (c % step) * p.m + c / step] * vec2f(1.0, -1.0);
}
${transform("part", `v[i] = vec2f(0.0); if (n < 4096u) { v[i].x = F[t * 4096u + n]; }`, "V[t * NN + k] = v[i];")}
${transform("design", `let z = folded(n) * bitcast<f32>(settings[${8 * SETS}u + t]); v[i] = exp(clamp(z.x, -30.0, 30.0)) * vec2f(cos(z.y), -sin(z.y));`,
    `if (k < p.firLen) { F[${F.cal}u + t * 8192u + k] = v[i].x * tab[p.window + k]; }`)}
${transform("cal", `v[i] = vec2f(0.0); if (n < p.firLen) { v[i].x = F[${F.cal}u + t * 8192u + n]; }`, `V[${V.cal}u + t * NN + k] = v[i];`)}
// Both ears as one complex signal: the EQ is real.
${transform("input", `let at = i32((t % p.blocks) * p.hop + n) - i32(p.lead); let ch = ${F.input}u + (t / p.blocks) * 2u * p.crop;
    v[i] = vec2f(0.0); if (at >= 0 && at < i32(p.crop)) { v[i] = vec2f(F[ch + u32(at)], F[ch + p.crop + u32(at)]); }`, `V[${V.input}u + t * NN + k] = v[i];`)}
${transform("render", `let per = 2u * p.blocks; v[i] = cmul(V[${V.input}u + (t % per) * NN + n], eq(t / per, n)) * vec2f(1.0, -1.0);`,
    `let per = 2u * p.blocks; let b = t % p.blocks;
    if (k >= p.lead && k < p.lead + p.hop) { let at = b * p.hop + k - p.lead;
      if (at < p.crop) { let ch = ((t / per) * 4u + ((t % per) / p.blocks) * 2u) * p.crop + at; let y = v[i] / f32(NN); O[ch] = y.x; O[ch + p.crop] = -y.y; } }`)}
${transform("taps", "v[i] = eq(t, n) * vec2f(1.0, -1.0);", `if (k < p.taps) { F[${F.eq}u + t * ${TAPS}u + k] = v[i].x / f32(NN); }`)}`;

  const shortWgsl = `${common}${fftWgsl(1024)}
// Energy of each EQ from tap 0, 256 and 257 on, for the bound on late samples.
@compute @workgroup_size(256) fn norms(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  let at = ${F.eq}u + g.x * ${TAPS}u;
  var s = vec4f(0.0);
  for (var k = j; k < p.taps; k += 256u) { let e = F[at + k]; let q = e * e;
    if (k < 256u) { s.x += q; } else { s.y += q; }
    if (k > 256u) { s.z += q; } }
  A[j] = s.xy; B[j] = s.zw;
  workgroupBarrier();
  if (j < 16u) { var x = vec2f(0.0); var y = vec2f(0.0); for (var i = j; i < 256u; i += 16u) { x += A[i]; y += B[i]; } A[256u + j] = x; B[256u + j] = y; }
  workgroupBarrier();
  if (j == 0u) { var x = vec2f(0.0); var y = 0.0; for (var i = 0u; i < 16u; i++) { x += A[256u + i]; y += B[256u + i].x; }
    let o = ${F.norm}u + 4u * g.x; F[o] = sqrt(x.x + x.y); F[o + 1u] = sqrt(x.x); F[o + 2u] = sqrt(x.y); F[o + 3u] = sqrt(y); }
}
@compute @workgroup_size(256) fn heads(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  var v: array<vec2f, 4>;
  for (var i = 0u; i < 4u; i++) { let n = j + 256u * i; v[i] = vec2f(0.0); if (n < min(${EARLY}u, p.taps)) { v[i].x = F[${F.eq}u + g.x * ${TAPS}u + n]; } }
  fft(j, &v);
  for (var i = 0u; i < 4u; i++) { V[${V.head}u + g.x * 1024u + j + 256u * i] = v[i]; }
}
@compute @workgroup_size(256) fn early(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  var v: array<vec2f, 4>; let at = ${F.early}u + g.x * ${2 * EARLY}u;
  for (var i = 0u; i < 4u; i++) { let n = j + 256u * i; v[i] = vec2f(0.0); if (n < ${EARLY}u) { v[i] = vec2f(F[at + n], F[at + ${EARLY}u + n]); } }
  fft(j, &v);
  for (var i = 0u; i < 4u; i++) { V[${V.early}u + g.x * 1024u + j + 256u * i] = v[i]; }
}
// Largest early sample of direction x after EQ y, and the bound on its late ones.
@compute @workgroup_size(256) fn peaks(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  var v: array<vec2f, 4>;
  for (var i = 0u; i < 4u; i++) { let k = j + 256u * i; v[i] = cmul(V[${V.early}u + g.x * 1024u + k], V[${V.head}u + g.y * 1024u + k]) * vec2f(1.0, -1.0); }
  fft(j, &v);
  var m = 0.0;
  for (var i = 0u; i < 4u; i++) { if (j + 256u * i < min(${EARLY}u, p.crop)) { m = max(m, max(abs(v[i].x), abs(v[i].y))); } }
  workgroupBarrier();
  A[j].x = m;
  workgroupBarrier();
  if (j < 16u) { var x = 0.0; for (var i = j; i < 256u; i += 16u) { x = max(x, A[i].x); } B[j].x = x; }
  workgroupBarrier();
  if (j == 0u) {
    var x = 0.0; for (var i = 0u; i < 16u; i++) { x = max(x, B[i].x); }
    var late = 0.0; let q = ${F.norm}u + 4u * g.y;
    if (p.crop > ${EARLY}u) { for (var e = 0u; e < 2u; e++) { let b = ${F.bound}u + g.x * 8u + 4u * e;
      late = max(late, F[b] * F[q + 3u] + F[b + 1u] * F[q] + F[b + 2u] * F[q + 1u] + F[b + 3u] * F[q + 2u]); } }
    let o = ${F.peak}u + 2u * (g.y * p.dirs + g.x); F[o] = x / 1024.0; F[o + 1u] = late;
  }
}
@compute @workgroup_size(256) fn largest(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  var m = vec2f(0.0);
  for (var d = j; d < p.dirs; d += 256u) { let o = ${F.peak}u + 2u * (g.x * p.dirs + d); m = max(m, vec2f(F[o], F[o + 1u])); }
  A[j] = m;
  workgroupBarrier();
  if (j < 16u) { var x = vec2f(0.0); for (var i = j; i < 256u; i += 16u) { x = max(x, A[i]); } B[j] = x; }
  workgroupBarrier();
  if (j == 0u) { var x = vec2f(0.0); for (var i = 0u; i < 16u; i++) { x = max(x, B[i]); }
    let o = p.results + 2u * g.x; O[o] = x.x; O[o + 1u] = x.y; }
}
// 44100 Hz times up / 147, both of native/ash-core/src/dsp.rs export_pair. The
// gain is applied to the result: resampling is linear.
@compute @workgroup_size(256) fn resample(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) g: vec3u) {
  let j = g.x * 256u + l;
  if (j >= p.frames) { return; }
  let center = i32(j * 147u / p.up); let phase = (j * 147u) % p.up;
  var s = 0.0;
  for (var t = select(0u, 1u, phase > 0u); t <= 20u; t++) {
    let i = center - 10 + i32(t);
    if (i >= 0 && i < i32(p.crop)) { s += O[g.y * p.crop + u32(i)] * F[${F.taps}u + (20u - t) * p.up + phase]; }
  }
  O[p.resampled + g.y * p.frames + j] = s;
}`;
  const LONG = ["part", "design", "cal", "input", "render", "taps"].flatMap((n) => [n + "A", n + "B"]);
  const SHORT = ["norms", "heads", "early", "peaks", "largest", "resample"];

  const layout = device.createBindGroupLayout({
    entries: ["uniform", "read-only-storage", "read-only-storage", "read-only-storage", "storage", "storage", "storage", "storage"]
      .map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type, hasDynamicOffset: binding === 0, ...(binding ? {} : { minBindingSize: 64 }) } }))
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const pipes = {};
  const ready = Promise.all([[longWgsl, LONG], [shortWgsl, SHORT]].flatMap(([code, names]) => {
    const module = device.createShaderModule({ code });
    return names.map(async (entryPoint) => { pipes[entryPoint] = await device.createComputePipelineAsync({ layout: pipelineLayout, compute: { module, entryPoint } }); });
  }));

  const STORAGE = 0x80, SRC = 4, DST = 8, UNIFORM = 0x40, READ = 1;
  const buffer = (size, usage) => device.createBuffer({ size, usage });
  let mem = null; // allocated on first use
  const partIds = new Map(); // FIR array -> its place
  let current = null; // finished batch: { entries, read, data }
  let spare = null, running = false, wanted = null;
  let heldInputs = null, heldTaps = null;
  const warm = new WeakSet(); // buffers whose pages this process has touched

  function allocate() {
    mem = {
      V: buffer(8 * (V.end + 9 * 8192), STORAGE | DST), T: buffer(8 * N * CHUNK, STORAGE), F: buffer(4 * F.end, STORAGE | DST),
      settings: buffer(4 * (8 * SETS + CALS), STORAGE | DST), uniform: buffer(256 * 256, UNIFORM | DST), out: null
    };
  }
  function partId(fir, fresh) {
    if (!fir) return 0xffffffff;
    if (!partIds.has(fir)) {
      if (partIds.size === PARTS || fir.length > 4096) return -1;
      const id = partIds.size;
      partIds.set(fir, id);
      const x = new Float32Array(4096);
      x.set(fir);
      device.queue.writeBuffer(mem.F, 4 * (F.part + id * 4096), x);
      fresh.push(id);
    }
    return partIds.get(fir);
  }

  /**
   * job: { settings: [{ key, refs, factor, firs: [room, ear, roll, loud] }],
   * crop, taps, firLen, dirs, up, resampler (null = 44100 Hz), frames, inputsKey, inputs() -> Float32Array [4][crop],
   * early() -> [Float32Array [dirs][2][512], Float32Array [dirs][2][4]],
   * basis: { buffer, offset, floats, m }, tables: { buffer, window } }
   */
  async function run(job) {
    if (!mem) allocate();
    const { crop, taps, firLen, dirs, basis } = job, fresh = [];
    const factors = [...new Set(job.settings.map((s) => s.factor))];
    const list = job.settings.map((s) => ({ ...s, ids: s.firs.map((f) => partId(f, fresh)) })).filter((s) => !s.ids.includes(-1)).slice(0, SETS);
    if (!list.length || factors.length > CALS || taps > TAPS || crop > CROP || dirs > DIRS) return;
    const whole = crop + taps - 1 <= N, lead = whole ? 0 : taps - 1, hop = whole ? crop : N - lead, blocks = Math.ceil(crop / hop);
    // Outputs at 44100 Hz, then the part to read: at the export rate, peaks.
    const { resampler, frames } = job, raw = 4 * list.length * crop, resampled = resampler ? raw : 0;
    const results = resampled + 4 * list.length * frames, words = results + 2 * list.length;
    const outBytes = 4 * (words - resampled);
    if (2 * blocks > INPUTS || 4 * words > device.limits.maxStorageBufferBindingSize || outBytes > MOST) return;

    const table = new Uint32Array(8 * SETS + CALS);
    list.forEach((s, i) => table.set([factors.indexOf(s.factor), ...s.ids], 8 * i));
    new Float32Array(table.buffer).set(factors, 8 * SETS);
    device.queue.writeBuffer(mem.settings, 0, table);
    const newInputs = heldInputs !== job.inputsKey;
    if (newInputs) {
      heldInputs = null;
      device.queue.writeBuffer(mem.F, 4 * F.input, job.inputs());
      const [early, bounds] = job.early();
      device.queue.writeBuffer(mem.F, 4 * F.early, early);
      device.queue.writeBuffer(mem.F, 4 * F.bound, bounds);
    }
    if (resampler && heldTaps !== resampler) {
      device.queue.writeBuffer(mem.F, 4 * F.taps, resampler);
      heldTaps = resampler;
    }
    if (!mem.out || mem.out.size < 4 * words) { mem.out?.destroy(); mem.out = buffer(4 * words, STORAGE | SRC); }

    const uniforms = [], passes = [];
    const add = (name, x, y, first = 0) => {
      passes.push([name, x, y, 256 * uniforms.length]);
      uniforms.push([first, lead, hop, blocks, crop, taps, firLen, basis.m, dirs, list.length, V.end, job.tables.window, job.up, frames, results, resampled]);
    };
    const transforms = (name, count, start = 0) => {
      for (let i = 0; i < count; i += CHUNK) for (const pass of "AB") add(name + pass, 256, Math.min(CHUNK, count - i), start + i);
    };
    if (fresh.length) transforms("part", fresh.length, fresh[0]);
    transforms("design", factors.length);
    transforms("cal", factors.length);
    if (newInputs) transforms("input", 2 * blocks);
    transforms("render", 2 * blocks * list.length);
    transforms("taps", list.length);
    add("norms", list.length, 1);
    add("heads", list.length, 1);
    if (newInputs) add("early", dirs, 1);
    add("peaks", dirs, list.length);
    add("largest", list.length, 1);
    if (resampler) add("resample", Math.ceil(frames / 256), 4 * list.length);
    if (uniforms.length > 256) return;
    const params = new Uint32Array(64 * uniforms.length);
    uniforms.forEach((u, i) => params.set(u, 64 * i));
    device.queue.writeBuffer(mem.uniform, 0, params);

    const entries = [mem.uniform, twiddles, job.tables.buffer, mem.settings, mem.V, mem.T, mem.F, mem.out]
      .map((b, binding) => ({ binding, resource: binding ? { buffer: b } : { buffer: b, size: 64 } }));
    device.pushErrorScope("validation");
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(basis.buffer, basis.offset, mem.V, 8 * V.end, 4 * basis.floats);
    const pass = encoder.beginComputePass(), group = device.createBindGroup({ layout, entries });
    for (const [name, x, y, at] of passes) {
      pass.setPipeline(pipes[name]);
      pass.setBindGroup(0, group, [at]);
      pass.dispatchWorkgroups(x, y);
    }
    pass.end();
    let read = spare;
    spare = null;
    if (!read || read.size < outBytes) { read?.destroy(); read = buffer(outBytes, READ | DST); }
    encoder.copyBufferToBuffer(mem.out, 4 * resampled, read, 0, outBytes);
    device.queue.submit([encoder.finish()]);
    const error = device.popErrorScope();
    await read.mapAsync(READ, 0, outBytes);
    if (await error) { read.destroy(); throw new Error((await error).message); }
    if (newInputs) heldInputs = job.inputsKey;
    // Kept mapped: an edit copies only the setting it needs.
    const data = new Float32Array(read.getMappedRange(0, outBytes)), at = 4 * list.length * frames;
    const found = [];
    list.forEach((s, i) => {
      const peak = data[at + 2 * i], late = data[at + 2 * i + 1];
      // Late samples can only matter if their bound reaches the early peak.
      if (peak > 0 && late * 1.003 < peak) found.push({ key: s.key, refs: s.refs, peak, from: 4 * i * frames, length: 4 * frames });
    });
    if (current) { current.read.unmap(); spare?.destroy(); spare = current.read; }
    current = { found, read, data };
    if (!warm.has(read)) {
      await touchPages(data);
      warm.add(read);
    }
  }

  return {
    ready,
    /** Render `make()` (a job or null) in the background; a newer call replaces a waiting one. */
    async request(make) {
      wanted = make;
      if (running) return;
      running = true;
      try {
        await ready;
        while (wanted) {
          const next = wanted;
          wanted = null;
          const job = next();
          if (job) await run(job);
        }
      } catch (err) {
        console.warn("Rendering ahead failed:", err);
        heldInputs = heldTaps = null;
        partIds.clear();
      } finally {
        running = false;
      }
    },
    /** { peak, samples } (unscaled, at the export rate) of a setting rendered ahead, or null. Read `samples` right away. */
    find(key, same) {
      const hit = current?.found.find((e) => e.key === key && same(e.refs));
      return hit ? { peak: hit.peak, samples: current.data.subarray(hit.from, hit.from + hit.length) } : null;
    },
    busy: () => running,
    release() {
      wanted = null;
      if (running) return;
      current?.read.destroy();
      spare?.destroy();
      if (mem) for (const b of Object.values(mem)) b?.destroy();
      current = spare = mem = heldInputs = heldTaps = null;
      partIds.clear();
    }
  };
}
