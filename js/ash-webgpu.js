/**
 * WebGPU path for the two diffuse-field averages: the integrated calibration
 * of js/ash-synthesis.js and the grid EQ of raw SOFA listeners
 * (js/ash-worker-pool.js). Optional accelerator: any missing feature,
 * validation error or device loss leaves the ash-core WASM workers in charge.
 *
 * Calibration: each of the main-thread engine's cells (native/ash-core/src/engine.rs) is 256
 * samples plus the amplitudes of a few fixed decaying modes. Pass 1 does the
 * zero-pruned 65536-point real FFT (k = 256 q + r: one 256-point FFT per r),
 * adds the modes' spectra and the base (room and sub), and sums dB per
 * elevation; pass 2 averages. The grid average is the same without modes and
 * base. A workgroup needs the bins of one r, so spectra are kept in rows of
 * equal k mod 256 on the GPU: bin k is at (k mod 256) * 129 + floor(k / 256).
 */
const ashWebGpu = (() => {
  const N = 65536, H = 32769, NAZ = 72, NS = 256;
  const ROWS = 256 * 129; // length of a spectrum in rows
  let gpu = null; // { device, twiddles, pipelines, staging, cells, modes, room, sub }
  let starting = null;

  const uniformWgsl = `
struct U { roomGain: f32, elevs: u32, hasRoom: u32, hasSub: u32, cellGain: f32 };
@group(0) @binding(0) var<uniform> u: U;`;
  // `many`: for MANY direct gains at once. Cell, room and sub are only mixed
  // differently, so they share the transforms; `base` then holds the room's
  // rows without the sub's, which follow at `subAt`.
  const MANY = 8;
  const manyWgsl = `
struct U { elevs: u32, hasRoom: u32, hasSub: u32, subAt: u32, mix: array<vec4f, ${MANY}> };
@group(0) @binding(0) var<uniform> u: U;`;
  const each = (f) => Array.from({ length: MANY }, (_, g) => f(g)).join(" ");
  const spectrumWgsl = (nb, many) => `
${many ? manyWgsl : uniformWgsl}
@group(0) @binding(1) var<storage, read> y: array<f32>;
@group(0) @binding(2) var<storage, read> tw: array<vec2f>;
@group(0) @binding(3) var<storage, read> modes: array<vec2f>;
@group(0) @binding(4) var<storage, read> base: array<vec2f>;
@group(0) @binding(5) var<storage, read> group: array<u32>;
@group(0) @binding(6) var<storage, read_write> sums: array<f32>;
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
    let n = select(k, 65536u - k, k > 32768u);
    bin[i] = (n % 256u) * 129u + n / 256u;
    cj[i] = select(1.0, -1.0, k > 32768u);
    for (var b = 0u; b < NB; b++) { mode[i][b] = modes[b * ${ROWS}u + bin[i]] * vec2f(1.0, cj[i]); }
  }
  let o1 = (j / 4u) * 16u + j % 4u;
  let o2 = (j / 16u) * 64u + j % 16u;
  ${many ? each((g) => `var acc${g}: array<f32, 4>;`) : "var acc: array<f32, 4>;"}
  var rm: array<array<vec2f, 4>, 2>;
  ${many ? `var sb: array<array<vec2f, 4>, 2>;
  if (u.hasSub == 1u) { for (var e = 0u; e < 2u; e++) { for (var i = 0u; i < 4u; i++) { sb[e][i] = base[u.subAt + e * ${ROWS}u + bin[i]] * vec2f(1.0, cj[i]); } } }` : ""}
  var cur = 0xffffffffu;
  let hasBase = ${many ? "u.hasRoom > 0u" : "u.hasRoom + u.hasSub > 0u"};
  for (var az = 0u; az < ${NAZ}u; az++) {
    if (hasBase && group[az] != cur) {
      cur = group[az];
      for (var e = 0u; e < 2u; e++) {
        for (var i = 0u; i < 4u; i++) {
          rm[e][i] = base[(cur * 2u + e) * ${ROWS}u + bin[i]] * vec2f(1.0, cj[i]);
        }
      }
    }
    // Alternate scratch arrays between ears. The next FFT writes to the
    // other array, so its first barrier also protects the final read here.
    ${[0, 1].map((ear) => {
      const [first, second] = ear ? ["B", "A"] : ["A", "B"];
      return `    {
      let e = ${ear}u;
      let at = ((ei * ${NAZ}u + az) * 2u + e) * R;
      var v: array<vec2f, 4>;
      for (var i = 0u; i < 4u; i++) { v[i] = t0[i] * y[at + j + 64u * i]; }
      fft4(&v);
      for (var i = 0u; i < 4u; i++) { ${first}[j * 4u + i] = v[i]; }
      workgroupBarrier();
      for (var i = 0u; i < 4u; i++) { v[i] = cmul(${first}[j + 64u * i], t1[i]); }
      fft4(&v);
      for (var i = 0u; i < 4u; i++) { ${second}[o1 + 4u * i] = v[i]; }
      workgroupBarrier();
      for (var i = 0u; i < 4u; i++) { v[i] = cmul(${second}[j + 64u * i], t2[i]); }
      fft4(&v);
      for (var i = 0u; i < 4u; i++) { ${first}[o2 + 16u * i] = v[i]; }
      workgroupBarrier();
      for (var i = 0u; i < 4u; i++) { v[i] = cmul(${first}[j + 64u * i], t3[i]); }
      fft4(&v);
      var tail: array<f32, ${Math.max(nb, 1)}>;
      for (var b = 0u; b < NB; b++) { tail[b] = y[at + 256u + b]; }
      for (var i = 0u; i < 4u; i++) {
        var s = v[i];
        for (var b = 0u; b < NB; b++) { s += tail[b] * mode[i][b]; }
        ${many ? each((g) => `{ let q = s * u.mix[${g}].x + rm[e][i] * u.mix[${g}].y + sb[e][i]; acc${g}[i] += 3.010299956639812 * log2(max(dot(q, q), 1e-24)); }`) : `s *= u.cellGain;
        if (hasBase) { s += rm[e][i]; }
        acc[i] += 3.010299956639812 * log2(max(dot(s, s), 1e-24));`}
      }
    }`;
    }).join("\n")}
  }
  for (var i = 0u; i < 4u; i++) {
    if (cj[i] > 0.0 || (r != 0u && r != 128u)) { ${many ? each((g) => `sums[(${g}u * u.elevs + ei) * ${ROWS}u + bin[i]] = acc${g}[i];`) : `sums[ei * ${ROWS}u + bin[i]] = acc[i];`} }
  }
}`;

  // ---- Calibration filter from the average, in the same submission: smoothing,
  // cepstral fold and FIR of native/ash-core/src/chain.rs and minphase.rs.
  // A length 65536 transform is two passes of 256 independent 256-point ones:
  // n = 256 a + b, k = c + 256 d (tests/ash-warm.lean).
  const designWgsl = `
struct P { low: u32, high: u32, r1: u32, r2: u32, firLen: u32, m: u32, factor: f32, hasAdj: u32 };
struct S { lo: f32, width: f32, rank: u32, median: f32, hist: array<atomic<u32>, 256> };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> avg: array<f32>;
@group(0) @binding(2) var<storage, read> tw: array<vec2f>;
@group(0) @binding(3) var<storage, read> tab: array<f32>;
@group(0) @binding(4) var<storage, read_write> state: S;
@group(0) @binding(5) var<storage, read_write> log1: array<f32>;
@group(0) @binding(6) var<storage, read_write> T: array<vec2f>;
@group(0) @binding(7) var<storage, read_write> outp: array<f32>;
const HB = ${H}u; const NN = ${N}u;
// tab: forward map [bin, fraction], inverse map, Gaussians, window, CTF adjustment
const FWD = 0u; const INV = ${2 * H}u; const K1 = ${4 * H}u; const K2 = ${4 * H + 2048}u; const WIN = ${4 * H + 4096}u; const ADJ = ${4 * H + 4096 + 8192}u;

@compute @workgroup_size(256) fn hist(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= HB) { return; }
  let b = floor((avg[id.x] - state.lo) / state.width * 256.0);
  if (b >= 0.0 && b < 256.0) { atomicAdd(&state.hist[u32(b)], 1u); }
}
@compute @workgroup_size(1) fn scan() {
  var rank = state.rank; var bin = 255u; var found = false;
  for (var b = 0u; b < 256u; b++) {
    let n = atomicExchange(&state.hist[b], 0u);
    if (!found) { if (rank < n) { bin = b; found = true; } else { rank -= n; } }
  }
  state.rank = rank;
  state.width /= 256.0;
  state.lo += f32(bin) * state.width;
  state.median = state.lo + 0.5 * state.width;
  outp[${H}u] = state.median;
}

// The clamped average with its ends levelled, and the once smoothed curve.
fn curve0(k: u32) -> f32 {
  var at = k;
  if (k < p.low) { at = p.low; }
  if (k >= p.high) { at = p.high - 1u; }
  return clamp(avg[at], state.median - 20.0, state.median + 40.0);
}
fn unlog(first: u32, k: u32) -> f32 {
  if (k == 0u) { return curve0(0u); }
  let j = u32(tab[INV + 2u * k]);
  return mix(log1[first + j], log1[first + j + 1u], tab[INV + 2u * k + 1u]);
}
fn reflected(i: i32) -> u32 {
  if (i < 0) { return u32(-1 - i); }
  if (i >= ${H}) { return u32(${2 * H - 1} - i); }
  return u32(i);
}
var<workgroup> X: array<f32, 4096>;
fn smoothing(l: u32, g: u32, radius: u32, kernel: u32, second: bool) {
  for (var i = l; i < 256u + 2u * radius; i += 256u) {
    let x = reflected(i32(g * 256u + i) - i32(radius));
    if (x >= HB) { continue; }
    let j = u32(tab[FWD + 2u * x]); let t = tab[FWD + 2u * x + 1u];
    if (second) { X[i] = mix(unlog(0u, j), unlog(0u, j + 1u), t); } else { X[i] = mix(curve0(j), curve0(j + 1u), t); }
  }
  workgroupBarrier();
  let c = l + radius;
  var s = X[c] * tab[kernel];
  for (var d = 1u; d <= radius; d++) { s += tab[kernel + d] * (X[c - d] + X[c + d]); }
  let at = g * 256u + l;
  if (at < HB) { log1[select(0u, HB, second) + at] = s; }
}
@compute @workgroup_size(256) fn smooth1(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) g: vec3u) { smoothing(l, g.x, p.r1, K1, false); }
@compute @workgroup_size(256) fn smooth2(@builtin(local_invocation_index) l: u32, @builtin(workgroup_id) g: vec3u) { smoothing(l, g.x, p.r2, K2, true); }

fn cmul(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
fn fft4(v: ptr<function, array<vec2f, 4>>) {
  let a = (*v)[0] + (*v)[2]; let b = (*v)[0] - (*v)[2];
  let c = (*v)[1] + (*v)[3]; let d = (*v)[1] - (*v)[3];
  let e = vec2f(d.y, -d.x);
  (*v)[0] = a + c; (*v)[1] = b + e; (*v)[2] = a - c; (*v)[3] = b - e;
}
var<workgroup> A: array<vec2f, 256>;
var<workgroup> B: array<vec2f, 256>;
// 256 points; output i of invocation j is j + 64 i.
fn fft256(j: u32, v: ptr<function, array<vec2f, 4>>) {
  fft4(v);
  for (var i = 0u; i < 4u; i++) { A[j * 4u + i] = (*v)[i]; }
  workgroupBarrier();
  for (var i = 0u; i < 4u; i++) { (*v)[i] = cmul(A[j + 64u * i], tw[i * (j % 4u) * 4096u]); }
  fft4(v);
  for (var i = 0u; i < 4u; i++) { B[(j / 4u) * 16u + j % 4u + 4u * i] = (*v)[i]; }
  workgroupBarrier();
  for (var i = 0u; i < 4u; i++) { (*v)[i] = cmul(B[j + 64u * i], tw[i * (j % 16u) * 1024u]); }
  fft4(v);
  for (var i = 0u; i < 4u; i++) { A[(j / 16u) * 64u + j % 16u + 16u * i] = (*v)[i]; }
  workgroupBarrier();
  for (var i = 0u; i < 4u; i++) { (*v)[i] = cmul(A[j + 64u * i], tw[i * j * 256u]); }
  fft4(v);
}
fn target_ln(k: u32) -> f32 {
  var db = unlog(HB, k);
  if (p.hasAdj == 1u) { db += 0.8 * tab[ADJ + k]; }
  return db * ${-Math.LN10 / 20};
}
fn folded(k: u32) -> vec2f {
  let step = NN / p.m; let r = k % step;
  if (r <= step / 2u) { let at = ${H + 1}u + 2u * (r * p.m + k / step); return vec2f(outp[at], outp[at + 1u]); }
  let c = NN - k; let at = ${H + 1}u + 2u * ((c % step) * p.m + c / step);
  return vec2f(outp[at], -outp[at + 1u]);
}
${["0", "1", "2"].map((s, i) => `
@compute @workgroup_size(64) fn columns${s}(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  var v: array<vec2f, 4>;
  for (var i = 0u; i < 4u; i++) {
    let n = 256u * (j + 64u * i) + g.x;
    ${["v[i] = vec2f(target_ln(min(n, NN - n)), 0.0);",
       "v[i] = vec2f(0.0); if (n <= NN / 2u) { v[i].x = log1[2u * HB + n]; }",
       "let z = folded(n) * p.factor; v[i] = exp(clamp(z.x, -30.0, 30.0)) * vec2f(cos(z.y), -sin(z.y));"][i]}
  }
  fft256(j, &v);
  for (var i = 0u; i < 4u; i++) { let c = j + 64u * i; T[c * 256u + g.x] = cmul(v[i], tw[g.x * c]); }
}
@compute @workgroup_size(64) fn rows${s}(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) g: vec3u) {
  var v: array<vec2f, 4>;
  for (var i = 0u; i < 4u; i++) { v[i] = T[g.x * 256u + j + 64u * i]; }
  fft256(j, &v);
  for (var i = 0u; i < 4u; i++) {
    let k = g.x + 256u * (j + 64u * i);
    ${["if (k <= NN / 2u) { log1[2u * HB + k] = v[i].x * select(2.0, 1.0, k == 0u || k == NN / 2u) / f32(NN); }",
       // The real part of the fold is its input.
       "let step = NN / p.m; let r = k % step; if (r <= step / 2u) { let at = " + (H + 1) + "u + 2u * (r * p.m + k / step); outp[at] = target_ln(min(k, NN - k)); outp[at + 1u] = v[i].y; }",
       "if (k < p.firLen) { outp[" + (H + 1) + "u + 2u * (NN / p.m / 2u + 1u) * p.m + k] = v[i].x * tab[WIN + k]; }"][i]}
  }
}`).join("\n")}`;
  const DESIGN = ["hist", "scan", "smooth1", "smooth2", "columns0", "rows0", "columns1", "rows1", "columns2", "rows2"];
  const DESIGN_RUN = [["hist", 129], ["scan", 1], ["hist", 129], ["scan", 1], ["hist", 129], ["scan", 1], ["smooth1", 129], ["smooth2", 129],
    ...[0, 1, 2].flatMap((i) => [["columns" + i, 256], ["rows" + i, 256]])];

  // `tab` of the shader for { lowHz, highHz, fs, smoothN, firLen, simple, adjDb }.
  function designTables(d) {
    const tab = new Float32Array(5 * H + 4096 + 8192), last = H - 1;
    const xs = Float64Array.from({ length: H }, (_, j) => Math.exp((Math.log(last) / last) * j));
    for (let i = 0, j = 0; i < H; i++) {
      const b = Math.min(Math.trunc(xs[i]), H - 2);
      tab[2 * i] = b;
      tab[2 * i + 1] = xs[i] - b;
      while (j < H - 2 && xs[j + 1] < i) j++;
      tab[2 * H + 2 * i] = j;
      tab[2 * H + 2 * i + 1] = (i - xs[j]) / (xs[j + 1] - xs[j]);
    }
    const radii = [12, d.smoothN].map((fraction, i) => {
      const sigma = H / Math.log2(last) / fraction / 2.5, radius = Math.max(1, Math.floor(4 * sigma + 0.5));
      if (radius > 1920) return radius;
      const k = Array.from({ length: radius + 1 }, (_, x) => Math.exp(-0.5 * (x / sigma) ** 2));
      const sum = 2 * k.reduce((a, b) => a + b, 0) - 1;
      k.forEach((v, x) => { tab[4 * H + 2048 * i + x] = v / sum; });
      return radius;
    });
    const fade = d.simple ? 0 : Math.trunc(d.firLen / 4), len = d.firLen - fade;
    for (let n = 0; n < d.firLen; n++) {
      tab[4 * H + 4096 + n] = (n < fade ? 1 : 0.5 - 0.5 * Math.cos((2 * Math.PI * (len + n - fade)) / (2 * len - 1))) / N;
    }
    if (d.adjDb) tab.set(d.adjDb, 4 * H + 4096 + 8192);
    return { tab, radii, maxAdj: d.adjDb ? d.adjDb.reduce((a, b) => Math.max(a, b), 0) : 0 };
  }

  const averageWgsl = `${uniformWgsl}
@group(0) @binding(1) var<storage, read> sums: array<f32>;
@group(0) @binding(2) var<storage, read_write> avg: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let k = (id.x % 129u) * 256u + id.x / 129u;
  if (id.x >= ${ROWS}u || k >= ${H}u) { return; }
  var s = 0.0;
  for (var e = 0u; e < u.elevs; e++) { s += sums[e * ${ROWS}u + id.x] / 144.0; }
  avg[k] = s / f32(u.elevs);
}`;

  // Room (x: bin, y: group * 2 + ear) times its gain plus the sub, in rows.
  const baseWgsl = `${uniformWgsl}
@group(0) @binding(1) var<storage, read> room: array<vec2f>;
@group(0) @binding(2) var<storage, read> sub: array<vec2f>;
@group(0) @binding(3) var<storage, read_write> base: array<vec2f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let k = (id.x % 129u) * 256u + id.x / 129u;
  if (id.x >= ${ROWS}u || k >= ${H}u) { return; }
  var b = vec2f(0.0);
  if (u.hasRoom == 1u) { b = room[id.y * ${H}u + k] * u.roomGain; }
  if (u.hasSub == 1u) { b += sub[(id.y % 2u) * ${H}u + k]; }
  base[id.y * ${ROWS}u + id.x] = b;
}`;

  // Four HRIRs per invocation. Each column holds four filtered samples
  // (the last column holds the four tail coefficients).
  const filterWgsl = `
@group(0) @binding(0) var<storage, read> grid: array<f32>;
@group(0) @binding(1) var<storage, read> matrix: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> cells: array<vec4f>;
@compute @workgroup_size(65)
fn main(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) w: vec3u) {
  let row = 4u * w.x;
  var a = vec4f(0.0); var b = vec4f(0.0); var c = vec4f(0.0); var d = vec4f(0.0);
  for (var k = 0u; k < 256u; k++) {
    let v = matrix[k * 65u + j];
    let x = row * 256u + k;
    a += grid[x] * v;
    b += grid[x + 256u] * v;
    c += grid[x + 512u] * v;
    d += grid[x + 768u] * v;
  }
  cells[row * 65u + j] = a;
  cells[(row + 1u) * 65u + j] = b;
  cells[(row + 2u) * 65u + j] = c;
  cells[(row + 3u) * 65u + j] = d;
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
      const p = Promise.all([spectrumWgsl(nb), averageWgsl, baseWgsl].map(make));
      p.catch(() => gpu && gpu.pipelines.delete(nb));
      gpu.pipelines.set(nb, p);
    }
    return gpu.pipelines.get(nb);
  }

  // Record the design for the average at `at` in `avg`. Returns the buffer to
  // read: average [H], median, folded log spectrum, FIR. `own`: prefix of the
  // buffers to use.
  function encodeDesign(enc, d, avg, temp, at = 0, own = "") {
    const { shader, pipes } = gpu.design, m = Math.max(4096, 2 ** Math.ceil(Math.log2(d.firLen)));
    const words = H + 1 + 2 * (N / m / 2 + 1) * m + d.firLen;
    const uniform = new ArrayBuffer(32), scaled = d.fs / N;
    const high = Math.min(Math.floor(d.highHz / scaled), H - 1), low = Math.min(Math.floor(d.lowHz / scaled), high);
    new Uint32Array(uniform).set([low, Math.max(high, 1), d.tables.radii[0], d.tables.radii[1], d.firLen, m, 0, d.adjDb ? 1 : 0]);
    new Float32Array(uniform)[6] = d.factor;
    const state = new Float32Array(4 + 256);
    state.set([-400, 1024]);
    new Uint32Array(state.buffer)[2] = H >> 1;
    const out = work(own + "design", 4 * words);
    const group = gpu.device.createBindGroup({
      layout: shader,
      entries: [temp(upload(uniform, GPUBufferUsage.UNIFORM)), { buffer: avg, offset: at, size: 4 * H }, gpu.twiddles, cached("tables", d.tables, () => d.tables.tab),
        temp(upload(state)), work(own + "curves", 12 * H), work(own + "transform", 8 * N), out]
        .map((b, binding) => ({ binding, resource: b.buffer ? b : { buffer: b } }))
    });
    enc.copyBufferToBuffer(avg, at, out, 0, 4 * H);
    const pass = enc.beginComputePass();
    pass.setBindGroup(0, group);
    for (const [name, count] of DESIGN_RUN) {
      pass.setPipeline(pipes[name]);
      pass.dispatchWorkgroups(count);
    }
    pass.end();
    return { out, size: 4 * words, spectrum: H + 1, fir: words - d.firLen, m };
  }
  let lastTables = null; // { key, adjDb, tables }
  // The settings with their tables, or null if the shader does not cover them.
  function designFor(d) {
    if (!d || !gpu.design || d.firLen > 8192) return null;
    const key = [d.smoothN, d.firLen, d.simple].join();
    if (!lastTables || lastTables.key !== key || lastTables.adjDb !== d.adjDb) lastTables = { key, adjDb: d.adjDb, tables: designTables(d) };
    return lastTables.tables.radii[1] <= 1920 ? { ...d, tables: lastTables.tables } : null;
  }

  const holdsScene = (s) => Boolean(gpu && s && ["cells", "modes", "room"].every((slot) => !s[slot] || gpu[slot] === s[slot]));

  // Record the averages of `scene` with the sub's spectra at `sub` (null = none)
  // for up to MANY gains, mix = [[cell, room]], to `offsets` in `store`.
  async function gainPipelines(nb) {
    if (!gpu.many.has(nb)) {
      gpu.many.set(nb, gpu.device.createComputePipelineAsync({
        layout: "auto", compute: { module: gpu.device.createShaderModule({ code: spectrumWgsl(nb, true) }), entryPoint: "main" }
      }));
    }
    const [, average, combine] = await pipelines(nb);
    return { spectrum: await gpu.many.get(nb), average, combine };
  }
  function encodeAverages(enc, pipes, scene, sub, mix, store, offsets, temp) {
    const { room, elevs, nb } = scene, channels = 2 * scene.groups, none = temp(upload(new Float32Array(4)));
    const rows = work("ahead-rows", (channels + 2) * ROWS * 8), sums = work("ahead-sums", MANY * elevs * ROWS * 4);
    const plain = (hasRoom, hasSub) => {
      const u = new ArrayBuffer(32);
      new Float32Array(u)[0] = 1;
      new Uint32Array(u).set([elevs, hasRoom, hasSub], 1);
      return temp(upload(u, GPUBufferUsage.UNIFORM));
    };
    const slice = (buffer, offset, size) => ({ buffer, offset, size });
    if (room) encode(enc, pipes.combine, [plain(1, 0), room.buffer, none, slice(rows, 0, channels * ROWS * 8)], ROWS / 64, channels);
    if (sub) encode(enc, pipes.combine, [plain(0, 1), none, slice(sub.buffer, sub.at, 16 * H), slice(rows, channels * ROWS * 8, 2 * ROWS * 8)], ROWS / 64, 2);
    const u = new ArrayBuffer(16 + 16 * MANY);
    new Uint32Array(u).set([elevs, room ? 1 : 0, sub ? 1 : 0, channels * ROWS]);
    mix.forEach((m, g) => new Float32Array(u).set(m, 4 + 4 * g));
    encode(enc, pipes.spectrum, [temp(upload(u, GPUBufferUsage.UNIFORM)), scene.cells.buffer, gpu.twiddles, nb ? scene.modes.buffer : none,
      rows, temp(upload(scene.groupOfAz)), sums], 129, elevs);
    const count = plain(0, 0);
    mix.forEach((_, g) => encode(enc, pipes.average, [count, slice(sums, g * elevs * ROWS * 4, elevs * ROWS * 4), slice(store, offsets[g], 4 * H)], ROWS / 64));
  }

  function start() {
    if (gpu || starting || typeof navigator === "undefined" || !navigator.gpu || typeof GPUBufferUsage === "undefined") return starting;
    starting = (async () => {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter || adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter) return;
      // Batches rendered ahead can exceed the default binding size.
      const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits, most = 2 ** 30;
      const device = await adapter.requestDevice({ requiredLimits: {
        maxStorageBufferBindingSize: Math.min(most, maxStorageBufferBindingSize), maxBufferSize: Math.min(most, maxBufferSize)
      } });
      const tw = new Float32Array(2 * N);
      for (let k = 0; k < N; k++) {
        const a = (-2 * Math.PI * k) / N;
        tw[2 * k] = Math.cos(a);
        tw[2 * k + 1] = Math.sin(a);
      }
      gpu = { device, pipelines: new Map(), staging: null, cells: null, modes: null, room: null, sub: null, pool: new Map(), ahead: null, many: new Map(), ok: false };
      device.lost.then(() => { if (gpu && gpu.device === device) gpu = null; });
      gpu.twiddles = upload(tw);
      if (typeof createAshAhead === "function") gpu.ahead = createAshAhead(device, gpu.twiddles, { gainPipelines, encodeAverages, encodeDesign, upload, tables: () => gpu.tables.buffer, holds: holdsScene });
      gpu.filter = device.createComputePipelineAsync({
        layout: "auto", compute: { module: device.createShaderModule({ code: filterWgsl }), entryPoint: "main" }
      }).catch(() => null);
      gpu.design = null;
      const designModule = device.createShaderModule({ code: designWgsl });
      const shader = device.createBindGroupLayout({
        entries: ["uniform", "read-only-storage", "read-only-storage", "read-only-storage", "storage", "storage", "storage", "storage"]
          .map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } }))
      });
      const layout = device.createPipelineLayout({ bindGroupLayouts: [shader] });
      const design = Promise.all(DESIGN.map((entryPoint) => device.createComputePipelineAsync({ layout, compute: { module: designModule, entryPoint } })))
        .then((all) => { if (gpu) gpu.design = { shader, pipes: Object.fromEntries(DESIGN.map((name, i) => [name, all[i]])) }; })
        .catch((err) => console.warn("WebGPU filter design unavailable, using WASM:", err));
      // The full grid with 4 modes and a 7-sector room.
      createStaging(25 * NAZ * 2 * (NS + 4) * 4 + 7 * 16 * H);
      // 4 modes = default zero-phase crossover, 0 = no LF extension.
      await Promise.all([pipelines(4), pipelines(0), design]);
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
    gpu.staging = { buffer, size, mapped: Promise.resolve(), ready: true, range: buffer.getMappedRange(), used: 0, copies: [] };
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
  // Upload memory for `size` bytes of `target` at `offset`, to be filled now.
  function stageRange(s, target, offset, size) {
    const at = s.used;
    s.copies.push([at, target, offset, size]);
    s.used += size;
    return new Uint8Array(s.range, at, size);
  }
  // The exclusive queue serializes readback and the next upload. A new
  // listener or room can overwrite the entire previous allocation.
  function stagedBuffer(slot, key, size, fill) {
    const prev = gpu[slot];
    if (prev && prev.key === key) return prev.buffer;
    if (prev && prev.buffer.size !== size) drop(slot);
    const buffer = gpu[slot]?.buffer || scratch(size, GPUBufferUsage.COPY_DST);
    gpu[slot] = { key, buffer };
    fill(buffer);
    return buffer;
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
    s.ready = false;
    s.mapped = s.buffer.mapAsync(GPUMapMode.WRITE);
    s.mapped.then(() => { s.ready = true; }, () => {});
  }

  function encode(encoder, pipeline, buffers, x, y = 1) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, gpu.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((b, binding) => ({ binding, resource: b.buffer ? b : { buffer: b } }))
    }));
    pass.dispatchWorkgroups(x, y);
    pass.end();
  }

  let port = null;
  const nextMessage = () => new Promise((r) => {
    if (!port) port = new MessageChannel();
    port.port1.onmessage = r;
    port.port2.postMessage(0);
  });

  // Chrome's GPU process only looks for finished work on a coarse timer or when
  // commands arrive, so send empty ones until `result` settles.
  async function hurry(result) {
    let waiting = true;
    const done = () => { waiting = false; };
    result.then(done, done);
    for (const limit = performance.now() + 50; waiting && gpu && performance.now() < limit;) {
      const next = performance.now() + 0.1;
      gpu.device.queue.submit([]);
      // Not scheduler.yield: it would run ahead of the reply.
      await nextMessage();
      while (performance.now() < next);
    }
  }

  // Submit `record(encoder)`, which returns [buffer, bytes], and pass that part
  // of the buffer to `read` while it is mapped.
  async function submit(record, read) {
    const { device } = gpu;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    const encoder = device.createCommandEncoder();
    const [from, size] = record(encoder);
    const result = pooled("read", size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    encoder.copyBufferToBuffer(from, 0, result, 0, size);
    device.queue.submit([encoder.finish()]);
    const errors = Promise.all([device.popErrorScope(), device.popErrorScope()]);
    try {
      await result.mapAsync(GPUMapMode.READ, 0, size);
      const error = (await errors).find(Boolean);
      if (error) throw new Error(error.message);
      return read(new Float32Array(result.getMappedRange(0, size)));
    } finally {
      result.unmap();
    }
  }

  // Buffers a job fills and leaves behind. New ones cost an allocation and a
  // clear before the first pass; the next job overwrites all it reads.
  function pooled(name, size, usage) {
    const held = gpu.pool.get(name);
    if (held && held.size >= size) return held;
    if (held) held.destroy();
    const buffer = gpu.device.createBuffer({ size, usage });
    gpu.pool.set(name, buffer);
    return buffer;
  }
  const work = (name, size) => pooled(name, size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  function dropPool() {
    if (!gpu) return;
    for (const b of gpu.pool.values()) b.destroy();
    gpu.pool.clear();
  }

  // Jobs share the staging buffer and caches, so they run one at a time.
  let last = Promise.resolve(), jobs = 0;
  function exclusive(job) {
    jobs++;
    const run = last.then(job);
    last = run.catch(() => {}).then(() => { jobs--; });
    return run;
  }

  const scratch = (size, usage = 0) =>
    gpu.device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | usage });

  // Mean dB spectrum of `elevs` x 72 x 2 cells with `nb` modes. `prepare(up,
  // temp)` fills `up`, `size` bytes of upload memory (0 = none), and returns the
  // shader inputs { y, cellGain, and optionally modes, room (of `groups`),
  // group, sub, roomGain }. `temp` marks a buffer for deletion afterwards.
  async function averageDb(elevs, nb, size, prepare, onSubmitted, wanted, onDesign) {
    const own = [];
    const temp = (b) => { own.push(b); return b; };
    try {
      const [spectrum, average, combine] = await pipelines(nb);
      const up = size ? await staging(size) : null;
      const { y, cellGain, modes, room, groups, group, sub, roomGain, filter } = prepare(up, temp);
      const uniform = new ArrayBuffer(32);
      new Float32Array(uniform)[0] = roomGain || 0;
      new Uint32Array(uniform).set([elevs, room ? 1 : 0, sub ? 1 : 0], 1);
      new Float32Array(uniform)[4] = cellGain;
      const bU = temp(upload(uniform, GPUBufferUsage.UNIFORM)), none = temp(upload(new Float32Array(4)));
      const bSums = work("sums", elevs * ROWS * 4), bAvg = work("average", H * 4);
      const channels = room || sub ? 2 * Math.max(1, groups) : 0;
      const bBase = channels ? work("base", channels * ROWS * 8) : none;
      const design = designFor(wanted);
      let made = null;
      const result = submit((enc) => {
        if (up) stageCopies(up, enc);
        if (filter) encode(enc, filter.pipeline, [filter.grid, filter.matrix, y], elevs * NAZ / 2);
        if (channels) encode(enc, combine, [bU, room || none, sub || none, bBase], ROWS / 64, channels);
        encode(enc, spectrum, [bU, y, gpu.twiddles, modes || none, bBase, group || none, bSums], 129, elevs);
        encode(enc, average, [bU, bSums, bAvg], ROWS / 64);
        if (design) made = encodeDesign(enc, design, bAvg, temp);
        return made ? [made.out, made.size] : [bAvg, H * 4];
      }, (all) => {
        const avg = all.slice(0, H);
        // Every tap depends on every bin, so one finite tap vouches for them.
        // The design has no level floor: 1e-8 must stay out of reach.
        if (made && Number.isFinite(all[made.fir]) && all[H] + 40 + 0.8 * design.tables.maxAdj < 155) {
          onDesign(all.subarray(made.spectrum, made.fir), all.subarray(made.fir));
        } else if (!Number.isFinite(avg.reduce((a, b) => a + b, 0))) throw new Error("non-finite average");
        return avg;
      });
      if (up) stageRemap(up);
      if (onSubmitted) {
        result.catch(() => {});
        try {
          // Chrome sends the commands once the page returns to the event loop
          // (scheduler.yield comes back too early).
          await nextMessage();
          onSubmitted();
        } catch (err) { await result.catch(() => {}); throw err; }
      }
      await hurry(result);
      return await result;
    } catch (err) {
      ["staging", "cells", "modes", "room", "sub", "matrix", "raw", "tables"].forEach(drop);
      dropPool();
      throw err;
    } finally {
      for (const b of own) b.destroy();
    }
  }

  const roomSize = (room) => room.groups * 16 * H;

  // Views of upload memory for the cells and room spectra that are still being
  // computed, or null if it is in use. Without returning to the event loop, fill
  // them and call `send` with the keys `calibrate` will use (null = not new).
  function openUpload(cellBytes, roomBytes) {
    const s = gpu && gpu.ok && !jobs ? gpu.staging : null;
    if (!s || !s.ready || s.size < cellBytes + roomBytes) return null;
    if (!s.range) s.range = s.buffer.getMappedRange();
    return {
      cells: new Uint8Array(s.range, 0, cellBytes),
      room: new Uint8Array(s.range, cellBytes, roomBytes),
      send({ cellsKey, room }) {
        s.copies = [];
        if (cellsKey) stagedBuffer("cells", cellsKey, cellBytes, (b) => s.copies.push([0, b, 0, cellBytes]));
        if (room) stagedBuffer("room", room, roomBytes, (b) => s.copies.push([cellBytes, b, 0, roomBytes]));
        const encoder = gpu.device.createCommandEncoder();
        stageCopies(s, encoder);
        gpu.device.queue.submit([encoder.finish()]);
        stageRemap(s);
      }
    };
  }

  return {
    start,
    openUpload,
    ready: () => Boolean(gpu && gpu.ok),
    // Rendering ahead (js/ash-webgpu-ahead.js), and whether a design is still held.
    ahead: () => (gpu && gpu.ok && gpu.ahead) || null,
    holdsScene,
    // What the last calibration read, for other gains of it.
    scene: ({ elevs, nb, room }) => ({
      cells: gpu.cells, modes: nb ? gpu.modes : null, room: room.groups ? gpu.room : null,
      elevs, nb, groups: room.groups, groupOfAz: Uint32Array.from(room.groupOfAz)
    }),
    // Settings of a calibration filter with their tables, null if not covered.
    designFor,

    // Mean dB spectrum of the HRIR grid `[25][72][2][256]`.
    averageGrid: (flat) => exclusive(async () => Float64Array.from(await averageDb(25, 0, 0, (_, temp) => ({ y: temp(upload(flat)), cellGain: 1 })))),

    // DF average (dB per bin) over the engine's cells at elevation indices
    // `eis`. `room`: see stageAshRoom. `design`: also design the calibration
    // filter for these settings and, where covered, pass views of its folded log
    // spectrum and FIR to `onDesign`.
    calibrate({ design, onDesign, onSubmitted, rawGrid, eis, hp, cellsKey, room, hasSub, roomGain, nFft }) {
      const ex = ashMainCoreState.ex;
      const nb = ex.engine_modes(0);
      const perElev = NAZ * 2 * (NS + nb) * 4;
      return exclusive(async () => {
        const pipeline = rawGrid && nb === 4 ? await gpu.filter : null;
        if (rawGrid && !pipeline) onSubmitted();
        const newCells = gpu.cells?.key !== cellsKey;
        const gridSize = !newCells ? 0 : !pipeline ? eis.length * perElev : gpu.raw?.key === cellsKey ? 0 : rawGrid.byteLength;
        const size = gridSize + (room.groups && gpu.room?.key !== room ? roomSize(room) : 0);
        return averageDb(eis.length, nb, size, (up, temp) => {
          let filter = null;
          if (pipeline && newCells) {
            const grid = stagedBuffer("raw", cellsKey, rawGrid.byteLength, (b) =>
              stageRange(up, b, 0, rawGrid.byteLength).set(new Uint8Array(rawGrid.buffer, rawGrid.byteOffset, rawGrid.byteLength)));
            const matrix = cached("matrix", JSON.stringify(hp), () => withAshMainHeap((_, heap) => {
              const n = NS * (NS + nb), ptr = heap.out(Float32Array, n);
              ex.engine_cell_matrix(ptr);
              return heap.read(Float32Array, ptr, n);
            }));
            filter = { pipeline, grid, matrix };
          }
          return {
            filter,
            y: stagedBuffer("cells", cellsKey, eis.length * perElev, (b) => {
              if (filter) return;
              const ptr = ex.engine_ptr(0);
              const dst = stageRange(up, b, 0, eis.length * perElev);
              if (eis.every((ei, i) => ei === i)) dst.set(new Uint8Array(ex.memory.buffer, ptr, dst.length));
              else eis.forEach((ei, k) => dst.set(new Uint8Array(ex.memory.buffer, ptr + ei * perElev, perElev), k * perElev));
            }),
            cellGain: ex.engine_scale(),
            modes: nb ? cached("modes", JSON.stringify(hp), () => withAshMainHeap((_, heap) => {
              const ptr = heap.out(Float32Array, nb * 2 * H);
              ex.engine_modes(ptr);
              const x = heap.read(Float32Array, ptr, nb * 2 * H), rows = new Float32Array(nb * 2 * ROWS);
              for (let b = 0; b < nb; b++) for (let k = 0; k < H; k++) {
                const from = 2 * (b * H + k), to = 2 * (b * ROWS + (k % 256) * 129 + (k >> 8));
                rows[to] = x[from];
                rows[to + 1] = x[from + 1];
              }
              return rows;
            })) : null,
            room: room.groups ? stagedBuffer("room", room, roomSize(room), (b) => {
              const dst = stageRange(up, b, 0, roomSize(room));
              room.spectra.forEach((x, g) => dst.set(new Uint8Array(x.buffer, x.byteOffset, x.byteLength), g * 16 * H));
            }) : null,
            groups: room.groups,
            group: temp(upload(Uint32Array.from(room.groupOfAz))),
            sub: hasSub ? cached("sub", ex.engine_sub_revision(), () => withAshMainHeap((_, heap) => {
              const ptr = heap.out(Float32Array, 4 * H);
              ex.room_filter(ex.engine_ptr(2), nFft, 0, 0, 0, ptr);
              return heap.read(Float32Array, ptr, 4 * H);
            })) : null,
            roomGain
          };
        }, onSubmitted, design, onDesign);
      });
    }
  };
})();
// Device setup and shader compilation take ~0.5 s.
if (typeof requestIdleCallback === "function") requestIdleCallback(() => ashWebGpu.start(), { timeout: 4000 });
else setTimeout(() => ashWebGpu.start(), 1500);
