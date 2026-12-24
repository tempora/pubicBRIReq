/**
 * WebGPU path for the heavy stage of js/ash-synthesis.js, the integrated
 * diffuse-field calibration. Optional accelerator: any missing feature,
 * validation error or device loss leaves the ash-core WASM workers in charge.
 *
 * Each of the main-thread engine's cells (native/ash-core/src/engine.rs) is 256
 * samples plus the amplitudes of a few fixed decaying modes. Pass 1 does the
 * zero-pruned 65536-point real FFT (k = 256 q + r: one 256-point FFT per r),
 * adds the modes' spectra, the room and the sub, and sums dB per elevation;
 * pass 2 averages.
 */
const ashWebGpu = (() => {
  const N = 65536, H = 32769, NAZ = 72, NS = 256;
  let gpu = null; // { device, twiddles, pipelines, staging, cells, modes, room, sub }
  let starting = null;

  const spectrumWgsl = (nb) => `
struct U { roomGain: f32, elevs: u32, hasRoom: u32, hasSub: u32, cellGain: f32 };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> y: array<f32>;
@group(0) @binding(2) var<storage, read> tw: array<vec2f>;
@group(0) @binding(3) var<storage, read> modes: array<vec2f>;
@group(0) @binding(4) var<storage, read> room: array<vec2f>;
@group(0) @binding(5) var<storage, read> group: array<u32>;
@group(0) @binding(6) var<storage, read> sub: array<vec2f>;
@group(0) @binding(7) var<storage, read_write> sums: array<f32>;
const R = ${NS + nb}u;
const NB = ${nb}u;
var<workgroup> A: array<vec2f, 256>;
var<workgroup> B: array<vec2f, 256>;
fn cmul(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
fn fft4(v: ptr<function, array<vec2f, 4>>) {
  let a = (*v)[0] + (*v)[2]; let b = (*v)[0] - (*v)[2];
  let c = (*v)[1] + (*v)[3]; let d = (*v)[1] - (*v)[3];
  let e = vec2f(d.y, -d.x);
  (*v)[0] = a + c; (*v)[1] = b + e; (*v)[2] = a - c; (*v)[3] = b - e;
}
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_id) l: vec3u, @builtin(workgroup_id) w: vec3u) {
  let j = l.x; let r = w.x; let ei = w.y;
  var t0: array<vec2f, 4>; var t1: array<vec2f, 4>; var t2: array<vec2f, 4>; var t3: array<vec2f, 4>;
  var bin: array<u32, 4>; var cj: array<f32, 4>;
  var mode: array<array<vec2f, ${Math.max(nb, 1)}>, 4>;
  for (var i = 0u; i < 4u; i++) {
    t0[i] = tw[((j + 64u * i) * r) & 65535u];
    t1[i] = tw[(i * (j % 4u) * 4096u) & 65535u];
    t2[i] = tw[(i * (j % 16u) * 1024u) & 65535u];
    t3[i] = tw[(i * j * 256u) & 65535u];
    let k = 256u * (j + 64u * i) + r;
    bin[i] = select(k, 65536u - k, k > 32768u);
    cj[i] = select(1.0, -1.0, k > 32768u);
    for (var b = 0u; b < NB; b++) { mode[i][b] = modes[b * ${H}u + bin[i]] * vec2f(1.0, cj[i]); }
  }
  let o1 = (j / 4u) * 16u + j % 4u;
  let o2 = (j / 16u) * 64u + j % 16u;
  var acc: array<f32, 4>;
  var rm: array<array<vec2f, 4>, 2>;
  var cur = 0xffffffffu;
  let hasBase = u.hasRoom + u.hasSub > 0u;
  for (var az = 0u; az < ${NAZ}u; az++) {
    if (hasBase && group[az] != cur) {
      cur = group[az];
      for (var e = 0u; e < 2u; e++) {
        for (var i = 0u; i < 4u; i++) {
          var b = vec2f(0.0);
          if (u.hasRoom == 1u) { b = room[(cur * 2u + e) * ${H}u + bin[i]] * u.roomGain; }
          if (u.hasSub == 1u) { b += sub[e * ${H}u + bin[i]]; }
          rm[e][i] = b * vec2f(1.0, cj[i]);
        }
      }
    }
    for (var e = 0u; e < 2u; e++) {
      let base = ((ei * ${NAZ}u + az) * 2u + e) * R;
      var v: array<vec2f, 4>;
      for (var i = 0u; i < 4u; i++) { v[i] = t0[i] * y[base + j + 64u * i]; }
      fft4(&v);
      for (var i = 0u; i < 4u; i++) { A[j * 4u + i] = v[i]; }
      workgroupBarrier();
      for (var i = 0u; i < 4u; i++) { v[i] = cmul(A[j + 64u * i], t1[i]); }
      fft4(&v);
      for (var i = 0u; i < 4u; i++) { B[o1 + 4u * i] = v[i]; }
      workgroupBarrier();
      for (var i = 0u; i < 4u; i++) { v[i] = cmul(B[j + 64u * i], t2[i]); }
      fft4(&v);
      for (var i = 0u; i < 4u; i++) { A[o2 + 16u * i] = v[i]; }
      workgroupBarrier();
      for (var i = 0u; i < 4u; i++) { v[i] = cmul(A[j + 64u * i], t3[i]); }
      workgroupBarrier();
      fft4(&v);
      for (var i = 0u; i < 4u; i++) {
        var s = v[i];
        for (var b = 0u; b < NB; b++) { s += y[base + 256u + b] * mode[i][b]; }
        s *= u.cellGain;
        if (hasBase) { s += rm[e][i]; }
        acc[i] += 3.010299956639812 * log2(max(dot(s, s), 1e-24));
      }
    }
  }
  for (var i = 0u; i < 4u; i++) {
    if (cj[i] > 0.0 || (r != 0u && r != 128u)) { sums[ei * ${H}u + bin[i]] = acc[i]; }
  }
}`;

  const averageWgsl = `
struct U { roomGain: f32, elevs: u32, hasRoom: u32, hasSub: u32 };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> sums: array<f32>;
@group(0) @binding(2) var<storage, read_write> avg: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${H}u) { return; }
  var s = 0.0;
  for (var e = 0u; e < u.elevs; e++) { s += sums[e * ${H}u + id.x] / 144.0; }
  avg[id.x] = s / f32(u.elevs);
}`;

  function upload(data, usage = GPUBufferUsage.STORAGE) {
    const b = gpu.device.createBuffer({ size: Math.max(16, data.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
    gpu.device.queue.writeBuffer(b, 0, data);
    return b;
  }

  function pipelines(nb) {
    if (!gpu.pipelines.has(nb)) {
      const make = (code) => gpu.device.createComputePipelineAsync({
        layout: "auto", compute: { module: gpu.device.createShaderModule({ code }), entryPoint: "main" }
      });
      const p = Promise.all([spectrumWgsl(nb), averageWgsl].map(make));
      p.catch(() => gpu && gpu.pipelines.delete(nb));
      gpu.pipelines.set(nb, p);
    }
    return gpu.pipelines.get(nb);
  }

  function start() {
    if (gpu || starting || typeof navigator === "undefined" || !navigator.gpu || typeof GPUBufferUsage === "undefined") return starting;
    starting = (async () => {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter || adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter) return;
      const device = await adapter.requestDevice();
      const tw = new Float32Array(2 * N);
      for (let k = 0; k < N; k++) {
        const a = (-2 * Math.PI * k) / N;
        tw[2 * k] = Math.cos(a);
        tw[2 * k + 1] = Math.sin(a);
      }
      gpu = { device, pipelines: new Map(), staging: null, cells: null, modes: null, room: null, sub: null, ok: false };
      device.lost.then(() => { if (gpu && gpu.device === device) gpu = null; });
      gpu.twiddles = upload(tw);
      // The full grid with 4 modes and a 7-sector room.
      createStaging(25 * NAZ * 2 * (NS + 4) * 4 + 7 * 16 * H);
      // 4 modes = default zero-phase crossover, 0 = no LF extension.
      await Promise.all([pipelines(4), pipelines(0)]);
      if (gpu) gpu.ok = true;
    })().catch((err) => {
      console.warn("WebGPU unavailable, ASH synthesis uses WASM:", err);
      gpu = null;
    });
    return starting;
  }

  // Buffer kept in gpu[slot] for as long as `key` stays the same.
  function cached(slot, key, make) {
    if (!gpu[slot] || gpu[slot].key !== key) {
      drop(slot);
      const made = make();
      gpu[slot] = { key, buffer: ArrayBuffer.isView(made) ? upload(made) : made };
    }
    return gpu[slot].buffer;
  }
  function drop(slot) {
    if (gpu && gpu[slot]) gpu[slot].buffer.destroy();
    if (gpu) gpu[slot] = null;
  }

  // Upload memory for the cells and room spectra. It stays mapped between
  // generations; queue.writeBuffer takes about twice as long at this size.
  function createStaging(size) {
    const buffer = gpu.device.createBuffer({ size, usage: GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC, mappedAtCreation: true });
    gpu.staging = { buffer, size, mapped: Promise.resolve(), range: buffer.getMappedRange(), used: 0, copies: [] };
    return gpu.staging;
  }
  async function staging(size) {
    const s = gpu.staging;
    if (!s || s.size < size) {
      drop("staging");
      return createStaging(size);
    }
    await s.mapped;
    if (!s.range) s.range = s.buffer.getMappedRange();
    s.used = 0;
    s.copies = [];
    return s;
  }
  // Queue `bytes` (a Uint8Array) for `target` at `offset`.
  function stagePut(s, target, offset, bytes) {
    new Uint8Array(s.range, s.used, bytes.length).set(bytes);
    s.copies.push([s.used, target, offset, bytes.length]);
    s.used += bytes.length;
  }
  function stageCopies(s, encoder) {
    if (!s.copies.length) return;
    s.buffer.unmap();
    s.range = null;
    for (const [from, target, offset, size] of s.copies) encoder.copyBufferToBuffer(s.buffer, from, target, offset, size);
  }
  // Only valid once the copies are submitted.
  function stageRemap(s) {
    if (s.range) return;
    s.mapped = s.buffer.mapAsync(GPUMapMode.WRITE);
    s.mapped.catch(() => {});
  }

  function encode(encoder, pipeline, buffers, x, y = 1) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, gpu.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } }))
    }));
    pass.dispatchWorkgroups(x, y);
    pass.end();
  }

  // Submit `record(encoder)` and read `size` bytes of the buffer it returns.
  async function submit(size, record) {
    const { device } = gpu;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(record(encoder), 0, read, 0, size);
    device.queue.submit([encoder.finish()]);
    const errors = Promise.all([device.popErrorScope(), device.popErrorScope()]);
    try {
      await read.mapAsync(GPUMapMode.READ);
      const error = (await errors).find(Boolean);
      if (error) throw new Error(error.message);
      return new Float32Array(read.getMappedRange().slice(0));
    } finally {
      read.destroy();
    }
  }

  return {
    start,
    ready: () => Boolean(gpu && gpu.ok),

    // DF average (dB per bin) over the engine's cells at elevation indices
    // `eis`. `room`: see stageAshRoom.
    async calibrate({ eis, hp, cellsKey, room, hasSub, roomGain, nFft }) {
      const { device } = gpu;
      const ex = ashMainCoreState.ex;
      const nb = ex.engine_modes(0);
      const [spectrum, average] = await pipelines(nb);
      const perElev = NAZ * 2 * (NS + nb) * 4;
      const scratch = (size, usage = 0) => device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | usage });
      const uniform = new ArrayBuffer(32);
      new Float32Array(uniform)[0] = roomGain;
      new Uint32Array(uniform).set([eis.length, room.groups ? 1 : 0, hasSub ? 1 : 0], 1);
      new Float32Array(uniform)[4] = ex.engine_scale();
      const own = [];
      const temp = (b) => { own.push(b); return b; };
      try {
        const up = await staging(eis.length * perElev + room.groups * 16 * H);
        const bU = temp(upload(uniform, GPUBufferUsage.UNIFORM)), bGroup = temp(upload(Uint32Array.from(room.groupOfAz)));
        const bY = cached("cells", cellsKey, () => {
          const b = scratch(eis.length * perElev, GPUBufferUsage.COPY_DST);
          eis.forEach((ei, k) => stagePut(up, b, k * perElev, new Uint8Array(ex.memory.buffer, ex.engine_ptr(0) + ei * perElev, perElev)));
          return b;
        });
        const bModes = cached("modes", JSON.stringify(hp), () => (nb ? withAshMainHeap((_, heap) => {
          const ptr = heap.out(Float32Array, nb * 2 * H);
          ex.engine_modes(ptr);
          return heap.read(Float32Array, ptr, nb * 2 * H);
        }) : new Float32Array(4)));
        const bRoom = cached("room", room, () => {
          if (!room.groups) return new Float32Array(4);
          const b = scratch(room.groups * 16 * H, GPUBufferUsage.COPY_DST);
          room.spectra.forEach((x, g) => stagePut(up, b, g * 16 * H, new Uint8Array(x.buffer, x.byteOffset, x.byteLength)));
          return b;
        });
        const bSub = cached("sub", hasSub ? ex.engine_sub_revision() : "none", () => (hasSub ? withAshMainHeap((_, heap) => {
          const ptr = heap.out(Float32Array, 4 * H);
          ex.room_filter(ex.engine_ptr(2), nFft, 0, 0, 0, ptr);
          return heap.read(Float32Array, ptr, 4 * H);
        }) : new Float32Array(4)));
        const bSums = temp(scratch(eis.length * H * 4)), bAvg = temp(scratch(H * 4));
        const result = submit(H * 4, (enc) => {
          stageCopies(up, enc);
          encode(enc, spectrum, [bU, bY, gpu.twiddles, bModes, bRoom, bGroup, bSub, bSums], 129, eis.length);
          encode(enc, average, [bU, bSums, bAvg], Math.ceil(H / 64));
          return bAvg;
        });
        stageRemap(up);
        const avg = await result;
        if (!avg.every(Number.isFinite)) throw new Error("non-finite calibration result");
        return Float64Array.from(avg);
      } catch (err) {
        ["staging", "cells", "modes", "room", "sub"].forEach(drop);
        throw err;
      } finally {
        for (const b of own) b.destroy();
      }
    }
  };
})();
// Device setup and shader compilation take ~0.5 s.
if (typeof requestIdleCallback === "function") requestIdleCallback(() => ashWebGpu.start(), { timeout: 4000 });
else setTimeout(() => ashWebGpu.start(), 1500);
