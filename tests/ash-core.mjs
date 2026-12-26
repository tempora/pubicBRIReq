#!/usr/bin/env node
// ash-core WASM unit gates: kernel-level equivalence vs the JS reference
// kernels (js/dsp-utilities.js,03,14,16 algorithms copied here as oracles), plus a
// resident-session smoke test. Run: node tests/ash-core.mjs [--simd]
// Gate: rel. RMS <= -80 dB (target -90) unless a case is exact by design.
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const useSimd = process.argv.includes("--simd");
const wasmPath = path.join(root, "vendor/ash-core", "ash-core-simd.wasm"); // SIMD-only build (--simd accepted, ignored)
const bytes = readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(bytes, {});
const ex = instance.exports;
if (ex.abi_version() !== 2) { console.error("ABI mismatch (want 2)"); process.exit(1); }

const sameBits = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

// ---------- deterministic rng ----------
let seed = 123456789;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x40000000 - 1; };

// ---------- allocation helpers ----------
function allocWrite(Type, arr) {
  const ptr = ex.alloc_bytes(arr.byteLength);
  new Type(ex.memory.buffer, ptr, arr.length).set(arr);
  return { ptr, bytes: arr.byteLength, view: (T = Type, n = arr.length) => new T(ex.memory.buffer, ptr, n) };
}
function allocOut(Type, n) {
  const ptr = ex.alloc_bytes(n * Type.BYTES_PER_ELEMENT);
  return { ptr, bytes: n * Type.BYTES_PER_ELEMENT, read: (T = Type) => new T(ex.memory.buffer, ptr, n) };
}
const free = (a) => ex.free_bytes(a.ptr, a.bytes);

// ---------- JS oracle kernels (copied algorithms from js/brir-fft-and-parsers.js, js/ash-toolset.js, js/mushra-loudness-and-generation.js) ----------
function nextPowerOf2(n) { let p = 1; while (p < n) p <<= 1; return p; }
function computeRadix2FFT(re, im) {
  const n = re.length; let j = 0;
  for (let i = 0; i < n; i++) {
    if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
    let m = n >> 1; while (m >= 1 && j >= m) { j -= m; m >>= 1; } j += m;
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1; const theta = (-2.0 * Math.PI) / size;
    const wStepRe = Math.cos(theta); const wStepIm = Math.sin(theta);
    for (let start = 0; start < n; start += size) {
      let wRe = 1.0; let wIm = 0.0;
      for (let k = 0; k < half; k++) {
        const e = start + k; const o = e + half;
        const tRe = wRe * re[o] - wIm * im[o]; const tIm = wRe * im[o] + wIm * re[o];
        re[o] = re[e] - tRe; im[o] = im[e] - tIm; re[e] += tRe; im[e] += tIm;
        const nRe = wRe * wStepRe - wIm * wStepIm; wIm = wRe * wStepIm + wIm * wStepRe; wRe = nRe;
      }
    }
  }
}
function computeRadix2IFFT(re, im) {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  computeRadix2FFT(re, im);
  const invN = 1.0 / n;
  for (let i = 0; i < n; i++) { re[i] *= invN; im[i] = -im[i] * invN; }
}
function convolveFftPlannedRef(a, plan) {
  const nFft = plan.nFft;
  const aRe = new Float64Array(nFft); const aIm = new Float64Array(nFft);
  aRe.set(a); computeRadix2FFT(aRe, aIm);
  for (let i = 0; i < nFft; i++) { const r = aRe[i] * plan.re[i] - aIm[i] * plan.im[i]; const imv = aRe[i] * plan.im[i] + aIm[i] * plan.re[i]; aRe[i] = r; aIm[i] = imv; }
  computeRadix2IFFT(aRe, aIm);
  return aRe.slice(0, a.length + plan.bLength - 1);
}
function convolveFftPlanRef(b, nFft) {
  const bRe = new Float64Array(nFft); const bIm = new Float64Array(nFft);
  bRe.set(b.subarray(0, Math.min(b.length, nFft))); computeRadix2FFT(bRe, bIm);
  return { nFft, re: bRe, im: bIm, bLength: b.length };
}
function rfftMagRef(arr, nFft) {
  const re = new Float64Array(nFft); const im = new Float64Array(nFft);
  re.set(arr.subarray(0, Math.min(arr.length, nFft))); computeRadix2FFT(re, im);
  const out = new Float64Array((nFft >> 1) + 1);
  for (let b = 0; b < out.length; b++) out[b] = Math.hypot(re[b], im[b]);
  return out;
}
function sosFilterRef(arr, sections, zis = null) {
  let bufA = Float64Array.from(arr); if (!sections.length) return bufA;
  let bufB = new Float64Array(arr.length);
  for (let si = 0; si < sections.length; si++) {
    const s = sections[si]; const x = bufA; const y = bufB;
    let z1 = zis ? zis[si].z1 : 0; let z2 = zis ? zis[si].z2 : 0;
    for (let i = 0; i < x.length; i++) { const inp = x[i]; const out = s.b0 * inp + z1; z1 = s.b1 * inp - s.a1 * out + z2; z2 = s.b2 * inp - s.a2 * out; y[i] = out; }
    bufA = y; bufB = x;
  }
  return bufA;
}
function sosZiRef(sections, x0) {
  const zis = []; let u = x0;
  for (const s of sections) { const g = (s.b0 + s.b1 + s.b2) / (1.0 + s.a1 + s.a2); const out = u * g; zis.push({ z1: out - s.b0 * u, z2: s.b2 * u - s.a2 * out }); u = out; }
  return zis;
}
function sosFiltfiltRef(arr, sections) {
  const n = arr.length; if (n <= 1 || !sections.length) return Float64Array.from(arr);
  const padlen = Math.min(20000, n - 1);
  const xp = new Float64Array(n + 2 * padlen); xp.set(arr, padlen);
  for (let j = 0; j < padlen; j++) xp[j] = arr[padlen - j];
  for (let j = 0; j < padlen; j++) xp[padlen + n + j] = arr[n - 2 - j];
  let y = sosFilterRef(xp, sections, sosZiRef(sections, xp[0])); y.reverse();
  y = sosFilterRef(y, sections, sosZiRef(sections, y[0])); y.reverse();
  return y.slice(padlen, padlen + n);
}
function gaussianKernelExtRef(data, sigma) {
  const n = data.length; const radius = Math.max(1, Math.floor(4.0 * sigma + 0.5));
  const kernel = new Float64Array(2 * radius + 1); let kSum = 0;
  for (let i = -radius; i <= radius; i++) { const v = Math.exp(-0.5 * (i / sigma) * (i / sigma)); kernel[i + radius] = v; kSum += v; }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kSum;
  const period = 2 * n;
  const refl = (idx) => { let m = idx % period; if (m < 0) m += period; return m < n ? m : period - 1 - m; };
  const ext = new Float64Array(n + 2 * radius);
  for (let i = -radius; i < n + radius; i++) ext[i + radius] = data[refl(i)];
  return { ext, kernel, radius };
}
function gaussianSmoothRef(data, sigma) {
  const n = data.length; const out = new Float64Array(data);
  if (!(sigma > 0) || n <= 1) return out;
  const { ext, kernel, radius } = gaussianKernelExtRef(data, sigma);
  for (let i = 0; i < n; i++) { let acc = 0; for (let k = 0; k <= 2 * radius; k++) acc += kernel[k] * ext[i + k]; out[i] = acc; }
  return out;
}
function besselI0Ref(x) { let sum = 1, term = 1; const x24 = (x * x) / 4; for (let k = 1; k < 60; k++) { term *= x24 / (k * k); sum += term; if (term < sum * 1e-16) break; } return sum; }
function kaiserWindowRef(n, beta) { const out = new Float64Array(n); if (n <= 1) { out.fill(1); return out; } const i0b = besselI0Ref(beta); for (let k = 0; k < n; k++) { const arg = (2 * k) / (n - 1) - 1; out[k] = besselI0Ref(beta * Math.sqrt(Math.max(0, 1 - arg * arg))) / i0b; } return out; }
function firwinKaiserRef(numTaps, cutoff, beta) { const alpha = (numTaps - 1) / 2; const win = kaiserWindowRef(numTaps, beta); const h = new Float64Array(numTaps); let sum = 0; for (let i = 0; i < numTaps; i++) { const m = i - alpha; const u = cutoff * m; const sinc = Math.abs(u) < 1e-15 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u); h[i] = cutoff * sinc * win[i]; sum += h[i]; } if (sum !== 0) for (let i = 0; i < numTaps; i++) h[i] /= sum; return h; }
function gcdRef(a, b) { a = Math.abs(a); b = Math.abs(b); while (b !== 0) { const t = a % b; a = b; b = t; } return a || 1; }
function resampleDesignRef(srcFs, dstFs) {
  let up = Math.round(dstFs), down = Math.round(srcFs); const g = gcdRef(up, down);
  up = Math.trunc(up / g); down = Math.trunc(down / g);
  const maxRate = Math.max(up, down); const halfLen = 10 * maxRate;
  const h = firwinKaiserRef(2 * halfLen + 1, 1 / maxRate, 5.0);
  for (let i = 0; i < h.length; i++) h[i] *= up;
  return { up, down, halfLen, taps: h };
}
function resamplePolyRef(x, srcFs, dstFs) {
  const { up, down, halfLen, taps: h } = resampleDesignRef(srcFs, dstFs);
  const nIn = x.length;
  const nOut = Math.floor((nIn * up) / down) + ((nIn * up) % down !== 0 ? 1 : 0);
  const nPrePad = down - (halfLen % down);
  const nPreRemove = Math.trunc((halfLen + nPrePad) / down);
  const hpLen = nPrePad + h.length;
  const out = new Float64Array(nOut);
  for (let j = 0; j < nOut; j++) {
    const t = (nPreRemove + j) * down;
    let n0 = Math.max(0, Math.floor((t - hpLen) / up) + 1);
    let n1 = Math.min(nIn - 1, Math.floor(t / up));
    let acc = 0;
    for (let n = n0; n <= n1; n++) { const hi = t - n * up; if (hi >= nPrePad) acc += x[n] * h[hi - nPrePad]; }
    out[j] = acc;
  }
  return out;
}
function computeItuRef(fs) {
  const f0_1 = 1681.974450955533; const G_1 = 3.999843853973347; const Q_1 = 0.7071752369554196;
  const K1 = Math.tan((Math.PI * f0_1) / fs); const Vh = Math.pow(10.0, G_1 / 20.0); const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0_1 = 1.0 + K1 / Q_1 + K1 * K1;
  const s1 = { b0: (Vh + (Vb * K1) / Q_1 + K1 * K1) / a0_1, b1: (2.0 * (K1 * K1 - Vh)) / a0_1, b2: (Vh - (Vb * K1) / Q_1 + K1 * K1) / a0_1, a1: (2.0 * (K1 * K1 - 1.0)) / a0_1, a2: (1.0 - K1 / Q_1 + K1 * K1) / a0_1 };
  const f0_2 = 38.13547087602444; const Q_2 = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f0_2) / fs); const a0_2 = 1.0 + K2 / Q_2 + K2 * K2;
  const s2 = { b0: 1.0 / a0_2, b1: -2.0 / a0_2, b2: 1.0 / a0_2, a1: (2.0 * (K2 * K2 - 1.0)) / a0_2, a2: (1.0 - K2 / Q_2 + K2 * K2) / a0_2 };
  return { s1, s2 };
}
function applyBiquadRef(src, dst, c) {
  let z1 = 0.0, z2 = 0.0; const { b0, b1, b2, a1, a2 } = c;
  for (let i = 0; i < src.length; i++) { const x = src[i]; const y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; dst[i] = y; }
}
function lufsRef(rawL, rawR, fs) {
  const len = rawL.length; if (len === 0) return -Infinity;
  const { s1, s2 } = computeItuRef(fs);
  const tmpL = new Float32Array(len); const tmpR = new Float32Array(len);
  const yL = new Float32Array(len); const yR = new Float32Array(len);
  applyBiquadRef(rawL, tmpL, s1); applyBiquadRef(tmpL, yL, s2);
  applyBiquadRef(rawR, tmpR, s1); applyBiquadRef(tmpR, yR, s2);
  const prefL = new Float64Array(len + 1); const prefR = new Float64Array(len + 1);
  for (let i = 0; i < len; i++) { prefL[i + 1] = prefL[i] + yL[i] * yL[i]; prefR[i + 1] = prefR[i] + yR[i] * yR[i]; }
  const blockSize = Math.max(1, Math.round(0.400 * fs)); const hopSize = Math.max(1, Math.round(0.100 * fs));
  if (len < blockSize) { const zL = prefL[len] / len; const zR = prefR[len] / len; return -0.691 + 10.0 * Math.log10(Math.max(1e-20, zL + zR)); }
  const absBlocks = []; let sumZL = 0, sumZR = 0;
  for (let start = 0; start + blockSize <= len; start += hopSize) {
    const end = start + blockSize;
    const zL = (prefL[end] - prefL[start]) / blockSize; const zR = (prefR[end] - prefR[start]) / blockSize;
    const lufs = -0.691 + 10.0 * Math.log10(Math.max(1e-20, zL + zR));
    if (lufs > -70.0) { absBlocks.push({ zL, zR, lufs }); sumZL += zL; sumZR += zr0(zR); }
  }
  function zr0(v) { return v; }
  if (!absBlocks.length) return -Infinity;
  const meanZL = sumZL / absBlocks.length; const meanZR = sumZR / absBlocks.length;
  const relGate = -0.691 + 10.0 * Math.log10(Math.max(1e-20, meanZL + meanZR)) - 10.0;
  let sL = 0, sR = 0, cnt = 0;
  for (const b of absBlocks) if (b.lufs > relGate) { sL += b.zL; sR += b.zR; cnt++; }
  if (!cnt) return -Infinity;
  return -0.691 + 10.0 * Math.log10(Math.max(1e-20, sL / cnt + sR / cnt));
}
function mapToLogGridRef(re, im, nFft, fs, grid) {
  const gridSize = grid.length; const halfBins = nFft >> 1; const binHz = fs / nFft;
  const outRe = new Float64Array(gridSize); const outIm = new Float64Array(gridSize); const outMagSq = new Float64Array(gridSize);
  for (let i = 0; i < gridSize; i++) {
    const fc = grid[i];
    const fLo = i === 0 ? fc * 0.98 : Math.sqrt(grid[i - 1] * fc);
    const fHi = i === gridSize - 1 ? fc * 1.02 : Math.sqrt(fc * grid[i + 1]);
    const exactBin = fc / binHz; const b0 = Math.floor(exactBin); const b1 = Math.min(halfBins, b0 + 1); const frac = exactBin - b0;
    const cRe = re[b0] * (1 - frac) + re[b1] * frac; const cIm = im[b0] * (1 - frac) + im[b1] * frac;
    outRe[i] = cRe; outIm[i] = cIm;
    const loBin = Math.max(1, Math.floor(fLo / binHz)); const hiBin = Math.min(halfBins, Math.ceil(fHi / binHz));
    if (hiBin <= loBin) outMagSq[i] = cRe * cRe + cIm * cIm;
    else { let s = 0; for (let b = loBin; b <= hiBin; b++) s += re[b] * re[b] + im[b] * im[b]; outMagSq[i] = s / (hiBin - loBin + 1); }
  }
  return { re: outRe, im: outIm, magSq: outMagSq };
}

function interpLinearExtrapRef(xs, ys, xOut) {
  const n = xs.length; const out = new Float64Array(xOut.length); let j = 0;
  for (let i = 0; i < xOut.length; i++) {
    const x = xOut[i];
    if (n === 1) { out[i] = ys[0]; continue; }
    if (x <= xs[0]) { const dx = xs[1] - xs[0]; out[i] = dx > 0 ? ys[0] + ((x - xs[0]) / dx) * (ys[1] - ys[0]) : ys[0]; continue; }
    if (x >= xs[n - 1]) { const dx = xs[n - 1] - xs[n - 2]; out[i] = dx > 0 ? ys[n - 1] + ((x - xs[n - 1]) / dx) * (ys[n - 1] - ys[n - 2]) : ys[n - 1]; continue; }
    while (j < n - 2 && xs[j + 1] < x) j++;
    while (j > 0 && xs[j] > x) j--;
    const dx = xs[j + 1] - xs[j]; const t = dx > 0 ? (x - xs[j]) / dx : 0;
    out[i] = ys[j] + t * (ys[j + 1] - ys[j]);
  }
  return out;
}
function smoothOctavePrepareRef(halfMag, fraction = 6) {
  const numBins = halfMag.length;
  const db = new Float64Array(numBins);
  for (let i = 0; i < numBins; i++) db[i] = 20.0 * Math.log10(Math.max(halfMag[i], 1e-12));
  const xs = new Float64Array(numBins); for (let i = 0; i < numBins; i++) xs[i] = i;
  const logIndices = new Float64Array(numBins);
  const topLog = Math.log(Math.max(1, numBins - 1));
  for (let j = 0; j < numBins; j++) logIndices[j] = Math.exp((topLog * j) / Math.max(1, numBins - 1));
  const logSpectrum = interpLinearExtrapRef(xs, db, logIndices);
  const numOctaves = Math.log2(Math.max(1, numBins - 1));
  const pointsPerOctave = numBins / Math.max(1e-9, numOctaves);
  const sigma = pointsPerOctave / Math.max(1e-9, fraction) / 2.5;
  return { db, logIndices, logSpectrum, sigma, numBins };
}
function smoothOctaveFinishRef(prep, logSmoothed) {
  const { db, logIndices, numBins } = prep;
  const idxArr = new Float64Array(numBins); for (let i = 0; i < numBins; i++) idxArr[i] = i;
  const smoothedDb = interpLinearExtrapRef(logIndices, logSmoothed, idxArr);
  smoothedDb[0] = db[0];
  const out = new Float64Array(numBins);
  for (let i = 0; i < numBins; i++) out[i] = Math.pow(10.0, smoothedDb[i] / 20.0);
  return out;
}
function smoothOctaveAshRef(halfMag, fraction = 6) {
  const prep = smoothOctavePrepareRef(halfMag, fraction);
  return smoothOctaveFinishRef(prep, gaussianSmoothRef(prep.logSpectrum, prep.sigma));
}
function levelEndsRef(halfMag, lowFreq, highFreq, nFft, fs, smoothWin = 1) {
  const len = halfMag.length; const out = new Float64Array(halfMag);
  const freqRes = fs / nFft;
  let lowBin = Math.floor(lowFreq / freqRes);
  let highBin = Math.min(len - 1, Math.floor(highFreq / freqRes));
  lowBin = Math.min(lowBin, highBin);
  if (lowBin > 0) for (let i = 0; i < lowBin; i++) out[i] = halfMag[lowBin];
  if (highBin < len && highBin > 0) for (let i = highBin; i < len; i++) out[i] = halfMag[highBin - 1];
  if (smoothWin >= 1) return smoothOctaveAshRef(out, 12);
  return out;
}
function hannValueRef(m, k) { if (m <= 1) return 1.0; return 0.5 - 0.5 * Math.cos((2.0 * Math.PI * k) / (m - 1)); }
function buildMinPhaseRef(halfMag, nFft, truncateLen, mode = "enhanced") {
  const half = (nFft >> 1) + 1;
  const logRe = new Float64Array(nFft); const logIm = new Float64Array(nFft);
  for (let k = 0; k < half; k++) {
    const lm = Math.log(Math.max(Math.abs(halfMag[k]), 1e-8));
    logRe[k] = lm;
    if (k > 0 && k < nFft - k) logRe[nFft - k] = lm;
  }
  computeRadix2IFFT(logRe, logIm);
  for (let i = 1; i < (nFft >> 1); i++) logRe[i] *= 2.0;
  for (let i = (nFft >> 1) + 1; i < nFft; i++) logRe[i] = 0.0;
  logIm.fill(0.0);
  computeRadix2FFT(logRe, logIm);
  for (let i = 0; i < nFft; i++) {
    const mag = Math.exp(Math.max(-30, Math.min(30, logRe[i])));
    const ph = logIm[i];
    logRe[i] = mag * Math.cos(ph); logIm[i] = mag * Math.sin(ph);
  }
  computeRadix2IFFT(logRe, logIm);
  const out = logRe.slice(0, truncateLen);
  if (mode === "simple") {
    for (let j = 0; j < truncateLen; j++) out[j] *= hannValueRef(2 * truncateLen, truncateLen + j);
  } else {
    const fadeStart = Math.floor(truncateLen / 4);
    const fadeLen = truncateLen - fadeStart;
    if (fadeLen > 0) for (let j = 0; j < fadeLen; j++) out[fadeStart + j] *= hannValueRef(2 * fadeLen, fadeLen + j);
  }
  return out;
}
function normalizeBandOracle(channels, fs, nFft, f0, f1, analysisSamples = 10000) {
  const fbStart = Math.floor((f0 * nFft) / fs);
  const fbEnd = Math.floor((f1 * nFft) / fs);
  let sumDb = 0, count = 0;
  for (const ch of channels) {
    const seg = ch.subarray(0, Math.min(analysisSamples, ch.length, nFft));
    const mag = rfftMagRef(seg, nFft);
    for (let b = fbStart; b < fbEnd && b < mag.length; b++) { sumDb += 20.0 * Math.log10(Math.max(mag[b], 1e-12)); count++; }
  }
  return { sumDb, count };
}
function subAlignRef(subIrIn, brirSample, lpSections, fCrossover, nFft) {
  const fs = 44100;
  const subIr = subIrIn.map((ch) => Float64Array.from(ch));
  const shiftQuota = Math.trunc((1.05 * fs) / fCrossover / 2);
  const minShift = Math.floor((-shiftQuota / 2) / 10) * 10;
  const maxShift = Math.ceil((shiftQuota / 2) / 10) * 10;
  const peakWindow = Math.trunc((fs / fCrossover) * 0.95);
  const fb0 = Math.trunc((20 * nFft) / fs);
  const fb1 = Math.trunc((170 * nFft) / fs);
  const magS = rfftMagRef(subIr[0], nFft);
  let sumS = 0, cntS = 0;
  for (let b = fb0; b < fb1 && b < magS.length; b++) { sumS += magS[b]; cntS++; }
  const avgMag = cntS ? sumS / cntS : 0;
  if (avgMag) for (let c = 0; c < 2; c++) for (let i = 0; i < nFft; i++) subIr[c][i] /= avgMag;
  const brirLp = sosFiltfiltRef(brirSample, lpSections);
  const subLp = sosFiltfiltRef(subIr[0], lpSections);
  const n = brirLp.length;
  const evalAlign = (pol) => {
    let bestOverall = -Infinity, bestShift = minShift;
    for (let sh = minShift; sh < maxShift; sh += 10) {
      let best = 0;
      for (let hop = 0; hop < 48; hop++) {
        const start = hop * 25;
        const end = Math.min(start + peakWindow, n);
        if (end <= start) continue;
        let mx = -Infinity, mn = Infinity;
        for (let i = start; i < end; i++) {
          let si = (i - sh) % n; if (si < 0) si += n;
          const v = brirLp[i] + pol * subLp[si];
          if (v > mx) mx = v;
          if (v < mn) mn = v;
        }
        const pp = mx - mn;
        if (pp > best) best = pp;
      }
      if (best > bestOverall) { bestOverall = best; bestShift = sh; }
    }
    return { best: bestOverall, shift: bestShift };
  };
  const resP = evalAlign(1), resN = evalAlign(-1);
  const usePos = resP.best > resN.best;
  const chosenShift = usePos ? resP.shift : resN.shift;
  const chosenPol = usePos ? 1 : -1;
  for (let c = 0; c < 2; c++) {
    const src = subIr[c];
    const rolled = new Float64Array(nFft);
    for (let i = 0; i < nFft; i++) {
      let si = (i - chosenShift) % nFft; if (si < 0) si += nFft;
      rolled[i] = src[si] * chosenPol;
    }
    if (chosenShift < 0) {
      for (let i = nFft + chosenShift; i < nFft; i++) rolled[i] = 0;
      for (let i = 0; i < Math.min(30, nFft); i++) rolled[i] *= hannValueRef(60, i);
    }
    subIr[c].set(rolled);
  }
  return subIr;
}
function octaveSmoothingRef(dbArr, octaves, domain, stepOct) {
  const GRID = dbArr.length;
  if (!octaves || octaves <= 1e-5) return new Float64Array(dbArr);
  const sigmaBins = (octaves / (2.0 * Math.sqrt(2.0 * Math.LN2))) / stepOct;
  if (sigmaBins < 0.25) return new Float64Array(dbArr);
  const radius = Math.min(GRID - 1, Math.ceil(sigmaBins * 3.2));
  const kernel = new Float64Array(2 * radius + 1);
  let kSum = 0;
  for (let k = -radius; k <= radius; k++) { const w = Math.exp(-0.5 * (k / sigmaBins) ** 2); kernel[k + radius] = w; kSum += w; }
  for (let k = 0; k < kernel.length; k++) kernel[k] /= kSum;
  const src = new Float64Array(GRID);
  if (domain === "power") { for (let i = 0; i < GRID; i++) src[i] = Math.pow(10.0, dbArr[i] / 10.0); }
  else src.set(dbArr);
  const out = new Float64Array(GRID);
  for (let i = 0; i < GRID; i++) {
    let acc = 0.0, wAcc = 0.0;
    const kMin = Math.max(-radius, -i);
    const kMax = Math.min(radius, GRID - 1 - i);
    for (let k = kMin; k <= kMax; k++) { const w = kernel[k + radius]; acc += src[i + k] * w; wAcc += w; }
    const val = acc / Math.max(1e-30, wAcc);
    out[i] = domain === "power" ? 10.0 * Math.log10(Math.max(1e-30, val)) : val;
  }
  return out;
}

// ---------- metrics ----------
let failures = 0;
function relDb(a, b) { let se = 0, sr = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) { const d = a[i] - b[i]; se += d * d; sr += b[i] * b[i]; } return 10 * Math.log10(Math.max(se, 1e-30) / Math.max(sr, 1e-30)); }
function maxAbsDiff(a, b) { let m = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; }
function check(name, got, ref, gateDb = -80) {
  const rd = relDb(got, ref); const md = maxAbsDiff(got, ref);
  const ok = rd <= gateDb;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: relRMS ${rd.toFixed(1)} dB (gate ${gateDb}), maxAbs ${md.toExponential(2)}`);
  if (!ok) failures++;
  return { rd, md };
}
function bench(name, iters, fn) {
  fn(); const t = performance.now(); for (let i = 0; i < iters; i++) fn();
  console.log(`  bench ${name}: ${((performance.now() - t) / iters).toFixed(3)} ms/op`);
  return (performance.now() - t) / iters;
}

function checkExact(name, got, ref) {
  let bad = got.length === ref.length ? 0 : 1;
  for (let i = 0; i < ref.length && !bad; i++) if (got[i] !== ref[i]) bad = 1;
  console.log(`${bad ? "FAIL" : "PASS"} ${name}: bit-exact`);
  if (bad) failures++;
}

// ---------- FFT ----------
for (const n of [256, 4096, 65536, 262144]) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = rnd() * Math.exp(-i / (n / 8)) * 0.3;
  const aR = allocWrite(Float32Array, x); const aI = allocWrite(Float32Array, new Float32Array(n));
  ex.fft_forward(aR.ptr, aI.ptr, n, 0);
  const gotRe = aR.view(Float32Array, n).slice(); const gotIm = aI.view(Float32Array, n).slice();
  free(aR); free(aI);
  const rRe = Float64Array.from(x); const rIm = new Float64Array(n); computeRadix2FFT(rRe, rIm);
  check(`fft_forward n=${n} re`, gotRe, rRe, n >= 262144 ? -80 : -90);
  check(`fft_forward n=${n} im`, gotIm, rIm, n >= 262144 ? -80 : -90);
  if (n === 65536) {
    bench("wasm fft 65536", 30, () => { const A = allocWrite(Float32Array, x); const I = allocWrite(Float32Array, new Float32Array(n)); ex.fft_forward(A.ptr, I.ptr, n, 0); free(A); free(I); });
    bench("js fft 65536", 30, () => { const R = Float64Array.from(x); const I = new Float64Array(n); computeRadix2FFT(R, I); });
  }
  if (n === 262144) {
    bench("wasm fft 262144", 10, () => { const A = allocWrite(Float32Array, x); const I = allocWrite(Float32Array, new Float32Array(n)); ex.fft_forward(A.ptr, I.ptr, n, 0); free(A); free(I); });
    bench("js fft 262144", 10, () => { const R = Float64Array.from(x); const I = new Float64Array(n); computeRadix2FFT(R, I); });
  }
}

// ---------- packed rFFT ----------
for (const n of [512, 65536]) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = rnd() * Math.exp(-i / (n / 6)) * 0.4;
  const A = allocWrite(Float32Array, x);
  const OR = allocOut(Float32Array, n / 2 + 1); const OI = allocOut(Float32Array, n / 2 + 1);
  ex.rfft_forward(A.ptr, n, OR.ptr, OI.ptr);
  const hre = OR.read().slice(); const him = OI.read().slice();
  free(A); free(OR); free(OI);
  const rRe = Float64Array.from(x); const rIm = new Float64Array(n); computeRadix2FFT(rRe, rIm);
  check(`rfft_forward n=${n} re`, hre, rRe.subarray(0, n / 2 + 1), -90);
  check(`rfft_forward n=${n} im`, him, rIm.subarray(0, n / 2 + 1), -90);
  const HR = allocWrite(Float32Array, hre); const HI = allocWrite(Float32Array, him);
  const O = allocOut(Float32Array, n);
  ex.irfft_half(HR.ptr, HI.ptr, n, O.ptr);
  const back = O.read().slice(); free(HR); free(HI); free(O);
  check(`irfft_half roundtrip n=${n}`, back, x, -90);
  if (n === 65536) {
    bench("wasm rfft 65536", 30, () => { const A2 = allocWrite(Float32Array, x); const R2 = allocOut(Float32Array, n / 2 + 1); const I2 = allocOut(Float32Array, n / 2 + 1); ex.rfft_forward(A2.ptr, n, R2.ptr, I2.ptr); free(A2); free(R2); free(I2); });
    bench("js rfft(mag) 65536", 30, () => { rfftMagRef(Float64Array.from(x), n); });
  }
}

// Zero-pruned 65536 paths must give the bits of the dense transform.
for (const m of [1, 900, 2049, 3500, 5000, 7999, 12000, 40001]) {
  const nf = 65536, dense = new Float32Array(nf);
  for (let i = 0; i < m; i++) dense[i] = rnd() * Math.exp(-i / 700);
  const magOf = (x) => {
    const A = allocWrite(Float32Array, x); const O = allocOut(Float32Array, nf / 2 + 1);
    ex.rfft_magnitude(A.ptr, x.length, nf, O.ptr);
    const out = O.read().slice(); free(A); free(O); return out;
  };
  const full = magOf(dense);
  checkExact(`rfft 65536 pruned m=${m}`, magOf(dense.slice(0, m)), full);
  if (m === 5000) check("rfft 65536 dense vs js", full, rfftMagRef(Float64Array.from(dense), nf), -90);
}

// ---------- SOS ----------
const sosSections = [
  { b0: 0.28, b1: 0.42, b2: 0.15, a1: -1.12, a2: 0.31 },
  { b0: 1.05, b1: -1.7, b2: 0.72, a1: -0.85, a2: 0.24 },
];
const sosFlat = new Float64Array(sosSections.flatMap(s => [s.b0, s.b1, s.b2, s.a1, s.a2]));
{
  const x = new Float32Array(4096); for (let i = 0; i < x.length; i++) x[i] = rnd() * Math.exp(-i / 900);
  const A = allocWrite(Float32Array, x); const S = allocWrite(Float64Array, sosFlat);
  ex.sos_filter_inplace(A.ptr, x.length, S.ptr, sosSections.length);
  const got = A.view(Float32Array, x.length).slice(); free(A); free(S);
  check("sos_filter", got, sosFilterRef(x, sosSections), -90);
  const A2 = allocWrite(Float32Array, x); const S2 = allocWrite(Float64Array, sosFlat);
  ex.sos_filtfilt_inplace(A2.ptr, x.length, S2.ptr, sosSections.length);
  const got2 = A2.view(Float32Array, x.length).slice(); free(A2); free(S2);
  check("sos_filtfilt", got2, sosFiltfiltRef(x, sosSections), -85);
  // The pair kernel must give the bits of two single-channel runs.
  const y = x.map((v, i) => rnd() * 0.1 + (i ? 0 : v));
  for (const [fb, ref] of [[0, ex.sos_filter_inplace], [1, ex.sos_filtfilt_inplace]]) {
    const S3 = allocWrite(Float64Array, sosFlat);
    const [L, R, L1, R1] = [x, y, x, y].map((v) => allocWrite(Float32Array, v));
    ex.sos_filter_pair_inplace(L.ptr, R.ptr, x.length, S3.ptr, sosSections.length, fb);
    for (const a of [L1, R1]) ref(a.ptr, x.length, S3.ptr, sosSections.length);
    checkExact(`sos pair fb=${fb} L`, L.view().slice(), L1.view().slice());
    checkExact(`sos pair fb=${fb} R`, R.view().slice(), R1.view().slice());
    for (const a of [S3, L, R, L1, R1]) free(a);
  }
}

// ---------- Gaussian ----------
{
  const data = new Float32Array(8192); for (let i = 0; i < data.length; i++) data[i] = Math.sin(i * 0.01) + rnd() * 0.2;
  const sigma = 37.5;
  const { kernel } = gaussianKernelExtRef(Float64Array.from(data), sigma);
  const A = allocWrite(Float32Array, data);
  const K = allocWrite(Float32Array, Float32Array.from(kernel));
  const O = allocOut(Float32Array, data.length);
  ex.gaussian_smooth_full(A.ptr, data.length, K.ptr, kernel.length, O.ptr);
  const got = O.read().slice(); free(A); free(K); free(O);
  check("gaussian_smooth_full sigma=37.5", got, gaussianSmoothRef(Float64Array.from(data), sigma), -90);
  bench("wasm gaussian n=32769 sigma~145 (kernel 1163)", 3, () => {
    const d2 = new Float32Array(32769); const { kernel: k2 } = gaussianKernelExtRef(Float64Array.from(d2), 145);
    const A2 = allocWrite(Float32Array, d2); const K2 = allocWrite(Float32Array, Float32Array.from(k2)); const O2 = allocOut(Float32Array, d2.length);
    ex.gaussian_smooth_full(A2.ptr, d2.length, K2.ptr, k2.length, O2.ptr); free(A2); free(K2); free(O2);
  });
  bench("js gaussian n=32769 sigma145", 3, () => { gaussianSmoothRef(new Float64Array(32769).fill(0.1), 145); });
}

// ---------- spectrum shaping (js/ash-toolset.js ports) ----------
{
  const nB = 32769, dfNf = 65536, fsA = 44100;
  const mag = new Float64Array(nB);
  for (let b = 0; b < nB; b++) {
    const f = (b * fsA) / dfNf;
    mag[b] = Math.pow(10, (-4 * Math.exp(-Math.pow(Math.log2(Math.max(f, 1) / 300), 2) / 1.4) + 2.5 * Math.exp(-Math.pow(Math.log2(Math.max(f, 1) / 6000), 2) / 2)) / 20) * (1 + 0.05 * Math.sin(b * 0.01));
  }
  // smooth_gaussian_octave whole
  for (const frac of [6, 12]) {
    const A = allocWrite(Float64Array, mag);
    const O = allocOut(Float32Array, nB);
    ex.smooth_gaussian_octave(A.ptr, nB, frac, O.ptr);
    const got = O.read().slice(); free(A); free(O);
    check(`smooth_gaussian_octave frac=${frac}`, got, smoothOctaveAshRef(mag, frac), -80);
  }
  // level_spectrum_ends (flatten only, and with smoothing)
  for (const sw of [0, 1]) {
    const A = allocWrite(Float64Array, mag);
    const O = allocOut(Float32Array, nB);
    ex.level_spectrum_ends(A.ptr, nB, 600, 1400, dfNf, fsA, sw, O.ptr);
    const got = O.read().slice(); free(A); free(O);
    check(`level_spectrum_ends smoothWin=${sw}`, got, levelEndsRef(mag, 600, 1400, dfNf, fsA, sw), -80);
  }
  // build_min_phase_filter (enhanced + simple)
  for (const [mode, simple] of [["enhanced", 0], ["simple", 1]]) {
    const truncLen = 1024;
    const A = allocWrite(Float64Array, mag);
    const O = allocOut(Float32Array, truncLen);
    ex.build_min_phase_filter(A.ptr, nB, dfNf, truncLen, simple, O.ptr, truncLen);
    const got = O.read().slice(); free(A); free(O);
    check(`build_min_phase_filter ${mode}`, got, buildMinPhaseRef(mag, dfNf, truncLen, mode), -80);
  }
  bench("wasm build_min_phase 65536", 10, () => {
    const A = allocWrite(Float64Array, mag); const O = allocOut(Float32Array, 1024);
    ex.build_min_phase_filter(A.ptr, nB, dfNf, 1024, 0, O.ptr, 1024); free(A); free(O);
  });
  bench("js build_min_phase 65536", 10, () => { buildMinPhaseRef(mag, dfNf, 1024, "enhanced"); });
  // rfft_magnitude
  {
    const x = new Float32Array(4096);
    for (let i = 0; i < x.length; i++) x[i] = rnd() * Math.exp(-i / 700);
    const A = allocWrite(Float32Array, x);
    const O = allocOut(Float32Array, 2049);
    ex.rfft_magnitude(A.ptr, x.length, 4096, O.ptr);
    const got = O.read().slice(); free(A); free(O);
    check("rfft_magnitude n=4096", got, rfftMagRef(Float64Array.from(x), 4096), -90);
  }
  // normalize_band_db_sum (3 channels, packed slices of 10000)
  {
    const nChN = 3, segN = 10000, nfftN = 65536;
    const chans = [];
    const packed = new Float32Array(nChN * segN);
    for (let c = 0; c < nChN; c++) {
      const ch = new Float32Array(segN);
      for (let i = 0; i < segN; i++) ch[i] = rnd() * Math.exp(-i / (2500 + c * 500)) * (c + 1);
      chans.push(ch);
      packed.set(ch, c * segN);
    }
    const P = allocWrite(Float32Array, packed);
    const O = allocOut(Float64Array, 2);
    ex.normalize_band_db_sum(P.ptr, nChN, segN, segN, nfftN, fsA, 600, 1400, O.ptr);
    const vals = O.read().slice(); free(P); free(O);
    const ref = normalizeBandOracle(chans, fsA, nfftN, 600, 1400, segN);
    const okSum = Math.abs(vals[0] - ref.sumDb) <= Math.max(1e-6, Math.abs(ref.sumDb) * 1e-4);
    const okCnt = vals[1] === ref.count;
    console.log(`${okSum && okCnt ? "PASS" : "FAIL"} normalize_band_db_sum: wasm [${vals[0]}, ${vals[1]}] ref [${ref.sumDb}, ${ref.count}]`);
    if (!(okSum && okCnt)) failures++;
  }
  // build_parametric_eq: smooth synthetic target must fit to low cost
  {
    const inv = new Float64Array(nB);
    for (let b = 0; b < nB; b++) {
      const f = (b * fsA) / dfNf;
      const dbv = -3 * Math.exp(-Math.pow(Math.log2(Math.max(f, 1) / 300), 2) / 1.2) + 2 * Math.exp(-Math.pow(Math.log2(Math.max(f, 1) / 7000), 2) / 1.8);
      inv[b] = Math.pow(10, dbv / 20);
    }
    const A = allocWrite(Float64Array, inv);
    const O = allocOut(Float32Array, 8192);
    const t0 = performance.now();
    const cost = ex.build_parametric_eq(A.ptr, nB, 10, 19500, O.ptr, 8192);
    const dt = performance.now() - t0;
    const got = O.read().slice(); free(A); free(O);
    let finite = true, rms = 0;
    for (const v of got) { if (!isFinite(v)) finite = false; rms += v * v; }
    rms = Math.sqrt(rms / got.length);
    const ok = finite && got.length === 8192 && isFinite(cost) && cost < 100 && rms > 0;
    console.log(`${ok ? "PASS" : "FAIL"} build_parametric_eq: cost=${cost.toFixed(3)} (${dt.toFixed(1)} ms) impulseRms=${rms.toExponential(2)}`);
    if (!ok) failures++;
    bench("wasm parametric_eq", 3, () => {
      const A2 = allocWrite(Float64Array, inv); const O2 = allocOut(Float32Array, 8192);
      ex.build_parametric_eq(A2.ptr, nB, 10, 19500, O2.ptr, 8192); free(A2); free(O2);
    });
  }
  // align_sub_brir vs JS oracle (8192 transform, arbitrary stable LP sections)
  {
    const nfftA = 8192;
    const lpSections = [
      { b0: 0.08, b1: 0.16, b2: 0.08, a1: -1.55, a2: 0.62 },
      { b0: 1.0, b1: -0.4, b2: 0.1, a1: -0.7, a2: 0.18 },
    ];
    const lpFlat = new Float64Array(lpSections.flatMap(s => [s.b0, s.b1, s.b2, s.a1, s.a2]));
    const sub0 = new Float32Array(nfftA); const sub1 = new Float32Array(nfftA);
    for (let i = 0; i < nfftA; i++) {
      sub0[i] = rnd() * Math.exp(-i / 900) * 0.8;
      sub1[i] = rnd() * Math.exp(-i / 1100) * 0.6;
    }
    sub0[300] += 0.9; sub1[340] += 0.7;
    const brir = new Float32Array(nfftA);
    for (let i = 0; i < nfftA; i++) brir[i] = rnd() * Math.exp(-i / 1400) * 0.5;
    brir[250] += 1.0;
    const packed = new Float32Array(2 * nfftA);
    packed.set(sub0, 0); packed.set(sub1, nfftA);
    const SA = allocWrite(Float32Array, packed);
    const BA = allocWrite(Float32Array, brir);
    const LA = allocWrite(Float64Array, lpFlat);
    const OA = allocOut(Float32Array, 2 * nfftA);
    ex.align_sub_brir(SA.ptr, BA.ptr, LA.ptr, lpSections.length, 105, nfftA, OA.ptr);
    const gotA = OA.read().slice(); free(SA); free(BA); free(LA); free(OA);
    const refA = subAlignRef([sub0, sub1], Float64Array.from(brir), lpSections, 105, nfftA);
    const refFlat = new Float64Array(2 * nfftA);
    refFlat.set(refA[0], 0); refFlat.set(refA[1], nfftA);
    check("align_sub_brir", gotA, refFlat, -80);
  }
  // octave_smoothing (js/calculation-engine.js kernel) + bench
  {
    const stepOct = Math.log2(Math.pow(1000, 1 / 1023));
    const arr = new Float64Array(1024);
    for (let i = 0; i < 1024; i++) arr[i] = Math.sin(i * 0.05) * 12 + rnd() * 0.5;
    for (const [oct, dom, pw] of [[1 / 6, "power", 1], [1, "logdb", 0], [1 / 3, "power", 1]]) {
      const A = allocWrite(Float64Array, arr);
      const O = allocOut(Float64Array, 1024);
      ex.octave_smoothing(A.ptr, 1024, stepOct, oct, pw, O.ptr);
      const got = O.read().slice(); free(A); free(O);
      check(`octave_smoothing oct=${oct} ${dom}`, got, octaveSmoothingRef(arr, oct, dom, stepOct), -100);
    }
    bench("wasm octave_smoothing 1oct", 200, () => {
      const A = allocWrite(Float64Array, arr); const O = allocOut(Float64Array, 1024);
      ex.octave_smoothing(A.ptr, 1024, stepOct, 1, 0, O.ptr); free(A); free(O);
    });
    bench("js octave_smoothing 1oct", 200, () => { octaveSmoothingRef(arr, 1, "logdb", stepOct); });
  }
}

// ---------- EQ design chain (chain.rs) vs the single kernels ----------
{
  const n = 32769;
  const avgDb = new Float64Array(n);
  for (let i = 0; i < n; i++) avgDb[i] = -20 + 8 * Math.sin(Math.log2(i + 2)) + rnd();
  const target = new Float32Array(600); for (let i = 0; i < 600; i++) target[i] = (i === 0 ? 1 : 0) + rnd() * 0.05 * Math.exp(-i / 60);
  const run = (fn, arr, outN) => {
    const A = allocWrite(Float64Array, arr); const O = allocOut(Float32Array, outN);
    fn(A.ptr, O.ptr);
    const out = Float64Array.from(O.read()); free(A); free(O); return out;
  };
  const med = Float64Array.from(avgDb).sort()[n >> 1];
  let mag = avgDb.map((v) => 10 ** (Math.min(med + 40, Math.max(med - 20, v)) / 20));
  mag = run((a, o) => ex.level_spectrum_ends(a, n, 10, 19500, 65536, 44100, 0, o), mag, n);
  for (const f of [12, 6]) mag = run((a, o) => ex.smooth_gaussian_octave(a, n, f, o), mag, n);
  const inv = mag.map((v) => 1 / v);
  const fir = run((a, o) => ex.build_min_phase_filter(a, n, 65536, 2048, 0, o, 2048), inv, 2048);
  const ref = new Float64Array(2048 + 599);
  for (let i = 0; i < 2048; i++) for (let k = 0; k < 600; k++) ref[i + k] += fir[i] * target[k];
  const A = allocWrite(Float64Array, avgDb), T = allocWrite(Float32Array, target);
  const P = allocWrite(Float64Array, Float64Array.of(10, 19500, 44100, 6, 1, 2048, 0));
  const len = ex.eq_design(A.ptr, P.ptr, 0, 0, T.ptr, 600, 0);
  check("eq_design", new Float32Array(ex.memory.buffer, ex.eq_ptr(), len).slice(), ref, -80);
  if (len !== ref.length) { console.log(`FAIL eq_design length ${len}`); failures++; }
  const design = () => ex.eq_design(A.ptr, P.ptr, 0, 0, T.ptr, 600, 0);
  bench("wasm eq_design (warm curve)", 20, design);
  const designBits = () => {
    const size = design();
    return new Uint32Array(ex.memory.buffer, ex.eq_ptr(), size).slice();
  };
  // Inputs at identical addresses, different data. Only factor can reuse
  // the smoothed curve out of these edits.
  for (const [arr, i, value] of [[P,4,0.75], [P,3,12], [P,0,80], [P,1,16000], [P,2,48000], [A,1000,20]]) {
    arr.view()[i] = value;
    const edited = designBits();
    ex.engine_release_inputs();
    const fresh = designBits();
    if (!edited.every((v,k) => v === fresh[k])) throw Error(`stale smoothed DF at index ${i}`);
  }
  // Factor edits from one basis against the double-precision design, with and
  // without a retained CTF, and with a CTF deep enough to reach the level floor.
  const adj = allocWrite(Float64Array, avgDb.map((_, k) => Math.sin(k * 0.002)));
  const ctfs = [null, avgDb.map((_, k) => 2 * Math.cos(k * 0.003)), avgDb.map((_, k) => (k > 30000 ? -190 : 0))];
  for (const [taps, simple, ctf] of [[4096, 0, 0], [4096, 0, 1], [2048, 1, 2], [8192, 0, 0], [300, 1, 1]]) {
    const C = ctfs[ctf] ? allocWrite(Float64Array, ctfs[ctf]) : null, params = (f) => Float64Array.of(10, 19500, 44100, 6, f, taps, simple);
    P.view().set(params(1));
    ex.eq_basis(A.ptr, P.ptr, adj.ptr, C ? C.ptr : 0);
    ex.eq_part(1, T.ptr, 600);
    for (const f of [0.05, 0.6, 1]) {
      ex.eq_factor(f);
      const size = ex.eq_combine(), got = new Float32Array(ex.memory.buffer, ex.eq_ptr(), size).slice();
      P.view().set(params(f));
      const n = ex.eq_design(A.ptr, P.ptr, adj.ptr, C ? C.ptr : 0, T.ptr, 600, 0);
      check(`eq_factor ${f} (${taps}/${simple}/ctf${ctf})`, got, Float64Array.from(new Float32Array(ex.memory.buffer, ex.eq_ptr(), n)), -120);
    }
    if (C) free(C);
  }
  // A changed part must not leave another's or its own old spectrum in use.
  const combined = () => { const n = ex.eq_combine(); return new Float32Array(ex.memory.buffer, ex.eq_ptr(), n).slice(); };
  ex.eq_part(2, T.ptr, 500);
  combined();
  ex.eq_part(1, T.ptr, 550);
  const edited = combined();
  ex.eq_factor(1); ex.eq_part(1, T.ptr, 550); ex.eq_part(2, T.ptr, 500);
  if (!sameBits(edited, combined())) throw Error("stale EQ part");
  ex.engine_release_inputs();
  for (const x of [A, T, P, adj]) free(x);
}

// ---------- Resample ----------
{
  const x = new Float32Array(512); for (let i = 0; i < x.length; i++) x[i] = rnd() * Math.exp(-i / 120);
  const { up, down, halfLen, taps } = resampleDesignRef(48000, 44100);
  const A = allocWrite(Float32Array, x); const T = allocWrite(Float32Array, Float32Array.from(taps));
  const est = Math.floor(x.length * up / down) + 2; const O = allocOut(Float32Array, est);
  const nOut = ex.resample_poly(A.ptr, x.length, T.ptr, taps.length, up, down, halfLen, O.ptr, est);
  const got = O.read().slice(0, nOut); free(A); free(T); free(O);
  const ref = resamplePolyRef(Float64Array.from(x), 48000, 44100);
  if (got.length !== ref.length) { console.log(`FAIL resample_poly length ${got.length} vs ${ref.length}`); failures++; }
  else check("resample_poly 48k->44.1k", got, ref, -85);
}

// The fused pair against JS scaling followed by two independent WASM
// resamples, including boundaries, signed zeros and all phases.
for (const rate of [44100, 48000, 96000]) {
  const { up, down, halfLen, taps } = resampleDesignRef(44100, rate);
  const T = allocWrite(Float32Array, Float32Array.from(taps));
  for (const n of [1, 10, 11, 128, 512, 24310]) {
    const gain = Math.pow(10, -3.7 / 20) / 1.4152687788009644;
    const frames = Math.round(n * up / down);
    const x = [0, 1].map(c => Float32Array.from({ length: n }, (_, i) =>
      i % 23 === 22 ? -0 : Math.sin(i * 0.572 + c + 1) / (1 + i * 0.1)));
    const [L, R] = x.map(ch => allocWrite(Float32Array, ch));
    const P = allocOut(Float32Array, 2 * frames), O = allocOut(Float32Array, frames);
    ex.engine_export_pair(L.ptr, R.ptr, n, gain, T.ptr, up, down, P.ptr, frames);
    for (let c = 0; c < 2; ++c) {
      const scaled = x[c].map(v => v * gain);
      const A = allocWrite(Float32Array, scaled);
      ex.resample_poly(A.ptr, n, T.ptr, taps.length, up, down, halfLen, O.ptr, frames);
      const ref = up === down ? scaled : O.read();
      const got = P.read().subarray(c * frames, (c + 1) * frames);
      if (up === down) { if (!sameBits(got, ref)) throw Error(`export pair mismatch ${n}/${c}`); }
      else check(`export pair ${rate}/${n}/${c}`, got.slice(), Float64Array.from(ref), -120);
      free(A);
    }
    [L, R, P, O].forEach(free);
  }
  free(T);
}

// ---------- Spectra ----------
{
  const L = 20000, fs = 44100;
  const grid = new Float64Array(1024); for (let i = 0; i < 1024; i++) grid[i] = 20 * Math.pow(1000, i / 1023);
  const chs = [];
  for (let c = 0; c < 4; c++) { const ch = new Float32Array(L); for (let i = 0; i < L; i++) ch[i] = rnd() * Math.exp(-i / 3000) * (c === 0 ? 1 : 0.5); chs.push(ch); }
  const nfft = nextPowerOf2(Math.max(2 * L, 65536));
  const allocs = chs.map(ch => allocWrite(Float32Array, ch));
  const G = allocWrite(Float64Array, grid);
  const O = allocOut(Float32Array, 4 * 3 * 1024);
  ex.analyze_spectra(allocs[0].ptr, allocs[1].ptr, allocs[2].ptr, allocs[3].ptr, L, nfft, fs, G.ptr, 1024, O.ptr);
  const got = O.read().slice();
  allocs.forEach(free); free(G); free(O);
  for (let c = 0; c < 4; c++) {
    const re = Float64Array.from(chs[c]); const im = new Float64Array(nfft); const reP = new Float64Array(nfft); reP.set(re);
    computeRadix2FFT(reP, im);
    const ref = mapToLogGridRef(reP, im, nfft, fs, grid);
    const base = c * 3 * 1024;
    check(`spectra ch${c} magSq`, got.subarray(base + 2048, base + 3072), ref.magSq, -85);
    check(`spectra ch${c} re`, got.subarray(base, base + 1024), ref.re, -85);
  }
}

// ---------- LUFS ----------
{
  for (const [fs, secs] of [[44100, 3], [48000, 2], [44100, 0.2]]) {
    const n = Math.floor(fs * secs);
    const L = new Float32Array(n); const R = new Float32Array(n);
    for (let i = 0; i < n; i++) { L[i] = rnd() * 0.4 * Math.exp(-i / (n * 2)); R[i] = rnd() * 0.3; }
    const { s1, s2 } = computeItuRef(fs);
    const cf = new Float64Array([s1.b0, s1.b1, s1.b2, s1.a1, s1.a2, s2.b0, s2.b1, s2.b2, s2.a1, s2.a2]);
    const A = allocWrite(Float32Array, L); const B = allocWrite(Float32Array, R); const C = allocWrite(Float64Array, cf);
    const got = ex.lufs(A.ptr, B.ptr, n, fs, C.ptr);
    free(A); free(B); free(C);
    const ref = lufsRef(L, R, fs);
    const ok = Math.abs(got - ref) < 0.05;
    console.log(`${ok ? "PASS" : "FAIL"} lufs fs=${fs} len=${n}: wasm ${got.toFixed(4)} ref ${ref.toFixed(4)} diff ${Math.abs(got - ref).toFixed(5)} LU`);
    if (!ok) failures++;
  }
}

// ---------- HRIR grid (grid.rs) ----------
const passed = (ok, name) => { console.log(`${ok ? "PASS" : "FAIL"} ${name}`); if (!ok) failures++; };
{
  ex.init();
  const nMeas = 300, irLen = 128;
  const positions = new Float32Array(nMeas * 3);
  for (let i = 0; i < nMeas; i++) { positions[i * 3] = rnd() * 360 - 180; positions[i * 3 + 1] = rnd() * 140 - 70; positions[i * 3 + 2] = 1; }
  positions.set(positions.subarray(30, 33), 60); // a duplicate: the first one wins
  const P = allocWrite(Float32Array, positions), N = allocOut(Int32Array, 1800);
  const bruteNearest = (fix) => Int32Array.from({ length: 1800 }, (_, i) => {
    const [tAz, tEl] = fix((i % 72) * 5, Math.floor(i / 72) * 5 - 60);
    let best = 0, bd = Infinity;
    for (let m = 0; m < nMeas; m++) {
      const a = Math.fround(positions[m * 3] - tAz), e = Math.fround(positions[m * 3 + 1] - tEl);
      const d = Math.fround(Math.fround(e * e) + Math.fround(a * a));
      if (d < bd) { bd = d; best = m; }
    }
    return best;
  });
  for (const [name, args, fix] of [["none", [0, 0, 0], (a, e) => [a, e]], ["left_start", [3, 0, 0], (a, e) => [(a + 90) % 360, e]], ["elevation offset", [8, 0, -5], (a, e) => [a, e - 5]]]) {
    ex.nearest_grid(P.ptr, nMeas, ...args, N.ptr);
    const got = N.read(Int32Array), ref = bruteNearest(fix);
    passed(ref.every((v, i) => v === got[i]), `nearest_grid (${name})`);
  }
  free(P); free(N);

  // Peak alignment: shift found on the low-passed response, applied to the raw one.
  const n = 40, lp = [{ b0: 0.3, b1: 0.4, b2: 0.1, a1: -0.9, a2: 0.2 }];
  const ir = new Float32Array(n * 2 * irLen);
  for (let i = 0; i < ir.length; i++) ir[i] = rnd() * Math.exp(-(i % irLen) / 25);
  const I = allocWrite(Float32Array, ir), L = allocWrite(Float64Array, new Float64Array([0.3, 0.4, 0.1, -0.9, 0.2]));
  let ptr = ex.pairs_load(I.ptr, ir.length, 2, irLen, irLen, L.ptr, 1, 0, 0, 0, 0, 0);
  free(I); free(L);
  const resident = () => new Float32Array(ex.memory.buffer, ptr, n * 512).slice();
  const refCells = new Float64Array(n * 512);
  for (let m = 0; m < n; m++) {
    const raw = [0, 1].map((c) => Float64Array.from(ir.subarray((m * 2 + c) * irLen, (m * 2 + c + 1) * irLen)));
    const peak = Math.min(...raw.map((x) => { const y = sosFilterRef(x, lp); return y.indexOf(Math.max(...y)); }));
    raw.forEach((x, c) => { for (let i = 0; i < irLen; i++) { const from = i - (58 - peak); if (from >= 0 && from < irLen) refCells[(m * 2 + c) * 256 + i] = x[from]; } });
  }
  check("pairs_load", resident(), refCells, -120);
  {
    const I = allocWrite(Float32Array, ir), L = allocWrite(Float64Array, new Float64Array([0.3, 0.4, 0.1, -0.9, 0.2])), O = allocOut(Float32Array, n * 512);
    ex.align_pairs(I.ptr, n, 2, irLen, irLen, L.ptr, 1, O.ptr);
    checkExact("align_pairs vs pairs_load", O.read(), resident());
    free(I); free(L); free(O);
  }

  // One room pair in a single call vs the separate full-length stages.
  for (const [name, nfft, len, fadeStart, fadeLen, fb] of [["early fade", 65536, 58275, 20947, 3999, 1], ["late fade", 65536, 65536, 58982, 6554, 1], ["causal", 65536, 40000, 58982, 6554, 0], ["131072", 131072, 110000, 117964, 13108, 1]]) {
    const sos = [0.541, 1.306].flatMap((q) => { const K = Math.tan(Math.PI * 105 / 44100), m = 1 / (1 + K / q + K * K); return [m, -2 * m, m, 2 * (K * K - 1) * m, (1 - K / q + K * K) * m]; });
    const src = new Float32Array(2 * nfft);
    for (let c = 0; c < 2; c++) for (let i = 0; i < len; i++) src[c * nfft + i] = rnd() * Math.exp(-i / 8000);
    const fade = Float64Array.from({ length: fadeLen }, (_, i) => 0.5 + 0.5 * Math.cos(Math.PI * (i + 1) / (fadeLen + 1)));
    const win = new Float64Array(nfft).fill(1, 0, fadeStart);
    win.set(fade, fadeStart);
    const A = allocWrite(Float32Array, src), B = allocWrite(Float32Array, src), S = allocWrite(Float64Array, Float64Array.from(sos));
    const W = allocWrite(Float64Array, win), F = allocWrite(Float64Array, fade), OA = allocOut(Float64Array, 2), OB = allocOut(Float64Array, 3);
    const XA = allocOut(Float32Array, 4 * 32769), XB = allocOut(Float32Array, 4 * 32769), D = allocOut(Float32Array, nfft);
    ex.normalize_band_db_sum(A.ptr, 2, nfft, 10000, nfft, 44100, 600, 1400, OA.ptr);
    for (let c = 0; c < 2; c++) ex.fade_delay_inplace(A.ptr + c * nfft * 4, nfft, W.ptr, nfft, 22);
    const dry = new Float32Array(ex.memory.buffer, A.ptr, nfft).slice();
    ex.room_filter(A.ptr, nfft, S.ptr, 2, fb, XA.ptr);
    ex.room_pair(B.ptr, nfft, len, F.ptr, fadeLen, fadeStart, 22, S.ptr, 2, fb, XB.ptr, D.ptr, OB.ptr);
    const all = (a) => new Float32Array(ex.memory.buffer, a.ptr, 2 * nfft).slice();
    check(`room_pair ${name}: samples`, all(B), all(A), -140);
    check(`room_pair ${name}: spectra`, XB.read().slice(), XA.read().slice(), -130);
    checkExact(`room_pair ${name}: unfiltered left ear`, D.read(), dry);
    check(`room_pair ${name}: level sums`, OB.read().slice(0, 2), OA.read().slice(), -200);
    for (const a of [A, B, S, W, F, OA, OB, XA, XB, D]) free(a);
  }

  const weight = Int32Array.from({ length: n }, (_, i) => 1 + (i % 3));
  const W = allocWrite(Int32Array, weight), O = allocOut(Float32Array, 32769);
  ex.pairs_db_sum(W.ptr, n, O.ptr);
  const refSum = new Float64Array(32769);
  for (let c = 0; c < 2 * n; c++) rfftMagRef(refCells.subarray(c * 256, c * 256 + 256), 65536).forEach((v, b) => { refSum[b] += weight[c >> 1] * 20 * Math.log10(Math.max(v, 1e-12)); });
  check("pairs_db_sum (dB)", O.read().slice(), refSum, -110);
  free(W); free(O);

  const fir = Float32Array.from({ length: 256 }, (_, i) => rnd() * Math.exp(-i / 40) * 0.05);
  const hp = [{ b0: 0.98, b1: -1.96, b2: 0.98, a1: -1.95, a2: 0.96 }];
  const F = allocWrite(Float32Array, fir), H = allocWrite(Float64Array, new Float64Array([0.98, -1.96, 0.98, -1.95, 0.96]));
  ptr = ex.pairs_finish(F.ptr, 256, H.ptr, 1, 0);
  free(F); free(H);
  const plan = convolveFftPlanRef(Float64Array.from(fir), 512);
  const refDone = new Float64Array(n * 512);
  for (let c = 0; c < 2 * n; c++) refDone.set(sosFilterRef(convolveFftPlannedRef(refCells.subarray(c * 256, c * 256 + 256), plan).slice(0, 256), hp), c * 256);
  check("pairs_finish", resident(), refDone, -100);

  // Correction EQ in dB vs the magnitude-domain reference.
  const avgDb = Float64Array.from({ length: 32769 }, (_, k) => -20 + 6 * Math.sin(Math.log(k + 20) * 3) - k / 4000 + rnd() * 0.5);
  const adj = Float64Array.from({ length: 32769 }, (_, k) => 1 + 0.3 * Math.sin(k / 3000));
  const toDb = (m) => Float64Array.from(m, (v) => 20 * Math.log10(Math.max(v, 1e-12)));
  for (const [name, corr] of [["", null], [" with sparse correction", adj]]) {
    const A = allocWrite(Float64Array, avgDb), J = allocWrite(Float64Array, adj);
    const FO = allocOut(Float32Array, 256), CO = allocOut(Float64Array, 2 * 32769), DO = allocOut(Float64Array, 32769);
    ex.grid_eq(A.ptr, corr ? J.ptr : 0, FO.ptr, CO.ptr);
    const mag = avgDb.map((v, k) => Math.pow(10, v / 20) * (corr ? corr[k] : 1));
    const leveled = smoothOctaveAshRef(smoothOctaveAshRef(levelEndsRef(mag, 120, 18500, 65536, 44100, 0), 12), 6);
    check(`grid_eq${name}`, FO.read().slice(), buildMinPhaseRef(leveled.map((v) => 1 / v), 65536, 1024).slice(0, 256), -100);
    check(`grid_eq leveled curve${name} (dB)`, CO.read().slice(32769), toDb(leveled), -110);
    ex.min_phase_db(CO.ptr, 6, 4096, DO.ptr);
    const plain = buildMinPhaseRef(smoothOctaveAshRef(mag, 6), 65536, 4096);
    check(`min_phase_db${name}`, DO.read().slice(), toDb(rfftMagRef(plain, 65536)), -100);
    [A, J, FO, CO, DO].forEach(free);
  }
}

// ---------- Synthesis engine (engine.rs, cells.rs) ----------
{
  const nfft = 65536, crop = 3000, dirs = [[12, 6], [12, 66], [3, 0], [20, 41], [12, 5]];
  const sosRef = (cutoff, order, high) => {
    const p = allocOut(Float64Array, 40), n = ex.butterworth_sos(cutoff, 44100, order, high, p.ptr);
    const flat = p.read().slice(0, n * 5); free(p);
    return { flat, sections: Array.from({ length: n }, (_, i) => ({ b0: flat[i * 5], b1: flat[i * 5 + 1], b2: flat[i * 5 + 2], a1: flat[i * 5 + 3], a2: flat[i * 5 + 4] })) };
  };
  const grid = new Float32Array(3600 * 256), group = Uint8Array.from({ length: 72 }, (_, a) => (a < 36 ? 0 : 1));
  for (let i = 0; i < grid.length; i++) grid[i] = (rnd() - 0.5) * Math.exp(-(i % 256) / 30);
  const room = new Float32Array(4 * nfft);
  for (let i = 0; i < room.length; i++) room[i] = i % nfft < 9000 ? 0.1 * (rnd() - 0.5) * Math.exp(-(i % nfft) / 2500) : 0;
  const sub = new Float32Array(2 * nfft);
  for (let i = 0; i < 6000; i++) sub[i] = sub[nfft + i] = Math.sin(i * 0.01) * Math.exp(-i / 1200);
  const fade = new Float64Array(nfft).fill(1), eq = Float32Array.from({ length: 700 }, (_, i) => (rnd() - 0.5) * Math.exp(-i / 40));
  const biquad = [0.9, 0.1, 0.0, -0.2, 0.05];
  const held = (Type, arr) => allocWrite(Type, arr);
  const G = held(Uint8Array, group), D = held(Int32Array, Int32Array.from(dirs.flat())), FA = held(Float64Array, fade), SU = held(Float32Array, sub);
  const EQ = held(Float32Array, eq), LG = held(Float64Array, new Float64Array(biquad)), OUT = allocOut(Float64Array, 2);
  const all = held(Int32Array, Int32Array.from({ length: 3600 }, (_, i) => (i & 1 ? (i >> 1) % 72 : Math.floor((i >> 1) / 72))));
  for (const [name, order, fb, mirror] of [["zero-phase", 4, 1, 0], ["causal, odd order", 5, 0, 0], ["mirrored", 4, 1, 1], ["no sub", 0, 0, 0]]) {
    const lp = order ? sosRef(100, order, 0) : { flat: [], sections: [] }, hp = order ? sosRef(100, order, 1) : { flat: [], sections: [] };
    let p = ex.engine_grid_ptr();
    new Float32Array(ex.memory.buffer, p, grid.length).set(grid);
    p = ex.engine_room_ptr(2, nfft, G.ptr, 0.5);
    new Float32Array(ex.memory.buffer, p, room.length).set(room);
    new Float32Array(ex.memory.buffer, ex.engine_sample_ptr(), nfft).set(room.subarray(0, nfft).map((v) => v * 0.5));
    const S = held(Float64Array, Float64Array.from([...lp.flat, ...lp.flat, ...hp.flat])), ns = lp.sections.length;
    const prepare = (defer) => ex.engine_prepare(-1.5, mirror, order ? SU.ptr : 0, FA.ptr, S.ptr,
      ns, ns, ns, fb, 100, -90, 1 << 12, OUT.ptr, defer);
    prepare(0);
    const [expectedLevel, expectedCrop] = OUT.read();
    prepare(1);
    if (OUT.read()[0] !== expectedLevel || ex.engine_finish_base(expectedLevel, -90) !== expectedCrop) {
      throw new Error(`deferred room preparation changed level/crop: ${name}`);
    }
    free(S);
    const level = OUT.read()[0];
    const subOut = order ? new Float32Array(ex.memory.buffer, ex.engine_ptr(2), 2 * nfft).slice() : new Float32Array(2 * nfft);
    const cellOf = (ei, az, ear) => {
      const [a, e] = mirror && az <= 36 ? (az % 36 === 0 ? [az, 1] : [72 - az, 1 - ear]) : [az, ear];
      return grid.subarray(((ei * 72 + a) * 2 + e) * 256, ((ei * 72 + a) * 2 + e) * 256 + 256);
    };
    // One direction and ear before the EQ, in double precision.
    const input = (ei, az, ear) => {
      const cell = new Float64Array(nfft);
      cellOf(ei, az, ear).forEach((v, i) => { cell[i] = (v * -1.5) / level; });
      const x = !order ? cell : fb ? sosFiltfiltRef(cell, hp.sections) : sosFilterRef(cell, hp.sections);
      const base = (group[az] * 2 + ear) * nfft;
      return Float64Array.from(x, (v, i) => v + (room[base + i] * 0.5) / level + subOut[ear * nfft + i]);
    };
    // Level: mean magnitude of the reference direction over 50-180 Hz.
    const ref = new Float64Array(nfft);
    for (let i = 0; i < nfft; i++) ref[i] = room[i] * 0.5 - 1.5 * (i < 256 ? cellOf(12, 6, 0)[i] : 0);
    const b0 = Math.trunc((50 * nfft) / 44100), b1 = Math.trunc((180 * nfft) / 44100);
    const refLevel = rfftMagRef(ref, nfft).slice(b0, b1).reduce((a, b) => a + b, 0) / (b1 - b0);
    passed(Math.abs(level / refLevel - 1) < 1e-6, `engine_prepare level (${name})`);

    // The parts that direct gains are mixed from, and their weights, must give
    // what engine_prepare made of this gain.
    {
      const gain = allocWrite(Float64Array, Float64Array.of(-1.5)), row = allocOut(Float64Array, 4), at = allocOut(Float64Array, 2);
      ex.engine_sub_places(at.ptr, 0);
      ex.engine_gains(gain.ptr, 1, -90, row.ptr);
      const [, shift, pol, unknown] = row.read();
      new Float64Array(ex.memory.buffer, at.ptr, 2).set([shift, pol]);
      ex.engine_sub_places(at.ptr, 1);
      ex.engine_gains(gain.ptr, 1, -90, row.ptr);
      const [lvl, , , cropAt] = row.read();
      passed(unknown === -1 && Math.abs(lvl / level - 1) < 1e-12 && cropAt === expectedCrop, `engine_gains (${name}): crop ${cropAt} vs ${expectedCrop}`);
      const parts = allocOut(Float32Array, 12 * crop);
      ex.engine_parts(D.ptr, crop, 1, parts.ptr);
      const p = parts.read().slice(), [ei, az] = dirs[0];
      ex.engine_render_input(ei, az, 1, crop);
      const whole = Float64Array.from(new Float32Array(ex.memory.buffer, ex.engine_out_ptr(), crop));
      const mix = whole.map((_, i) => (p[crop + i] * -1.5) / level + (p[5 * crop + i] * 0.5) / level + p[9 * crop + i]);
      check(`engine_parts (${name})`, Float32Array.from(mix), whole, -120);
      [gain, row, at, parts].forEach(free);
    }

    const setEq = (taps) => { ex.eq_part(0, EQ.ptr, taps); return ex.eq_combine(); };
    setEq(eq.length);
    const plan = convolveFftPlanRef(Float64Array.from(eq), 8192);
    const inputs = dirs.flatMap(([ei, az]) => [input(ei, az, 0), input(ei, az, 1)]);
    const firLen = ex.engine_render_input(12, 6, 0, crop);
    passed(firLen === eq.length, `worker FIR length (${name})`);
    check(`worker input (${name})`, new Float32Array(ex.memory.buffer, ex.engine_out_ptr(), crop).slice(),
      inputs[0].subarray(0, crop), -100);
    const refOut = inputs.flatMap((x) => {
      const y = new Float32Array(crop);
      applyBiquadRef(convolveFftPlannedRef(x.subarray(0, crop), plan).subarray(0, crop), y, { b0: 0.9, b1: 0.1, b2: 0, a1: -0.2, a2: 0.05 });
      return [...y];
    });
    ex.engine_render(D.ptr, dirs.length, crop, LG.ptr, 5);
    check(`engine_render (${name})`, new Float32Array(ex.memory.buffer, ex.engine_out_ptr(), refOut.length).slice(), refOut, -100);
    // Two directions use saved spectra in blocks, three one long transform.
    // Include a filter edit, changed crop and directions, and block counts
    // from one up. The shared jobs must reproduce the first bit for bit.
    for (const [len, taps, offset] of [[crop, 700, 0], [crop, 600, 0], [crop-1, 600, 8],
                                      [36000, 700, 0], [60000, 600, 0], [crop, 700, 0]]) {
      setEq(taps);
      const read = (count, lg = 5) => {
        const peak = ex.engine_render(D.ptr + offset, count, len, LG.ptr, lg, 0);
        const ptr = ex.engine_out_ptr();
        if (new Float32Array(ex.memory.buffer, ptr, count * 2 * len).reduce((m, v) => Math.max(m, Math.abs(v)), 0) !== peak) throw Error("worker floor mismatch");
        return new Float32Array(ex.memory.buffer, ptr, 4 * len).slice();
      };
      const cached = read(2);
      check(`blocks ${name}/${len}/${taps}`, cached, Float64Array.from(read(3)), -120);
      ex.engine_release_inputs();
      if (!sameBits(cached, read(2))) throw Error(`input reuse mismatch ${name}/${len}/${taps}`);
      const plain = read(2, 0), B = allocOut(Int32Array, 4), J = allocOut(Float32Array, len);
      ex.engine_render_begin(D.ptr + offset, len, B.ptr);
      const [n, lead, hop, count] = B.read();
      for (let job = 0; job < 4 * count; job++) {
        const from = (job % count) * hop, part = Math.min(hop, len - from), at = Math.floor(job / count) * len + from;
        ex.convolve_spectra(ex.engine_inputs_ptr() + job * (4 * n + 8), ex.engine_eq_spectrum_ptr(), n, lead, J.ptr, part);
        if (!sameBits(J.read().subarray(0, part), plain.subarray(at, at + part))) throw Error(`render job mismatch ${name}/${len}/${job}`);
      }
      // Inputs transformed block by block, as the shared jobs do ahead of the EQ.
      const V = allocOut(Int32Array, 6);
      ex.engine_inputs_begin(D.ptr + offset, len, taps, V.ptr);
      const [tn, thop, tcount, per, src, dst] = V.read();
      for (let job = 0; job < 4 * tcount; job++) {
        const start = (job % tcount) * thop;
        ex.transform_block(src + 4 * (Math.floor(job / tcount) * per + start), Math.min(tn, per - start), tn, dst + job * (4 * tn + 8));
      }
      ex.engine_inputs_end(1);
      if (ex.engine_inputs_ptr() !== dst || !sameBits(plain, read(2, 0))) throw Error(`staged input mismatch ${name}/${len}/${taps}`);
      if (ex.engine_inputs_ptr() !== dst) throw Error("staged inputs were not used");
      free(V);
      const [ei, az] = dirs[offset / 8], E = allocWrite(Float32Array, eq.slice(0, taps));
      ex.engine_render_input(ei, az, 0, len);
      const X = allocWrite(Float32Array, new Float32Array(ex.memory.buffer, ex.engine_out_ptr(), len).slice());
      ex.render_channel(X.ptr, len, E.ptr, taps, J.ptr);
      if (!sameBits(J.read(), plain.subarray(0, len))) throw Error(`worker channel mismatch ${name}/${len}/${taps}`);
      [B, J, E, X].forEach(free);
    }
    // The scan must find the peak of rendering every direction.
    const brute = ex.engine_render(all.ptr, 1800, crop, LG.ptr, 5), scan = ex.engine_peak(all.ptr, 1800, crop, LG.ptr, 5, 0);
    passed(Math.abs(scan / brute - 1) < 2e-6, `engine_peak (${name}): ${scan} vs ${brute}`);
    const limit = ex.engine_replay_floor();
    for (const seed of [Math.fround(limit / 2), Math.fround(limit * (1 - 2 ** -23))]) {
      if (!(seed > 0 && seed <= limit) || ex.engine_peak(all.ptr, 1800, crop, LG.ptr, 5, seed) !== scan)
        throw Error(`peak replay mismatch ${name}/${seed}/${limit}`);
    }

    // Calibration sum over the same directions.
    const nb = ex.engine_modes(0), stride = 256 + nb;
    if (nb === 4) {
      const matrix = allocOut(Float32Array, 256 * stride);
      ex.engine_cell_matrix(matrix.ptr);
      const m = matrix.read(), actual = new Float32Array(stride);
      const x = cellOf(12, 6, 0);
      for (let k = 0; k < x.length; k++) for (let j = 0; j < stride; j++) actual[j] += x[k] * m[k * stride + j];
      const offset = (12 * 72 + 6) * 2 * stride * 4;
      check(`calibration matrix (${name})`, actual, new Float32Array(ex.memory.buffer, ex.engine_ptr(0) + offset, stride), -80);
      free(matrix);
    }
    const cells = new Float32Array(ex.memory.buffer, ex.engine_ptr(0), 3600 * stride);
    const picked = Float32Array.from(dirs.flatMap(([ei, az]) => [...cells.subarray((ei * 72 + az) * 2 * stride, (ei * 72 + az + 1) * 2 * stride)]));
    const bases = new Float32Array(ex.memory.buffer, ex.engine_ptr(1), 4 * nfft).slice();
    const C = held(Float32Array, picked), CH = held(Int32Array, Int32Array.from(dirs.flatMap(([, az]) => [group[az] * 2, group[az] * 2 + 1])));
    const B = held(Float32Array, bases), HP = held(Float64Array, Float64Array.from([...hp.flat, 0])), DB = allocOut(Float32Array, 32769);
    ex.df_sum(C.ptr, picked.length, ex.engine_scale(), CH.ptr, dirs.length * 2, B.ptr, 4, HP.ptr, hp.sections.length, fb, DB.ptr);
    const refDb = new Float64Array(32769);
    for (const x of inputs) rfftMagRef(x, nfft).forEach((v, b) => { refDb[b] += 20 * Math.log10(Math.max(v, 1e-12)); });
    check(`df_sum (${name}, dB)`, DB.read().slice(), refDb, -100);
    [C, CH, B, HP, DB].forEach(free);
  }
  [G, D, FA, SU, EQ, LG, OUT, all].forEach(free);
}

// ---------- Resident session ----------
{
  // gaussian chunk via resident smooth
  const smData = new Float32Array(4096); for (let i = 0; i < smData.length; i++) smData[i] = Math.sin(i * 0.02) + rnd() * 0.1;
  const SMA = allocWrite(Float32Array, smData);
  ex.set_smooth(SMA.ptr, smData.length); free(SMA);
  const sigmaS = 11.3;
  const { kernel: kernS } = gaussianKernelExtRef(Float64Array.from(smData), sigmaS);
  const KS = allocWrite(Float32Array, Float32Array.from(kernS));
  const GO = allocOut(Float32Array, 512);
  ex.gaussian_chunk(KS.ptr, kernS.length, 1000, 1512, GO.ptr);
  const gotSm = GO.read().slice(); free(KS); free(GO);
  const refSm = gaussianSmoothRef(Float64Array.from(smData), sigmaS).subarray(1000, 1512);
  check("session gaussian_chunk", gotSm, refSm, -90);

  // CTF reference dB sums (sparse-adjustment reference matrix)
  {
    const nDirs = 12, nChC = 2, nSampC = 256;
    const refData = new Float32Array(nDirs * nChC * nSampC);
    for (let i = 0; i < refData.length; i++) refData[i] = rnd() * Math.exp(-(i % nSampC) / 40);
    const RA = allocWrite(Float32Array, refData);
    ex.set_ctf_ref(RA.ptr, refData.length, nChC, nSampC);
    free(RA);
    const dirsC = new Int32Array([1, 5, 9]);
    const DA = allocWrite(Int32Array, dirsC);
    const CO = allocOut(Float32Array, 32769);
    ex.ctf_db_sum_dirs(DA.ptr, dirsC.length, CO.ptr);
    const gotC = CO.read().slice(); free(DA); free(CO);
    const refSum = new Float64Array(32769);
    for (const d of dirsC) for (let ch = 0; ch < nChC; ch++) {
      const seg = Float64Array.from(refData.subarray((d * nChC + ch) * nSampC, (d * nChC + ch) * nSampC + nSampC));
      const mag = rfftMagRef(seg, 65536);
      for (let b = 0; b < 32769; b++) refSum[b] += 20 * Math.log10(Math.max(mag[b], 1e-12));
    }
    check("session ctf_db_sum_dirs", gotC, refSum, -80);
  }
}

// ---------- analyzer kernels (js/dsp-utilities.js evaluators, js/brir-fft-and-parsers.js prep/telemetry) ----------
{
  const GN = 1024, FS = 48000;
  const freqGrid = new Float64Array(GN);
  for (let i = 0; i < GN; i++) freqGrid[i] = 20.0 * Math.pow(1000.0, i / (GN - 1));
  const jsRound = (x) => Math.floor(x + 0.5);
  function evalBiquadMagSq(c, cosW, sinW, cos2W, sin2W) {
    const numRe = c.b0 + c.b1 * cosW + c.b2 * cos2W;
    const numIm = -(c.b1 * sinW + c.b2 * sin2W);
    const denRe = 1.0 + c.a1 * cosW + c.a2 * cos2W;
    const denIm = -(c.a1 * sinW + c.a2 * sin2W);
    return (numRe * numRe + numIm * numIm) / Math.max(1e-30, denRe * denRe + denIm * denIm);
  }
  const INV_LN10 = 1.0 / Math.LN10;
  const fastLog10 = (x) => Math.log(x) * INV_LN10;
  // RBJ peaking coeffs (js/dsp-utilities.js computeBiquadCoeffs, pk branch)
  function pkCoeffs(f0, gainDb, q) {
    const w0 = (2 * Math.PI * f0) / FS, cosW0 = Math.cos(w0), alpha = Math.sin(w0) / (2 * q), A = Math.pow(10, gainDb / 40);
    const b0 = 1 + alpha * A, b1 = -2 * cosW0, b2 = 1 - alpha * A, a0 = 1 + alpha / A, a1 = -2 * cosW0, a2 = 1 - alpha / A;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }
  const c5 = [0.83, -1.21, 0.44, -1.05, 0.31];
  const cObj = { b0: c5[0], b1: c5[1], b2: c5[2], a1: c5[3], a2: c5[4] };
  const trig = { cosW: new Float64Array(GN), sinW: new Float64Array(GN), cos2W: new Float64Array(GN), sin2W: new Float64Array(GN) };
  for (let i = 0; i < GN; i++) { const w = (2 * Math.PI * freqGrid[i]) / FS; trig.cosW[i] = Math.cos(w); trig.sinW[i] = Math.sin(w); trig.cos2W[i] = Math.cos(2 * w); trig.sin2W[i] = Math.sin(2 * w); }
  const refTrig = new Float64Array(GN);
  for (let i = 0; i < GN; i++) refTrig[i] = 10.0 * fastLog10(Math.max(1e-30, evalBiquadMagSq(cObj, trig.cosW[i], trig.sinW[i], trig.cos2W[i], trig.sin2W[i])));
  if (typeof ex.eval_biquad_grid_db !== "function") { console.log("FAIL analyzer exports missing"); failures++; }
  else {
    const cA = allocWrite(Float64Array, Float64Array.from(c5));
    const tA = [trig.cosW, trig.sinW, trig.cos2W, trig.sin2W].map((a) => allocWrite(Float64Array, a));
    const oA = allocOut(Float64Array, GN);
    ex.eval_biquad_grid_db(cA.ptr, tA[0].ptr, tA[1].ptr, tA[2].ptr, tA[3].ptr, GN, oA.ptr, 0);
    check("eval_biquad_grid_db (trig)", oA.read().slice(), refTrig, -100);
    // accumulate mode: preset out with refTrig, one more pass must double it
    new Float64Array(ex.memory.buffer, oA.ptr, GN).set(refTrig);
    ex.eval_biquad_grid_db(cA.ptr, tA[0].ptr, tA[1].ptr, tA[2].ptr, tA[3].ptr, GN, oA.ptr, 1);
    check("eval_biquad_grid_db accumulate", oA.read().slice(), Float64Array.from(refTrig, (v) => v * 2), -100);
    free(cA); tA.forEach(free); free(oA);
    // freqs variant (js/peq-workbench.js pattern, Math.cos(2w) oracle)
    const refF = new Float64Array(GN);
    for (let i = 0; i < GN; i++) { const w = (2 * Math.PI * freqGrid[i]) / FS; refF[i] = 10.0 * Math.log10(Math.max(1e-30, evalBiquadMagSq(pkCoeffs(1000, 6, 1.4), Math.cos(w), Math.sin(w), Math.cos(2 * w), Math.sin(2 * w)))); }
    const pk = pkCoeffs(1000, 6, 1.4);
    const pkArr = allocWrite(Float64Array, Float64Array.from([pk.b0, pk.b1, pk.b2, pk.a1, pk.a2]));
    const fA = allocWrite(Float64Array, freqGrid);
    const o2 = allocOut(Float64Array, GN);
    ex.eval_biquad_grid_db_freqs(pkArr.ptr, fA.ptr, FS, GN, o2.ptr, 0);
    check("eval_biquad_grid_db_freqs", o2.read().slice(), refF, -100);
    free(pkArr); free(fA); free(o2);
    // tilt cascade (js/dsp-utilities.js evalTiltEqGridDb)
    function firstOrderShelf(fc, gainDb) {
      const G = Math.pow(10, gainDb / 20), ks = Math.tan((Math.PI * fc) / FS) * Math.sqrt(G), a0 = ks + 1;
      return { b0: (ks + G) / a0, b1: (ks - G) / a0, a1: (ks - 1) / a0 };
    }
    function evalFirstDb(c, f) {
      const w = (2 * Math.PI * f) / FS, cosW = Math.cos(w), sinW = Math.sin(w);
      const numRe = c.b0 + c.b1 * cosW, numIm = -c.b1 * sinW, denRe = 1 + c.a1 * cosW, denIm = -c.a1 * sinW;
      return 10.0 * Math.log10(Math.max(1e-30, (numRe * numRe + numIm * numIm) / Math.max(1e-30, denRe * denRe + denIm * denIm)));
    }
    const shelfFreqs = [28, 79, 224, 632, 1789, 5060, 14310];
    const sl = 2.2, pivot = 800;
    const shelves = shelfFreqs.map((fc) => firstOrderShelf(fc, Math.max(-24, Math.min(24, 1.5 * sl))));
    let c1k = 0; for (const s of shelves) c1k += evalFirstDb(s, 1000);
    const trimDb = Math.max(-36, Math.min(36, sl * Math.log2(1000 / pivot) - c1k));
    const refTilt = new Float64Array(GN);
    for (let i = 0; i < GN; i++) { let db = trimDb; for (const s of shelves) db += evalFirstDb(s, freqGrid[i]); refTilt[i] = db; }
    const tCoeff = allocWrite(Float64Array, Float64Array.from(shelves.flatMap((s) => [s.b0, s.b1, s.a1])));
    const fA2 = allocWrite(Float64Array, freqGrid);
    const o3 = allocOut(Float64Array, GN);
    ex.eval_tilt_grid_db(tCoeff.ptr, 7, fA2.ptr, FS, trimDb, GN, o3.ptr);
    check("eval_tilt_grid_db", o3.read().slice(), refTilt, -100);
    free(tCoeff); free(fA2); free(o3);
    // crossfeed (js/dsp-utilities.js evalCrossfeedGridDb)
    const lv = -7.8, lf = 634;
    const xGain = Math.pow(10, lv / 20), K = Math.tan((Math.PI * lf) / FS), xb0 = K / (1 + K), xa1 = (K - 1) / (1 + K);
    const refXf = new Float64Array(GN);
    for (let i = 0; i < GN; i++) {
      const w = (2 * Math.PI * freqGrid[i]) / FS, cosW = Math.cos(w), sinW = Math.sin(w);
      const numSq = (xb0 + xb0 * cosW) ** 2 + (-xb0 * sinW) ** 2;
      const denSq = Math.max(1e-30, (1 + xa1 * cosW) ** 2 + (-xa1 * sinW) ** 2);
      refXf[i] = 10.0 * Math.log10(1.0 + xGain * xGain * (numSq / denSq));
    }
    const fA3 = allocWrite(Float64Array, freqGrid);
    const o4 = allocOut(Float64Array, GN);
    ex.eval_crossfeed_grid_db(xGain * xGain, xb0, xa1, fA3.ptr, FS, GN, o4.ptr);
    check("eval_crossfeed_grid_db", o4.read().slice(), refXf, -100);
    free(fA3); free(o4);
    // fit_eval_bands (js/main-corrections.js evaluateBands): RBJ design for
    // pk/ls/hs transcribed here; JS accumulation order is the oracle.
    function rbjCoeffs(typeCode, f0, gainDb, q) {
      const fc = Math.max(1.0, Math.min(FS * 0.495, f0 || 1000.0));
      const Q = Math.max(0.05, q || 0.70710678);
      const w0 = (2.0 * Math.PI * fc) / FS, cosW0 = Math.cos(w0), sinW0 = Math.sin(w0);
      const alpha = sinW0 / (2.0 * Q), A = Math.pow(10.0, (gainDb || 0.0) / 40.0);
      let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
      if (typeCode === 1) {
        const t = 2.0 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1.0) - (A - 1.0) * cosW0 + t); b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cosW0);
        b2 = A * ((A + 1.0) - (A - 1.0) * cosW0 - t);
        a0 = (A + 1.0) + (A - 1.0) * cosW0 + t; a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cosW0);
        a2 = (A + 1.0) + (A - 1.0) * cosW0 - t;
      } else if (typeCode === 2) {
        const t = 2.0 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1.0) + (A - 1.0) * cosW0 + t); b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cosW0);
        b2 = A * ((A + 1.0) + (A - 1.0) * cosW0 - t);
        a0 = (A + 1.0) - (A - 1.0) * cosW0 + t; a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cosW0);
        a2 = (A + 1.0) - (A - 1.0) * cosW0 - t;
      } else {
        b0 = 1.0 + alpha * A; b1 = -2.0 * cosW0; b2 = 1.0 - alpha * A;
        a0 = 1.0 + alpha / A; a1 = -2.0 * cosW0; a2 = 1.0 - alpha / A;
      }
      return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
    }
    function evaluateBandsRef(lockedAvg, bMid, weights, freqsSub, bands, is1kMask, useAnchor, n1k) {
      const n = freqsSub.length;
      const sumDsp = new Float64Array(n);
      const grid = new Float64Array(n);
      for (const band of bands) {
        const c = rbjCoeffs(band[3], band[0], band[1], band[2]);
        for (let k = 0; k < n; k++) {
          const w = (2.0 * Math.PI * freqsSub[k]) / FS;
          grid[k] = 10.0 * fastLog10(Math.max(1e-30, evalBiquadMagSq(c, Math.cos(w), Math.sin(w), Math.cos(2 * w), Math.sin(2 * w))));
        }
        for (let k = 0; k < n; k++) sumDsp[k] += grid[k];
      }
      let anchorShift = 0.0;
      if (useAnchor) {
        let s1k = 0.0;
        for (let k = 0; k < n; k++) if (is1kMask[k]) s1k += sumDsp[k];
        anchorShift = -s1k / n1k;
      }
      let loss = 0.0, outCount = 0, maxAbsErr = 0.0, maxErrIdx = 0, maxErrSigned = 0.0;
      for (let k = 0; k < n; k++) {
        const wt = weights[k];
        const y = lockedAvg[k] + sumDsp[k] + anchorShift;
        const midErr = bMid[k] - y;
        const absErr = Math.abs(midErr);
        if (absErr > 0.75 && freqsSub[k] <= 14000) outCount++;
        loss += wt * (midErr * midErr);
        const scoreErr = wt * absErr;
        if (scoreErr > maxAbsErr) { maxAbsErr = scoreErr; maxErrIdx = k; maxErrSigned = midErr; }
      }
      for (const band of bands) loss += 0.015 * band[1] * band[1];
      return { loss, outCount, maxErrIdx, maxErrSigned };
    }
    {
      const subIdx = [];
      for (let i = 0; i < GN; i += 8) subIdx.push(i);
      if (subIdx[subIdx.length - 1] !== GN - 1) subIdx.push(GN - 1);
      const nSub = subIdx.length;
      const freqsSub = Float64Array.from(subIdx, (i) => freqGrid[i]);
      const lockedAvg = new Float64Array(nSub), bMid = new Float64Array(nSub), weights = new Float64Array(nSub);
      const mask = new Int32Array(nSub);
      let n1k = 0;
      for (let k = 0; k < nSub; k++) {
        lockedAvg[k] = 2.5 * Math.sin(k * 0.35) + 1.2 * Math.cos(k * 0.11);
        bMid[k] = 1.8 * Math.sin(k * 0.29 + 0.4);
        const f = freqsSub[k];
        weights[k] = f <= 4000 ? 1.0 : f <= 12000 ? 0.65 : f <= 16000 ? 0.28 : 0.04;
        if (f >= 891.0 && f <= 1122.0) { mask[k] = 1; n1k++; }
      }
      const lA = allocWrite(Float64Array, lockedAvg), tA2 = allocWrite(Float64Array, bMid);
      const wA = allocWrite(Float64Array, weights), frA = allocWrite(Float64Array, freqsSub);
      const mA = allocWrite(Int32Array, mask);
      const oA2 = allocOut(Float64Array, 4);
      const bandCases = [
        ["anchor+5bands", true, [[120, 4.5, 1.1, 0], [400, -3, 0.9, 1], [1800, 2.5, 1.4, 0], [3200, -5, 1.0, 0], [6000, 3, 0.71, 2]]],
        ["noanchor+1band", false, [[1000, 6, 1.4, 0]]],
        ["anchor+0bands", true, []],
      ];
      for (const [cname, useAnchor, bands] of bandCases) {
        const ref = evaluateBandsRef(lockedAvg, bMid, weights, freqsSub, bands, mask, useAnchor, n1k);
        const flat = Float64Array.from(bands.flat());
        const bA = allocWrite(Float64Array, flat.length ? flat : new Float64Array(4));
        const okRet = ex.fit_eval_bands(lA.ptr, tA2.ptr, wA.ptr, frA.ptr, FS, nSub, bA.ptr, bands.length, useAnchor ? mA.ptr : 0, useAnchor ? 1 : 0, n1k, oA2.ptr);
        const out = oA2.read();
        const relLoss = Math.abs(out[0] - ref.loss) / Math.max(1e-30, Math.abs(ref.loss));
        const ok = okRet === 1 && relLoss < 1e-9 && out[1] === ref.outCount && out[2] === ref.maxErrIdx
          && Math.abs(out[3] - ref.maxErrSigned) <= 1e-9 * Math.max(1, Math.abs(ref.maxErrSigned));
        if (!ok) failures++;
        console.log(`${ok ? "PASS" : "FAIL"} fit_eval_bands ${cname}: relLoss=${relLoss.toExponential(2)} outCount=${out[1]}/${ref.outCount} maxErrIdx=${out[2]}/${ref.maxErrIdx} signedDiff=${Math.abs(out[3] - ref.maxErrSigned).toExponential(2)}`);
        free(bA);
      }
      free(lA); free(tA2); free(wA); free(frA); free(mA); free(oA2);
    }
    // design_biquad (all RBJ types) + first_order_shelf vs JS transcriptions
    function rbjCoeffsFull(type, f0, gainDb, q) {
      const fc = Math.max(1.0, Math.min(FS * 0.495, Number(f0) || 1000.0));
      const Q = Math.max(0.05, Number(q) || 0.70710678);
      const dBgain = Number(gainDb) || 0.0;
      const w0 = (2.0 * Math.PI * fc) / FS, cosW0 = Math.cos(w0), sinW0 = Math.sin(w0);
      const alpha = sinW0 / (2.0 * Q), A = Math.pow(10.0, dBgain / 40.0);
      let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
      const t = type;
      if (t === 0) { b0 = 1 + alpha * A; b1 = -2 * cosW0; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cosW0; a2 = 1 - alpha / A; }
      else if (t === 1) { const s = 2 * Math.sqrt(A) * alpha; b0 = A * ((A + 1) - (A - 1) * cosW0 + s); b1 = 2 * A * ((A - 1) - (A + 1) * cosW0); b2 = A * ((A + 1) - (A - 1) * cosW0 - s); a0 = (A + 1) + (A - 1) * cosW0 + s; a1 = -2 * ((A - 1) + (A + 1) * cosW0); a2 = (A + 1) + (A - 1) * cosW0 - s; }
      else if (t === 2) { const s = 2 * Math.sqrt(A) * alpha; b0 = A * ((A + 1) + (A - 1) * cosW0 + s); b1 = -2 * A * ((A - 1) + (A + 1) * cosW0); b2 = A * ((A + 1) + (A - 1) * cosW0 - s); a0 = (A + 1) - (A - 1) * cosW0 + s; a1 = 2 * ((A - 1) - (A + 1) * cosW0); a2 = (A + 1) - (A - 1) * cosW0 - s; }
      else if (t === 3) { b0 = (1 - cosW0) / 2; b1 = 1 - cosW0; b2 = (1 - cosW0) / 2; a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha; }
      else if (t === 4) { b0 = (1 + cosW0) / 2; b1 = -(1 + cosW0); b2 = (1 + cosW0) / 2; a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha; }
      else if (t === 5) { b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha; }
      else if (t === 6) { b0 = 1; b1 = -2 * cosW0; b2 = 1; a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha; }
      else if (t === 7) { b0 = 1 - alpha; b1 = -2 * cosW0; b2 = 1 + alpha; a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha; }
      return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
    }
    {
      const oA3 = allocOut(Float64Array, 5);
      let worst = 0;
      const cases = [];
      for (let tc = 0; tc < 8; tc++) cases.push([tc, 1000, 6, 1.1], [tc, 120, -4, 0.7], [tc, 8000, 3, 2.2]);
      cases.push([0, 0, 0, 0], [3, 99999, 0, 0.01], [6, 500, 0, 0]);
      for (const [tc, f0, g, q] of cases) {
        const ref = rbjCoeffsFull(tc, f0, g, q);
        ex.design_biquad(tc, f0, g, q, FS, oA3.ptr);
        const got = oA3.read().slice();
        for (let i = 0; i < 5; i++) worst = Math.max(worst, Math.abs(got[i] - ref[i]) / Math.max(1, Math.abs(ref[i])));
      }
      const okD = worst < 1e-12;
      if (!okD) failures++;
      console.log(`${okD ? "PASS" : "FAIL"} design_biquad all types: worst rel diff ${worst.toExponential(2)}`);
      free(oA3);
      const oS = allocOut(Float64Array, 3);
      let worstS = 0;
      for (const [fc, gdb] of [[28, 3.3], [1000, -6], [14310, 12], [0, 0], [99999, 4]]) {
        const cfc = Math.max(1.0, Math.min(FS * 0.49, fc || 1000.0));
        const G = Math.pow(10, (gdb || 0) / 20), ks = Math.tan(Math.PI * cfc / FS) * Math.sqrt(G), a0 = ks + 1;
        const ref = [(ks + G) / a0, (ks - G) / a0, (ks - 1) / a0];
        ex.first_order_shelf(fc, gdb, FS, oS.ptr);
        const got = oS.read().slice();
        for (let i = 0; i < 3; i++) worstS = Math.max(worstS, Math.abs(got[i] - ref[i]) / Math.max(1, Math.abs(ref[i])));
      }
      const okS = worstS < 1e-12;
      if (!okS) failures++;
      console.log(`${okS ? "PASS" : "FAIL"} first_order_shelf: worst rel diff ${worstS.toExponential(2)}`);
      free(oS);
    }
    // pchip_eval_batch vs JS createLogPchipInterpolator transcription
    function pchipRef(rawPoints, queries) {
      const sorted = [...rawPoints].filter((p) => isFinite(p.f) && p.f > 0 && isFinite(p.db)).sort((a, b) => a.f - b.f);
      if (sorted.length === 0) return queries.map(() => 0.0);
      if (sorted.length === 1) return queries.map(() => sorted[0].db);
      const pts = [];
      for (let i = 0; i < sorted.length; i++) {
        if (pts.length > 0 && Math.abs(Math.log(sorted[i].f) - Math.log(pts[pts.length - 1].f)) < 1e-7) pts[pts.length - 1].db = 0.5 * (pts[pts.length - 1].db + sorted[i].db);
        else pts.push({ f: sorted[i].f, db: sorted[i].db });
      }
      const n = pts.length;
      if (n === 1) return queries.map(() => pts[0].db);
      const x = pts.map((p) => Math.log(p.f)), y = pts.map((p) => p.db);
      const h = [], delta = [];
      for (let i = 0; i < n - 1; i++) { h[i] = x[i + 1] - x[i]; delta[i] = (y[i + 1] - y[i]) / h[i]; }
      const m = new Float64Array(n);
      m[0] = delta[0]; m[n - 1] = delta[n - 2];
      for (let i = 1; i < n - 1; i++) {
        if (delta[i - 1] * delta[i] <= 0) m[i] = 0;
        else { const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1]; m[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i]); }
      }
      return queries.map((freq) => {
        const lx = Math.log(Math.max(1e-3, freq));
        if (lx <= x[0]) return y[0];
        if (lx >= x[n - 1]) return y[n - 1];
        let lo = 0, hi = n - 1;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (x[mid] <= lx) lo = mid; else hi = mid; }
        const dx = h[lo], t = (lx - x[lo]) / dx, t2 = t * t, t3 = t2 * t;
        return (2 * t3 - 3 * t2 + 1) * y[lo] + (t3 - 2 * t2 + t) * dx * m[lo] + (-2 * t3 + 3 * t2) * y[lo + 1] + (t3 - t2) * dx * m[lo + 1];
      });
    }
    {
      const pts = [];
      for (let i = 0; i < 60; i++) pts.push({ f: 20 * Math.pow(1000, i / 59) * (1 + 0.01 * Math.sin(i * 7)), db: 3 * Math.sin(i * 0.6) + (i % 9) * 0.2 });
      pts.push(pts[10]); // duplicate freq -> dedup average
      pts.push({ f: 0, db: 5 }, { f: 100, db: NaN }); // filtered
      const queries = Array.from({ length: 257 }, (_, i) => 10 * Math.pow(2400, i / 256));
      const ref = pchipRef(pts, queries);
      const fA = allocWrite(Float64Array, Float64Array.from(pts.map((p) => p.f)));
      const dA = allocWrite(Float64Array, Float64Array.from(pts.map((p) => p.db)));
      const qA = allocWrite(Float64Array, Float64Array.from(queries));
      const oA4 = allocOut(Float64Array, queries.length);
      ex.pchip_eval_batch(fA.ptr, dA.ptr, pts.length, qA.ptr, queries.length, oA4.ptr);
      const got = oA4.read().slice();
      check("pchip_eval_batch", got, Float64Array.from(ref), -100);
      free(fA); free(dA); free(qA); free(oA4);
    }
    // fit_optimize vs JS descent transcription (identical final bands)
    function descentRef(lockedAvg, bMid, weights, freqsSub, bandsIn, mask, useAnchor, n1k, passes) {
      const bands = bandsIn.map((b) => ({ t: b[3] === 1 ? "ls" : b[3] === 2 ? "hs" : "pk", f: b[0], g: b[1], q: b[2] }));
      const toFlat = () => bands.flatMap((b) => [b.f, b.g, b.q, b.t === "ls" ? 1 : b.t === "hs" ? 2 : 0]);
      const ev = () => evaluateBandsRef(lockedAvg, bMid, weights, freqsSub, bands.map((b) => [b.f, b.g, b.q, b.t === "ls" ? 1 : b.t === "hs" ? 2 : 0]), mask, useAnchor, n1k);
      let best = ev();
      const fMults = [0.78, 0.90, 0.96, 1.04, 1.11, 1.28], gDeltas = [-3.0, -1.4, -0.5, -0.2, 0.2, 0.5, 1.4, 3.0], qMults = [0.72, 0.86, 1.16, 1.38];
      for (let pass = 0; pass < passes; pass++) {
        let improved = false;
        for (const band of bands) {
          for (const mm of fMults) {
            const prevF = band.f, prevQ = band.q;
            const maxF = band.t === "hs" ? 12000 : 11000;
            const candF = Math.max(20, Math.min(maxF, prevF * mm));
            band.f = candF;
            const maxQForF = band.t === "hs" ? 1.1 : (candF >= 3800 ? 1.25 : 2.5);
            if (band.q > maxQForF) band.q = maxQForF;
            const e = ev();
            if (e.loss < best.loss - 1e-4) { best = e; improved = true; } else { band.f = prevF; band.q = prevQ; }
          }
          for (const d of gDeltas) {
            const prevG = band.g;
            band.g = Math.max(-18, Math.min(18, prevG + d));
            const e = ev();
            if (e.loss < best.loss - 1e-4) { best = e; improved = true; } else band.g = prevG;
          }
          for (const mm of qMults) {
            const prevQ = band.q;
            const maxQ = band.t === "hs" ? 1.1 : (band.f >= 3800 ? 1.25 : 2.5);
            band.q = Math.max(0.5, Math.min(maxQ, prevQ * mm));
            const e = ev();
            if (e.loss < best.loss - 1e-4) { best = e; improved = true; } else band.q = prevQ;
          }
        }
        if (!improved) break;
      }
      return { bands: toFlat(), best };
    }
    {
      const subIdx = [];
      for (let i = 0; i < GN; i += 8) subIdx.push(i);
      if (subIdx[subIdx.length - 1] !== GN - 1) subIdx.push(GN - 1);
      const nSub = subIdx.length;
      const freqsSub = Float64Array.from(subIdx, (i) => freqGrid[i]);
      const lockedAvg = new Float64Array(nSub), bMid = new Float64Array(nSub), weights = new Float64Array(nSub);
      const mask = new Int32Array(nSub);
      let n1k = 0;
      for (let k = 0; k < nSub; k++) {
        lockedAvg[k] = 2.5 * Math.sin(k * 0.35) + 1.2 * Math.cos(k * 0.11);
        bMid[k] = 1.8 * Math.sin(k * 0.29 + 0.4);
        const f = freqsSub[k];
        weights[k] = f <= 4000 ? 1.0 : f <= 12000 ? 0.65 : f <= 16000 ? 0.28 : 0.04;
        if (f >= 891.0 && f <= 1122.0) { mask[k] = 1; n1k++; }
      }
      const lA = allocWrite(Float64Array, lockedAvg), tA2 = allocWrite(Float64Array, bMid);
      const wA = allocWrite(Float64Array, weights), frA = allocWrite(Float64Array, freqsSub);
      const mA = allocWrite(Int32Array, mask);
      const oA5 = allocOut(Float64Array, 4);
      const initBands = [[120, 4.5, 1.1, 0], [400, -3, 0.9, 1], [1800, 2.5, 1.4, 0], [3200, -5, 1.0, 0], [6000, 3, 0.71, 2], [250, 1, 0.8, 0]];
      for (const passes of [5, 3]) {
        const ref = descentRef(lockedAvg, bMid, weights, freqsSub, initBands, mask, true, n1k, passes);
        const flat = Float64Array.from(initBands.flat());
        const bA = allocWrite(Float64Array, flat);
        ex.fit_optimize(lA.ptr, tA2.ptr, wA.ptr, frA.ptr, FS, nSub, bA.ptr, initBands.length, mA.ptr, 1, n1k, passes, oA5.ptr);
        const gotBands = Array.from(new Float64Array(ex.memory.buffer, bA.ptr, flat.length));
        const gotM = oA5.read().slice();
        let bandDiff = 0;
        for (let i = 0; i < flat.length; i++) bandDiff = Math.max(bandDiff, Math.abs(gotBands[i] - ref.bands[i]));
        const ok = bandDiff === 0 && Math.abs(gotM[0] - ref.best.loss) <= 1e-9 * Math.max(1, Math.abs(ref.best.loss));
        if (!ok) failures++;
        console.log(`${ok ? "PASS" : "FAIL"} fit_optimize passes=${passes}: bandMaxDiff=${bandDiff.toExponential(2)} lossDiff=${Math.abs(gotM[0] - ref.best.loss).toExponential(2)}`);
        free(bA);
      }
      free(lA); free(tA2); free(wA); free(frA); free(mA); free(oA5);
    }
    // eval_first_order_db + eval_biquad_complex_freqs vs JS transcriptions
    {
      let worst = 0;
      for (const [b0, b1, a1] of [[0.8, 0.1, -0.5], [1.2, -0.3, 0.4], [0.5, 0.5, -0.9]]) {
        for (const f of [20, 100, 1000, 8000, 19000]) {
          const w = (2 * Math.PI * f) / FS, cosW = Math.cos(w), sinW = Math.sin(w);
          const numRe = b0 + b1 * cosW, numIm = -b1 * sinW;
          const denRe = 1 + a1 * cosW, denIm = -a1 * sinW;
          const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-30, denRe * denRe + denIm * denIm);
          const ref = 10 * Math.log10(Math.max(1e-30, magSq));
          worst = Math.max(worst, Math.abs(ex.eval_first_order_db(b0, b1, a1, f, FS) - ref));
        }
      }
      const ok1 = worst <= 1e-9;
      if (!ok1) failures++;
      console.log(`${ok1 ? "PASS" : "FAIL"} eval_first_order_db: worst ${worst.toExponential(2)}`);
      // complex grid
      const freqsC = Float64Array.from({ length: 64 }, (_, i) => 20 * Math.pow(1000, i / 63));
      const cObj = { b0: 0.83, b1: -1.21, b2: 0.44, a1: -1.05, a2: 0.31 };
      const reRef = new Float64Array(64), imRef = new Float64Array(64), msRef = new Float64Array(64);
      for (let i = 0; i < 64; i++) {
        const w = (2 * Math.PI * freqsC[i]) / FS;
        const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
        const br = cObj.b0 + cObj.b1 * c1 + cObj.b2 * c2;
        const bi = -(cObj.b1 * s1 + cObj.b2 * s2);
        const ar = 1 + cObj.a1 * c1 + cObj.a2 * c2;
        const ai = -(cObj.a1 * s1 + cObj.a2 * s2);
        const den = ar * ar + ai * ai || 1e-30;
        reRef[i] = (br * ar + bi * ai) / den;
        imRef[i] = (bi * ar - br * ai) / den;
        msRef[i] = (br * br + bi * bi) / Math.max(1e-30, ar * ar + ai * ai);
      }
      const cA = allocWrite(Float64Array, Float64Array.from([cObj.b0, cObj.b1, cObj.b2, cObj.a1, cObj.a2]));
      const fA = allocWrite(Float64Array, freqsC);
      const reA = allocOut(Float64Array, 64), imA = allocOut(Float64Array, 64), msA = allocOut(Float64Array, 64);
      ex.eval_biquad_complex_freqs(cA.ptr, fA.ptr, FS, 64, reA.ptr, imA.ptr, msA.ptr);
      check("eval_biquad_complex_freqs re", reA.read().slice(), reRef, -100);
      check("eval_biquad_complex_freqs im", imA.read().slice(), imRef, -100);
      check("eval_biquad_complex_freqs magSq", msA.read().slice(), msRef, -100);
      free(cA); free(fA); free(reA); free(imA); free(msA);
    }
    // fit_refit vs JS refitBands transcription (identical bands + curves)
    function refitRef(bandsIn, curvesIn, targetDb, indices, passes) {
      const N_PTS = targetDb.length;
      const bands = bandsIn.map((b) => ({ t: b[3] === 1 ? "ls" : b[3] === 2 ? "hs" : "pk", f: b[0], g: b[1], q: b[2] }));
      const curves = curvesIn.map((c) => Float64Array.from(c));
      const total = new Float64Array(N_PTS);
      for (let i = 0; i < curves.length; i++) for (let k = 0; k < N_PTS; k++) total[k] += curves[i][k];
      const sumSqOf = (tot) => { let s = 0; for (let k = 0; k < N_PTS; k++) { const d = targetDb[k] - tot[k]; s += d * d; } return s; };
      let bestSq = sumSqOf(total);
      const evalCurve = (band) => {
        const c = rbjCoeffsFull(band.t === "ls" ? 1 : band.t === "hs" ? 2 : 0, band.f, band.g, band.q);
        const co = { b0: c[0], b1: c[1], b2: c[2], a1: c[3], a2: c[4] };
        const out = new Float64Array(N_PTS);
        for (let k = 0; k < N_PTS; k++) {
          const w = (2 * Math.PI * freqsRefit[k]) / FS;
          out[k] = 10 * fastLog10(Math.max(1e-30, evalBiquadMagSq(co, Math.cos(w), Math.sin(w), Math.cos(2 * w), Math.sin(2 * w))));
        }
        return out;
      };
      const candTot = new Float64Array(N_PTS);
      const idxs = indices && indices.length ? indices : bands.map((_, i) => i);
      const fMults = [0.88, 0.94, 0.975, 1.025, 1.06, 1.13], gDeltas = [-1.6, -0.7, -0.25, -0.08, 0.08, 0.25, 0.7, 1.6], qMults = [0.76, 0.89, 1.12, 1.31];
      for (let pass = 0; pass < passes; pass++) {
        let improved = false;
        for (const idx of idxs) {
          const band = bands[idx];
          const rest = new Float64Array(N_PTS);
          for (let k = 0; k < N_PTS; k++) rest[k] = total[k] - curves[idx][k];
          const tryCand = (cb) => {
            const cc = evalCurve(cb);
            let sq = 0;
            for (let k = 0; k < N_PTS; k++) { const v = rest[k] + cc[k]; candTot[k] = v; const d = targetDb[k] - v; sq += d * d; }
            if (sq < bestSq - 1e-6) { bestSq = sq; curves[idx] = cc; total.set(candTot); return true; }
            return false;
          };
          for (const dg of gDeltas) { const o = band.g; band.g = Math.max(-24, Math.min(24, o + dg)); if (tryCand(band)) improved = true; else band.g = o; }
          for (const mf of fMults) { const o = band.f; band.f = Math.max(20, Math.min(20000, o * mf)); if (tryCand(band)) improved = true; else band.f = o; }
          for (const mq of qMults) { const o = band.q; band.q = Math.max(0.2, Math.min(24, o * mq)); if (tryCand(band)) improved = true; else band.q = o; }
        }
        if (!improved) break;
      }
      return { bands: bands.flatMap((b) => [b.f, b.g, b.q, b.t === "ls" ? 1 : b.t === "hs" ? 2 : 0]), curves };
    }
    const freqsRefit = Float64Array.from({ length: 220 }, (_, k) => 20 * Math.pow(1000, k / 219));
    {
      const N_PTS = 220;
      const trig = { cosW: new Float64Array(N_PTS), sinW: new Float64Array(N_PTS), cos2W: new Float64Array(N_PTS), sin2W: new Float64Array(N_PTS) };
      for (let k = 0; k < N_PTS; k++) { const w = (2 * Math.PI * freqsRefit[k]) / FS; trig.cosW[k] = Math.cos(w); trig.sinW[k] = Math.sin(w); trig.cos2W[k] = Math.cos(2 * w); trig.sin2W[k] = Math.sin(2 * w); }
      const initBands = [[300, 2, 1.0, 0], [1200, -3, 0.9, 1], [4500, 1.5, 0.71, 2]];
      const curveOf = (b) => {
        const c = rbjCoeffsFull(b[3], b[0], b[1], b[2]);
        const co = { b0: c[0], b1: c[1], b2: c[2], a1: c[3], a2: c[4] };
        const out = new Float64Array(N_PTS);
        for (let k = 0; k < N_PTS; k++) out[k] = 10 * fastLog10(Math.max(1e-30, evalBiquadMagSq(co, trig.cosW[k], trig.sinW[k], trig.cos2W[k], trig.sin2W[k])));
        return out;
      };
      const initCurves = initBands.map(curveOf);
      const targetDb = new Float64Array(N_PTS);
      for (let k = 0; k < N_PTS; k++) targetDb[k] = 2 * Math.sin(k * 0.11) + 1;
      const curvesFlat = Float64Array.from(initCurves.flatMap((c) => Array.from(c)));
      const bandsFlat = Float64Array.from(initBands.flat());
      for (const [passes, indices] of [[3, null], [2, [1]], [1, [0, 2]]]) {
        const ref = refitRef(initBands, initCurves, targetDb, indices, passes);
        const cA = allocWrite(Float64Array, curvesFlat);
        const tA = allocWrite(Float64Array, targetDb);
        const bA = allocWrite(Float64Array, bandsFlat);
        const iA = indices ? allocWrite(Int32Array, Int32Array.from(indices)) : { ptr: 0, bytes: 0 };
        const cosA = allocWrite(Float64Array, trig.cosW), sinA = allocWrite(Float64Array, trig.sinW);
        const cos2A = allocWrite(Float64Array, trig.cos2W), sin2A = allocWrite(Float64Array, trig.sin2W);
        const oA6 = allocOut(Float64Array, 2);
        const rc = ex.fit_refit(cA.ptr, tA.ptr, bA.ptr, initBands.length, N_PTS, iA.ptr, indices ? indices.length : 0, passes, FS, cosA.ptr, sinA.ptr, cos2A.ptr, sin2A.ptr, oA6.ptr);
        const gotBands = Array.from(new Float64Array(ex.memory.buffer, bA.ptr, bandsFlat.length));
        const gotCurves = new Float64Array(ex.memory.buffer, cA.ptr, curvesFlat.length);
        let bandDiff = 0, curveDiff = 0;
        for (let i = 0; i < bandsFlat.length; i++) bandDiff = Math.max(bandDiff, Math.abs(gotBands[i] - ref.bands[i]));
        ref.curves.forEach((c, bi) => { for (let k = 0; k < N_PTS; k++) curveDiff = Math.max(curveDiff, Math.abs(gotCurves[bi * N_PTS + k] - c[k])); });
        const ok = rc === 1 && bandDiff === 0 && curveDiff <= 1e-9;
        if (!ok) failures++;
        console.log(`${ok ? "PASS" : "FAIL"} fit_refit passes=${passes} idx=${indices}: bandDiff=${bandDiff.toExponential(2)} curveDiff=${curveDiff.toExponential(2)}`);
        free(cA); free(tA); free(bA); if (indices) free(iA); free(cosA); free(sinA); free(cos2A); free(sin2A); free(oA6);
      }
    }
    // synthesis tail kernels vs JS transcriptions
    {
      const db2magT = (v) => Math.pow(10.0, v / 20.0);
      const mag2dbT = (v) => 20.0 * Math.log10(Math.max(v, 1e-12));
      const half = 257;
      const results = [];
      for (let r = 0; r < 4; r++) {
        const a = new Float64Array(half);
        if (r !== 2) for (let b = 0; b < half; b++) a[b] = 3 * Math.sin(b * 0.07 + r) + (r === 1 && b > 200 ? 30 : 0);
        results.push(a);
      }
      const avgRef = new Float64Array(half);
      let usedRef = 0;
      for (const res of results) {
        let s = 0; for (let b = 0; b < half; b++) s += Math.abs(res[b]);
        if (s > 0) { usedRef++; for (let b = 0; b < half; b++) avgRef[b] += res[b]; }
      }
      if (usedRef > 0) for (let b = 0; b < half; b++) avgRef[b] /= usedRef;
      const sortedRef = Float64Array.from(avgRef).sort();
      const medRef = sortedRef[half >> 1];
      const magRef = Float64Array.from(avgRef, (v) => db2magT(Math.min(medRef + 40, Math.max(medRef - 20, v))));
      const flatRes = Float64Array.from(results.flatMap((r) => Array.from(r)));
      const rA = allocWrite(Float64Array, flatRes);
      const oA = allocOut(Float64Array, half);
      const used = ex.df_average(rA.ptr, results.length, half, oA.ptr);
      check("df_average avgMag", oA.read().slice(), magRef, -100);
      check("df_average used count", Float64Array.from([used]), Float64Array.from([usedRef]), -100);
      free(rA); free(oA);
      // df_invert with/without adj+retain
      const smDf = Float64Array.from(magRef, (v) => v * 1.3);
      const adj = Float64Array.from({ length: half }, (_, b) => Math.sin(b * 0.05));
      const ret = Float64Array.from({ length: half }, (_, b) => Math.cos(b * 0.03));
      const invRefOf = (withAdj, withRet) => {
        const sm = Float64Array.from(smDf);
        if (withAdj) for (let b = 0; b < half; b++) sm[b] = db2magT(mag2dbT(sm[b]) + adj[b] * 0.8);
        const inv = Float64Array.from({ length: half }, (_, b) => db2magT(-mag2dbT(sm[b]) * 1.7));
        if (withRet) for (let b = 0; b < half; b++) inv[b] = db2magT(mag2dbT(inv[b]) + ret[b]);
        return inv;
      };
      const sA = allocWrite(Float64Array, smDf);
      const aA = allocWrite(Float64Array, adj);
      const rA2 = allocWrite(Float64Array, ret);
      const oI = allocOut(Float64Array, half);
      ex.df_invert(sA.ptr, aA.ptr, rA2.ptr, half, 1.7, oI.ptr);
      check("df_invert adj+retain", oI.read().slice(), invRefOf(true, true), -100);
      ex.df_invert(sA.ptr, 0, 0, half, 1.7, oI.ptr);
      check("df_invert plain", oI.read().slice(), invRefOf(false, false), -100);
      free(sA); free(aA); free(rA2); free(oI);
      // crop_abs_normalize
      const sig = Float64Array.from({ length: 999 }, (_, i) => Math.sin(i * 0.37) * (i % 7 === 0 ? 2.5 : 0.4));
      const absRef = new Float64Array(sig.length);
      let pkRef = 0;
      for (let i = 0; i < sig.length; i++) { const a = Math.abs(sig[i]); absRef[i] = a; if (a > pkRef) pkRef = a; }
      if (pkRef > 0) for (let i = 0; i < absRef.length; i++) absRef[i] /= pkRef * 2;
      const sigA = allocWrite(Float64Array, sig);
      const absA = allocOut(Float64Array, sig.length);
      const pkA = allocOut(Float64Array, 1);
      ex.crop_abs_normalize(sigA.ptr, sig.length, absA.ptr, pkA.ptr);
      check("crop_abs_normalize abs", absA.read().slice(), absRef, -100);
      const pkGot = pkA.read()[0];
      const okPk = pkGot === pkRef;
      if (!okPk) failures++;
      console.log(`${okPk ? "PASS" : "FAIL"} crop_abs_normalize peak ${pkGot} vs ${pkRef}`);
      free(sigA); free(absA); free(pkA);
      // scale_to_f32 exact
      const srcF = Float64Array.from({ length: 511 }, (_, i) => Math.sin(i * 1.7) * 3);
      const scRef = Float32Array.from(srcF, (v) => Math.fround(v * 0.37));
      const srcA = allocWrite(Float64Array, srcF);
      const dstA = allocOut(Float32Array, srcF.length);
      ex.scale_to_f32(srcA.ptr, srcF.length, 0.37, dstA.ptr);
      const dstGot = dstA.read().slice();
      let okSc = dstGot.length === scRef.length;
      for (let i = 0; i < scRef.length && okSc; i++) if (!Object.is(dstGot[i], scRef[i])) okSc = false;
      check("scale_to_f32 bit-exact", okSc ? scRef : dstGot, scRef, -300);
      free(srcA); free(dstA);
      // fade_delay_inplace vs JS loop
      const nF = 2048, delay = 137;
      const fadeWin = Float64Array.from({ length: nF }, (_, i) => i < 1000 ? 1 : Math.max(0, 1 - (i - 1000) / 1000));
      const chRef = Float32Array.from({ length: nF }, (_, i) => Math.sin(i * 0.11) * 0.8);
      const chGot = Float32Array.from(chRef);
      for (let i = nF - 1; i >= delay; i--) {
        const srcIdx = i - delay;
        chRef[i] = chRef[srcIdx] * (srcIdx < fadeWin.length ? fadeWin[srcIdx] : 0);
      }
      chRef.fill(0, 0, Math.min(delay, nF));
      const chA = allocWrite(Float32Array, chGot);
      const fwA = allocWrite(Float64Array, fadeWin);
      ex.fade_delay_inplace(chA.ptr, nF, fwA.ptr, fadeWin.length, delay);
      const gotCh = chA.view(Float32Array, nF).slice();
      let okFd = gotCh.length === chRef.length;
      for (let i = 0; i < nF && okFd; i++) if (!Object.is(gotCh[i], chRef[i])) okFd = false;
      check("fade_delay_inplace bit-exact", okFd ? chRef : gotCh, chRef, -300);
      free(chA); free(fwA);
    }
    // NPY info/decode vs JS parseNpyArrayBuffer transcription
    {
      const buildNpy = (version, descr, shape, values, elemSize) => {
        const header = `{ 'descr': '${descr}', 'fortran_order': False, 'shape': (${shape.join(", ")}${shape.length === 1 ? "," : ""}), }`;
        const pad = (v) => { const hlen = version === 1 ? 10 + header.length + 1 : 12 + header.length + 1; const total = Math.ceil(hlen / 64) * 64; return total - hlen; };
        const headerLen = header.length + 1 + pad();
        const prefixLen = version === 1 ? 10 : 12;
        const buf = new ArrayBuffer(prefixLen + headerLen + values.length * elemSize);
        const u8 = new Uint8Array(buf);
        u8.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, version, 0]);
        const dv = new DataView(buf);
        if (version === 1) dv.setUint16(8, headerLen, true); else dv.setUint32(8, headerLen, true);
        u8.set(new TextEncoder().encode(header), prefixLen);
        u8[prefixLen + header.length] = 10;
        const dataView = new DataView(buf, prefixLen + headerLen);
        values.forEach((v, i) => {
          if (descr.endsWith("f8")) dataView.setFloat64(i * 8, v, true);
          else if (descr.endsWith("f4")) dataView.setFloat32(i * 4, v, true);
          else if (descr.endsWith("i4")) dataView.setInt32(i * 4, v, true);
        });
        return buf;
      };
      const runCase = (name, buf, expectErr) => {
        const bytesU8 = new Uint8Array(buf);
        const dA = allocWrite(Uint8Array, bytesU8);
        const mA = allocOut(Float64Array, 16);
        const descrA = allocOut(Uint8Array, 32);
        const rc = ex.npy_info(dA.ptr, bytesU8.byteLength, mA.ptr, descrA.ptr, 32);
        if (expectErr !== null) {
          const ok = rc === expectErr;
          if (!ok) failures++;
          console.log(`${ok ? "PASS" : "FAIL"} npy ${name}: rc=${rc} want ${expectErr}`);
          free(dA); free(mA); free(descrA);
          return;
        }
        const meta = mA.read().slice();
        const dtypeCode = meta[2] | 0, nElems = meta[3] | 0, nDims = meta[4] | 0;
        const shape = Array.from({ length: nDims }, (_, i) => meta[6 + i]);
        const descr = new TextDecoder("latin1").decode(new Uint8Array(ex.memory.buffer, descrA.ptr, Math.min(32, meta[5] | 0)));
        const oA = allocOut(dtypeCode === 1 ? Float64Array : Float32Array, nElems);
        ex.npy_decode(dA.ptr, bytesU8.byteLength, meta[1], dtypeCode === 1 ? 8 : 4, oA.ptr, nElems);
        const got = dtypeCode === 1 ? oA.read(Float64Array).slice() : oA.read(Float32Array).slice();
        free(dA); free(mA); free(descrA); free(oA);
        return { descr, shape, values: got };
      };
      const c1 = runCase("v1 f4 (2,3)", buildNpy(1, "<f4", [2, 3], [0.5, -1.25, 3, 1e-30, 42, -0.0], 4), null);
      check("npy v1 f4 values", c1 && c1.descr === "<f4" && c1.shape.join() === "2,3" && c1.values[0] === 0.5 && c1.values[5] === 0 && 1 / c1.values[5] === -Infinity ? c1.values : new Float32Array([9]), Float32Array.from([0.5, -1.25, 3, 1e-30, 42, 0]), -300);
      const c2 = runCase("v2 f8 (5,)", buildNpy(2, "<f8", [5], [Math.PI, -2.5, 0, 1e300, 7], 8), null);
      check("npy v2 f8 values", c2 && c2.descr === "<f8" && c2.shape.join() === "5" && c2.values[0] === Math.PI ? c2.values : new Float64Array([9]), Float64Array.from([Math.PI, -2.5, 0, 1e300, 7]), -300);
      const c3 = runCase("v3 f4 0-d", buildNpy(3, "|f4", [], [2.5], 4), null);
      check("npy v3 |f4 0-d shape", c3 && c3.shape.length === 0 && c3.values[0] === 2.5 ? c3.values : new Float32Array([9]), Float32Array.from([2.5]), -300);
      runCase("bad magic", new ArrayBuffer(32), 1);
      runCase("unsupported <i4", buildNpy(1, "<i4", [2], [1, 2], 4), 3);
      const trunc = buildNpy(1, "<f4", [3], [1, 2, 3], 4);
      runCase("odd data length", trunc.slice(0, trunc.byteLength - 1), 4);
    }
  }
  // ---- windowed spectra vs JS oracle (js/brir-fft-and-parsers.js) ----
  function applyAuditoryWindowRef(samples, mode) {
    const len = samples.length, out = new Float64Array(len);
    if (mode === 0) { out.set(samples); return out; }
    const cutoffSec = mode === 1 ? 0.020 : 0.050, fadeSec = mode === 1 ? 0.003 : 0.005;
    const cutoff = Math.min(len, jsRound(cutoffSec * FS)), fade = Math.max(1, jsRound(fadeSec * FS)), fadeStart = Math.max(0, cutoff - fade);
    for (let i = 0; i < cutoff; i++) { if (i < fadeStart) out[i] = samples[i]; else { const u = (i - fadeStart) / fade; out[i] = samples[i] * 0.5 * (1 + Math.cos(Math.PI * u)); } }
    return out;
  }
  function mapToLogGridRef(re, im, nFft) {
    const halfBins = nFft >> 1, binHz = FS / nFft;
    const outRe = new Float64Array(GN), outIm = new Float64Array(GN), outMagSq = new Float64Array(GN);
    for (let i = 0; i < GN; i++) {
      const fC = freqGrid[i];
      const fLo = i === 0 ? fC * 0.98 : Math.sqrt(freqGrid[i - 1] * fC);
      const fHi = i === GN - 1 ? fC * 1.02 : Math.sqrt(fC * freqGrid[i + 1]);
      const exactBin = fC / binHz, b0 = Math.floor(exactBin), b1 = Math.min(halfBins, b0 + 1), frac = exactBin - b0;
      const cRe = re[b0] * (1 - frac) + re[b1] * frac, cIm = im[b0] * (1 - frac) + im[b1] * frac;
      outRe[i] = cRe; outIm[i] = cIm;
      const loBin = Math.max(1, Math.floor(fLo / binHz)), hiBin = Math.min(halfBins, Math.ceil(fHi / binHz));
      if (hiBin <= loBin) outMagSq[i] = cRe * cRe + cIm * cIm;
      else { let s = 0, cnt = 0; for (let b = loBin; b <= hiBin; b++) { s += re[b] * re[b] + im[b] * im[b]; cnt++; } outMagSq[i] = cnt > 0 ? s / cnt : cRe * cRe + cIm * cIm; }
    }
    return { re: outRe, im: outIm, magSq: outMagSq };
  }
  const specChLen = 8192, specNfft = 65536;
  const specChs = [];
  for (let c = 0; c < 4; c++) { const a = new Float32Array(specChLen); for (let i = 0; i < specChLen; i++) a[i] = rnd() * Math.exp(-i / 1500) * (0.2 + 0.15 * c); specChs.push(a); }
  for (const mode of [0, 1, 2]) {
    const refs = specChs.map((ch) => {
      const win = applyAuditoryWindowRef(ch, mode);
      const re = new Float64Array(specNfft), im = new Float64Array(specNfft);
      re.set(win.subarray(0, Math.min(win.length, specNfft))); computeRadix2FFT(re, im);
      return mapToLogGridRef(re, im, specNfft);
    });
    const refsFlat = [];
    for (const c of [0, 1, 2, 3]) refsFlat.push(refs[c].re, refs[c].im, refs[c].magSq);
    const gotFlat = new Float64Array(12 * GN);
    if (typeof ex.analyze_spectra_windowed !== "function") { console.log("FAIL analyze_spectra_windowed missing"); failures++; break; }
    {
      const ptrs = specChs.map((ch) => allocWrite(Float32Array, ch));
      const gA = allocWrite(Float64Array, freqGrid);
      const oA = allocOut(Float32Array, 12 * GN);
      ex.analyze_spectra_windowed(ptrs[0].ptr, ptrs[1].ptr, ptrs[2].ptr, ptrs[3].ptr, specChLen, specNfft, FS, gA.ptr, GN, mode, oA.ptr);
      const raw = oA.read().slice();
      let k = 0; for (const c of [0, 1, 2, 3]) for (const part of [0, 1, 2]) for (let i = 0; i < GN; i++) gotFlat[(c * 3 + part) * GN + i] = raw[k++];
      // refsFlat order: per channel [re,im,magSq] blocks — same layout
      ptrs.forEach(free); free(gA); free(oA);
    }
    const refAll = new Float64Array(12 * GN);
    refsFlat.forEach((arr, bi) => refAll.set(arr, bi * GN));
    check(`analyze_spectra_windowed mode=${mode}`, gotFlat, refAll, -80);
  }
  // ---- telemetry vs js/ash-worker.js ashWTelemetry oracle ----
  {
    const magSqAll = new Float32Array(4 * GN);
    for (let c = 0; c < 4; c++) for (let i = 0; i < GN; i++) magSqAll[c * GN + i] = (1 / (1 + i * 0.01)) * (c + 1);
    const telLen = 8192;
    const telChs = specChs.map((ch) => { const a = new Float32Array(telLen); a.set(ch.subarray(0, Math.min(telLen, ch.length))); return a; });
    // oracle
    const findPeak = (arr) => { let m = 0, mi = 0; for (let i = 0; i < arr.length; i++) { const a = Math.abs(arr[i]); if (a > m) { m = a; mi = i; } } return mi; };
    const calcC50 = (arr) => { const split = Math.min(arr.length, Math.round(0.05 * FS)); let ee = 0, el = 0; for (let i = 0; i < arr.length; i++) { const sq = arr[i] * arr[i]; if (i < split) ee += sq; else el += sq; } return el > 1e-24 ? 10 * Math.log10(Math.max(1e-24, ee) / el) : 40; };
    const ll = telChs[0], rr = telChs[3];
    let totE = 0; for (let i = 0; i < ll.length; i++) totE += ll[i] * ll[i];
    let remE = totE, i5 = -1, i25 = -1;
    for (let i = 0; i < ll.length; i++) { remE -= ll[i] * ll[i]; const db = 10 * Math.log10(Math.max(1e-30, remE) / Math.max(1e-30, totE)); if (i5 < 0 && db <= -5) i5 = i; if (i25 < 0 && db <= -25) { i25 = i; break; } }
    const rt60Ref = i5 >= 0 && i25 > i5 ? ((i25 - i5) / FS) * 3 * 1000 : (telLen / FS) * 1000;
    let eL = 0, eR = 0, cnt = 0;
    for (let i = 0; i < GN; i++) if (freqGrid[i] >= 891 && freqGrid[i] <= 1122) { eL += magSqAll[i] + magSqAll[2 * GN + i]; eR += magSqAll[3 * GN + i] + magSqAll[GN + i]; cnt++; }
    const refTel = [
      ((findPeak(rr) - findPeak(ll)) / FS) * 1000,
      10 * Math.log10(Math.max(1e-24, eR) / Math.max(1e-24, eL)),
      calcC50(ll), calcC50(rr),
      10 * Math.log10(Math.max(1e-24, (eL + eR) / Math.max(1, 2 * cnt))),
      rt60Ref,
      ...telChs.map((ch) => { let e = 0; for (let i = 0; i < ch.length; i++) e += ch[i] * ch[i]; return e; }),
    ];
    const ptrs = telChs.map((ch) => allocWrite(Float32Array, ch));
    const mA = allocWrite(Float32Array, magSqAll);
    const gA = allocWrite(Float64Array, freqGrid);
    const oA = allocOut(Float64Array, 10);
    ex.brir_telemetry(ptrs[0].ptr, ptrs[1].ptr, ptrs[2].ptr, ptrs[3].ptr, telLen, FS, 0, 3, mA.ptr, gA.ptr, GN, oA.ptr);
    const gotTel = oA.read().slice();
    ptrs.forEach(free); free(mA); free(gA); free(oA);
    check("brir_telemetry", gotTel, refTel, -100);
  }
  // ---- prepare_ir vs js/brir-fft-and-parsers.js prepareBrirEffeTune oracle ----
  {
    function frameEnergiesRef(chans, gains = null) {
      const e = new Float64Array(chans[0].length);
      for (let ci = 0; ci < chans.length; ci++) { const g = gains ? gains[ci] : 1, ch = chans[ci]; for (let f = 0; f < ch.length; f++) { const s = ch[f] * g; e[f] += s * s; } }
      return e;
    }
    function detectRef(fe) {
      let leading = 0; while (leading < fe.length && fe[leading] <= 1e-20) leading++;
      if (leading === fe.length) return { onsetFrame: 0, leadingSilenceFrames: 0 };
      const wf = Math.max(8, Math.round(FS * 0.001));
      const we = new Float64Array(fe.length); let run = 0, peak = 0;
      for (let f = 0; f < fe.length; f++) { run += fe[f]; if (f >= wf) run -= fe[f - wf]; we[f] = run; if (run > peak) peak = run; }
      const thr = peak * 0.01; let onset = leading;
      while (onset < we.length && we[onset] < thr) onset++;
      if (onset === we.length) onset = leading;
      return { onsetFrame: onset, leadingSilenceFrames: leading };
    }
    const chanEnergiesRef = (chans) => chans.map((ch) => { let e = 0; for (let i = 0; i < ch.length; i++) e += ch[i] * ch[i]; return e; });
    function normGainsRef(energies, trueStereo) {
      if (trueStereo) { let t = 0; for (const e of energies) t += e; const g = t > 0 ? Math.sqrt(energies.length / t) : 1; return new Float64Array(energies.length).fill(g); }
      return Float64Array.from(energies, (e) => (e > 0 ? 1 / Math.sqrt(e) : 1));
    }
    function rt60Ref(chans, gains = null) {
      const energies = frameEnergiesRef(chans, gains);
      const acc = new Float64Array(energies.length); let total = 0;
      for (let f = energies.length - 1; f >= 0; f--) { total += energies[f]; acc[f] = total; }
      if (!(total > 0)) return null;
      let count = 0, sT = 0, sDb = 0, sTDb = 0, sT2 = 0;
      for (let f = 0; f < acc.length; f++) { const db = 10 * Math.log10(acc[f] / total); if (db > -5 || db < -35) continue; const t = f / FS; count++; sT += t; sDb += db; sTDb += t * db; sT2 += t * t; }
      const den = count * sT2 - sT * sT;
      if (count < 8 || den === 0) return null;
      const slope = (count * sTDb - sT * sDb) / den;
      return slope < 0 ? -60 / slope : null;
    }
    const decayShapeRef = (frames, dt, rt60) => { if (dt === 100 || !(rt60 > 0)) return null; const extraSlope = (-60 / rt60) * (100 / dt - 1); const endDb = extraSlope * (frames - 1) / FS; return { extraSlope, offsetDb: endDb > 0 ? endDb : 0 }; };
    const decayGainRef = (shape, f) => shape ? Math.pow(10, (shape.extraSlope * f / FS - shape.offsetDb) / 20) : 1;
    const fadeOutRef = (i, n) => { const ph = n === 1 ? 1 : i / (n - 1); return 0.5 + 0.5 * Math.cos(Math.PI * ph); };
    function prepareRef(mappedChs, dc, co, dt, tr) {
      const fullFrames = mappedChs[0].length, maxFrames = fullFrames, trueStereo = mappedChs.length === 4;
      const detected = detectRef(frameEnergiesRef(mappedChs));
      const leading = detected.leadingSilenceFrames;
      let startFrame = leading;
      if (dc) { const afterCut = detected.onsetFrame + Math.round((co * FS) / 1000) + 1; if (afterCut > startFrame) startFrame = afterCut; }
      if (startFrame >= fullFrames) startFrame = fullFrames - 1;
      let reference = null;
      if (dc) {
        const refChs = mappedChs.map((c) => c.subarray(leading));
        const initialGains = normGainsRef(chanEnergiesRef(refChs), trueStereo);
        const rt60 = rt60Ref(refChs, initialGains);
        let outReq = Math.round((refChs[0].length * tr) / 100);
        if (outReq < 1) outReq = 1; if (outReq > maxFrames) outReq = maxFrames;
        const shape = decayShapeRef(refChs[0].length, dt, rt60);
        const truncated = outReq < refChs[0].length;
        const fadeFrames = truncated ? Math.min(2048, outReq) : 0;
        const fadeStart = outReq - fadeFrames;
        const energies = new Float64Array(refChs.length);
        for (let f = 0; f < outReq; f++) {
          const dg = decayGainRef(shape, f);
          let fg = 1; if (truncated && f >= fadeStart) fg = fadeOutRef(f - fadeStart, fadeFrames);
          for (let ci = 0; ci < refChs.length; ci++) { const s = refChs[ci][f] * initialGains[ci] * dg * fg; energies[ci] += s * s; }
        }
        reference = { initialGains, finalGains: normGainsRef(Array.from(energies), trueStereo), shape };
      }
      let channels = mappedChs.map((c) => Float64Array.from(c.subarray(startFrame)));
      if (dc) {
        const fadeFrames = Math.min(64, channels[0].length);
        for (let f = 0; f < fadeFrames; f++) { const ph = fadeFrames === 1 ? 1 : f / (fadeFrames - 1); const g = 0.5 - 0.5 * Math.cos(Math.PI * ph); for (const ch of channels) ch[f] *= g; }
      }
      const initialGains = reference ? reference.initialGains : normGainsRef(chanEnergiesRef(channels), trueStereo);
      channels.forEach((ch, i) => { const g = initialGains[i]; if (g !== 1) for (let f = 0; f < ch.length; f++) ch[f] *= g; });
      const shape = reference ? reference.shape : decayShapeRef(channels[0].length, dt, rt60Ref(channels));
      const decayOffset = reference ? startFrame - leading : 0;
      if (shape) for (let f = 0; f < channels[0].length; f++) { const g = decayGainRef(shape, f + decayOffset); for (const ch of channels) ch[f] *= g; }
      let outputFrames = Math.round((channels[0].length * tr) / 100);
      if (outputFrames < 1) outputFrames = 1; if (outputFrames > maxFrames) outputFrames = maxFrames;
      const truncated2 = outputFrames < channels[0].length;
      if (truncated2) {
        channels = channels.map((c) => c.slice(0, outputFrames));
        const fadeFrames = Math.min(2048, channels[0].length);
        const fadeStart = channels[0].length - fadeFrames;
        for (let idx = 0; idx < fadeFrames; idx++) { const g = fadeOutRef(idx, fadeFrames); for (const ch of channels) ch[fadeStart + idx] *= g; }
      }
      const finalGains = reference ? reference.finalGains : normGainsRef(chanEnergiesRef(channels), trueStereo);
      channels.forEach((ch, i) => { const g = finalGains[i]; if (g !== 1) for (let f = 0; f < ch.length; f++) ch[f] *= g; });
      return { channels, leading, startFrame, initialGains, finalGains };
    }
    const prepLen = 8192;
    const mkCh = (delay, amp, decayN) => { const a = new Float32Array(prepLen); for (let i = delay; i < prepLen; i++) a[i] = rnd() * Math.exp(-(i - delay) / decayN) * amp * Math.exp(-i / 4000); return a; };
    const prepCases = [
      { nch: 4, dc: 0, co: 0, dt: 100, tr: 100, name: "default" },
      { nch: 4, dc: 1, co: 5, dt: 60, tr: 80, name: "dc+decay+trim" },
      { nch: 4, dc: 1, co: -2, dt: 100, tr: 70, name: "dc+trim" },
      { nch: 4, dc: 0, co: 0, dt: 50, tr: 100, name: "decay-only" },
      { nch: 2, dc: 1, co: 3, dt: 80, tr: 90, name: "2ch dc" },
    ];
    for (const pc of prepCases) {
      const chs32 = [];
      for (let c = 0; c < pc.nch; c++) chs32.push(mkCh(120 + c * 17, 0.3 - c * 0.04, 900 + c * 300));
      const flat = new Float32Array(pc.nch * prepLen);
      chs32.forEach((ch, c) => flat.set(ch, c * prepLen));
      const ref = prepareRef(chs32.map((ch) => Float64Array.from(ch)), !!pc.dc, pc.co, pc.dt, pc.tr);
      const refFlat = new Float64Array(pc.nch * ref.channels[0].length);
      ref.channels.forEach((ch, c) => refFlat.set(ch, c * ref.channels[0].length));
      if (typeof ex.prepare_ir !== "function") { console.log("FAIL prepare_ir missing"); failures++; break; }
      const inA = allocWrite(Float32Array, flat);
      const outA = allocOut(Float32Array, pc.nch * prepLen);
      const metaA = allocOut(Float64Array, 2 + 2 * pc.nch);
      const gotFrames = ex.prepare_ir(inA.ptr, pc.nch, prepLen, FS, pc.dc, pc.co, pc.dt, pc.tr, outA.ptr, metaA.ptr);
      const meta = metaA.read().slice();
      const gotCh = [];
      for (let c = 0; c < pc.nch; c++) gotCh.push(outA.read(Float32Array, pc.nch * prepLen).subarray(c * gotFrames, (c + 1) * gotFrames));
      const gotFlat = new Float64Array(pc.nch * gotFrames);
      gotCh.forEach((ch, c) => gotFlat.set(ch, c * gotFrames));
      free(inA); free(outA); free(metaA);
      const metaOk = gotFrames === ref.channels[0].length && meta[0] === ref.leading && meta[1] === ref.startFrame;
      const gainsOk = [...ref.initialGains].every((g, i) => Math.abs(meta[2 + i] - g) <= 1e-9 * Math.max(1, Math.abs(g)))
        && [...ref.finalGains].every((g, i) => Math.abs(meta[2 + pc.nch + i] - g) <= 1e-9 * Math.max(1, Math.abs(g)));
      console.log(`${metaOk && gainsOk ? "PASS" : "FAIL"} prepare_ir ${pc.name} meta (frames ${gotFrames}/${ref.channels[0].length}, leading ${meta[0]}/${ref.leading}, start ${meta[1]}/${ref.startFrame}, gainsOk=${gainsOk})`);
      if (!metaOk || !gainsOk) failures++;
      check(`prepare_ir ${pc.name}`, gotFlat, refFlat, -80);
    }
  }
}

// ---------- filter designs (js/ash-toolset Kaiser/Butterworth, BS.1770) ----------
{
  function besselI0Ref(x) { let sum = 1, term = 1; const x24 = (x * x) / 4; for (let k = 1; k < 60; k++) { term *= x24 / (k * k); sum += term; if (term < sum * 1e-16) break; } return sum; }
  function firwinRef(numTaps, cutoff, beta) {
    const alpha = (numTaps - 1) / 2, i0b = besselI0Ref(beta), h = new Float64Array(numTaps);
    let sum = 0;
    for (let i = 0; i < numTaps; i++) {
      const arg = (2 * i) / (numTaps - 1) - 1;
      const win = besselI0Ref(beta * Math.sqrt(Math.max(0, 1 - arg * arg))) / i0b;
      const u = cutoff * (i - alpha);
      const sinc = Math.abs(u) < 1e-15 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
      h[i] = cutoff * sinc * win; sum += h[i];
    }
    if (sum !== 0) for (let i = 0; i < numTaps; i++) h[i] /= sum;
    return h;
  }
  function butterworthRef(cutoff, fs, order, bType) {
    const N = Math.max(1, Math.round(order)), isLp = bType !== "hp";
    const Wa = 2.0 * fs * Math.tan((Math.PI * cutoff) / fs);
    const sections = [];
    const bilinearPole = (pre, pim) => { const nr = 2 * fs + pre, ni = pim, dr = 2 * fs - pre, di = -pim, dd = dr * dr + di * di; return { re: (nr * dr + ni * di) / dd, im: (ni * dr - nr * di) / dd }; };
    const nPairs = Math.floor(N / 2);
    for (let k = 1; k <= nPairs; k++) {
      const ang = Math.PI / 2 + ((2 * k - 1) * Math.PI) / (2 * N);
      const z = bilinearPole(Wa * Math.cos(ang), Wa * Math.sin(ang));
      sections.push(isLp ? { b0: 1, b1: 2, b2: 1, a1: -2 * z.re, a2: z.re * z.re + z.im * z.im } : { b0: 1, b1: -2, b2: 1, a1: -2 * z.re, a2: z.re * z.re + z.im * z.im });
    }
    if (N % 2 === 1) {
      const zr = (2 * fs - Wa) / (2 * fs + Wa);
      sections.push(isLp ? { b0: 1, b1: 1, b2: 0, a1: -zr, a2: 0 } : { b0: 1, b1: -1, b2: 0, a1: -zr, a2: 0 });
    }
    const z0inv = isLp ? 1.0 : -1.0;
    let total = 1.0;
    for (const s of sections) { const bVal = s.b0 + s.b1 * z0inv + s.b2 * z0inv * z0inv, aVal = 1 + s.a1 * z0inv + s.a2 * z0inv * z0inv; total *= bVal / aVal; }
    if (total !== 0 && isFinite(total) && sections.length) { const g = 1 / total; sections[0].b0 *= g; sections[0].b1 *= g; sections[0].b2 *= g; }
    return sections;
  }
  function bs1770Ref(fs) {
    const f0_1 = 1681.974450955533, G_1 = 3.999843853973347, Q_1 = 0.7071752369554196;
    const K1 = Math.tan((Math.PI * f0_1) / fs), Vh = Math.pow(10.0, G_1 / 20.0), Vb = Math.pow(Vh, 0.4996667741545416);
    const a0_1 = 1.0 + K1 / Q_1 + K1 * K1;
    const s1 = { b0: (Vh + (Vb * K1) / Q_1 + K1 * K1) / a0_1, b1: (2.0 * (K1 * K1 - Vh)) / a0_1, b2: (Vh - (Vb * K1) / Q_1 + K1 * K1) / a0_1, a1: (2.0 * (K1 * K1 - 1.0)) / a0_1, a2: (1.0 - K1 / Q_1 + K1 * K1) / a0_1 };
    const f0_2 = 38.13547087602444, Q_2 = 0.5003270373238773;
    const K2 = Math.tan((Math.PI * f0_2) / fs), a0_2 = 1.0 + K2 / Q_2 + K2 * K2;
    const s2 = { b0: 1.0 / a0_2, b1: -2.0 / a0_2, b2: 1.0 / a0_2, a1: (2.0 * (K2 * K2 - 1.0)) / a0_2, a2: (1.0 - K2 / Q_2 + K2 * K2) / a0_2 };
    return [s1.b0, s1.b1, s1.b2, s1.a1, s1.a2, s2.b0, s2.b1, s2.b2, s2.a1, s2.a2];
  }
  if (typeof ex.kaiser_lowpass !== "function") { console.log("FAIL design exports missing"); failures++; }
  else {
    for (const [nTaps, cutoff, beta] of [[961, 1 / 48, 5.0], [21, 0.1, 5.0], [129, 1 / 6, 8.6]]) {
      const ref = firwinRef(nTaps, cutoff, beta);
      const oA = allocOut(Float64Array, nTaps);
      const gotN = ex.kaiser_lowpass(nTaps, cutoff, beta, oA.ptr);
      const got = oA.read().slice(); free(oA);
      if (gotN !== nTaps) { console.log(`FAIL kaiser_lowpass n=${gotN}`); failures++; }
      check(`kaiser_lowpass n=${nTaps} beta=${beta}`, got, ref, -100);
    }
    for (const [cutoff, fsx, order, ty] of [[10000, 44100, 8, "lp"], [120, 48000, 9, "hp"], [4000, 48000, 4, "lp"], [800, 44100, 1, "hp"], [2000, 48000, 7, "hp"]]) {
      const refSecs = butterworthRef(cutoff, fsx, order, ty);
      const maxSec = Math.ceil(order / 2) + 1;
      const oA = allocOut(Float64Array, maxSec * 5);
      const gotN = ex.butterworth_sos(cutoff, fsx, order, ty === "hp" ? 1 : 0, oA.ptr);
      const raw = oA.read().slice(0, gotN * 5); free(oA);
      const refFlat = refSecs.flatMap((s) => [s.b0, s.b1, s.b2, s.a1, s.a2]);
      if (gotN !== refSecs.length) { console.log(`FAIL butterworth_sos ${ty} order=${order} nsec ${gotN}/${refSecs.length}`); failures++; }
      check(`butterworth_sos ${ty} o=${order} fc=${cutoff}`, raw, refFlat, -100);
    }
    for (const fsx of [44100, 48000, 96000]) {
      const oA = allocOut(Float64Array, 10);
      ex.bs1770_coeffs(fsx, oA.ptr);
      const got = oA.read().slice(); free(oA);
      check(`bs1770_coeffs fs=${fsx}`, got, bs1770Ref(fsx), -100);
    }
  }
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall ash-core gates passed");
process.exit(failures ? 1 : 0);
