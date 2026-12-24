//! Pruned, cache-blocked 65536-point real FFT for WASM SIMD128.
//!
//! Performs the same f32 operations as `realfft` over `rustfft`'s
//! `WasmSimdRadix4` (base 32, five radix-4 layers), so results are
//! bit-identical to that plan (up to the sign of zeros). Only the schedule
//! differs:
//! - base-32 butterflies whose inputs are known zeros are skipped/shortened;
//! - the three inner layers run per 2048-bin block (L1 resident) and the two
//!   outer layers are fused into one pass;
//! - the real-FFT post-processing can feed the dB accumulation directly.

use core::arch::wasm32::*;
use std::sync::Arc;

use rustfft::{Fft, FftPlanner};

use crate::fft::Complex;

pub const N: usize = 65536;
const M: usize = N / 2;
const BASE: usize = 32;
const COLS: usize = M / BASE;
const BLOCK: usize = 2048;

pub struct Rfft64k {
    base: Arc<dyn Fft<f32>>,
    /// `W_32^k`, split for `cmul_split`.
    tw_base: [(v128, v128); 22],
    /// Layer twiddles in rustfft order: per 2-bin column, W^i, W^2i, W^3i.
    tw_inner: [Vec<(v128, v128)>; 3],
    tw_8k: Vec<v128>,
    tw_32k: Vec<v128>,
    /// Post-processing twiddles `0.5 * W_65536^k`, split, k = 0..16384.
    post_re: Vec<f32>,
    post_im: Vec<f32>,
    out: Vec<v128>,
}

/// Base-4 digit reversal over 5 digits (an involution).
#[inline]
fn rev4x5(mut v: usize) -> usize {
    let mut r = 0;
    for _ in 0..5 {
        r = (r << 2) | (v & 3);
        v >>= 2;
    }
    r
}

/// `x * w` with `w` pre-split as `[re, re], [-im, im]` per bin.
#[inline(always)]
unsafe fn cmul_split(x: v128, rr: v128, ni: v128) -> v128 {
    let sw = u32x4_shuffle::<1, 0, 3, 2>(x, x);
    f32x4_add(f32x4_mul(ni, sw), f32x4_mul(rr, x))
}

#[inline(always)]
unsafe fn split_tw(tw: v128) -> (v128, v128) {
    let ii = u32x4_shuffle::<1, 1, 3, 3>(tw, tw);
    (
        u32x4_shuffle::<0, 0, 2, 2>(tw, tw),
        v128_xor(ii, f32x4(-0.0, 0.0, -0.0, 0.0)),
    )
}

#[inline(always)]
unsafe fn cmul(x: v128, tw: v128) -> v128 {
    let (rr, ni) = split_tw(tw);
    cmul_split(x, rr, ni)
}

/// Multiply by -i.
#[inline(always)]
unsafe fn rot(x: v128) -> v128 {
    v128_xor(u32x4_shuffle::<1, 0, 3, 2>(x, x), f32x4(0.0, -0.0, 0.0, -0.0))
}

#[inline(always)]
unsafe fn bf4(a: v128, b: v128, c: v128, d: v128) -> [v128; 4] {
    let m0 = f32x4_add(a, c);
    let m2 = f32x4_sub(a, c);
    let m1 = f32x4_add(b, d);
    let m3 = rot(f32x4_sub(b, d));
    [f32x4_add(m0, m1), f32x4_add(m2, m3), f32x4_sub(m0, m1), f32x4_sub(m2, m3)]
}

/// One radix-4 cross layer over `4 * q` vectors at `p`.
#[inline(always)]
unsafe fn layer4(p: *mut v128, tw: *const (v128, v128), q: usize) {
    for i in 0..q {
        let t = tw.add(3 * i);
        let r = bf4(
            *p.add(i),
            cmul_split(*p.add(i + q), (*t).0, (*t).1),
            cmul_split(*p.add(i + 2 * q), (*t.add(1)).0, (*t.add(1)).1),
            cmul_split(*p.add(i + 3 * q), (*t.add(2)).0, (*t.add(2)).1),
        );
        *p.add(i) = r[0];
        *p.add(i + q) = r[1];
        *p.add(i + 2 * q) = r[2];
        *p.add(i + 3 * q) = r[3];
    }
}

impl Rfft64k {
    pub fn new(planner: &mut FftPlanner<f32>) -> Self {
        let tw = |index: usize, len: usize| {
            let a = (-2f64 * std::f64::consts::PI / len as f64) * index as f64;
            (a.cos() as f32, a.sin() as f32)
        };
        let layer = |len: usize| -> Vec<v128> {
            let mut v = Vec::with_capacity(len / 8 * 3);
            for i in (0..len / 4).step_by(2) {
                for k in 1..4 {
                    let (a, b) = (tw(k * i, len), tw(k * (i + 1), len));
                    v.push(f32x4(a.0, a.1, b.0, b.1));
                }
            }
            v
        };
        let split = |v: Vec<v128>| v.into_iter().map(|t| unsafe { split_tw(t) }).collect();
        let (post_re, post_im) = (0..M / 2)
            .map(|k| {
                let t = tw(k, N);
                (t.0 * 0.5, t.1 * 0.5)
            })
            .unzip();
        Rfft64k {
            base: planner.plan_fft_forward(BASE),
            tw_base: std::array::from_fn(|k| {
                let t = tw(k, 32);
                unsafe { split_tw(f32x4(t.0, t.1, t.0, t.1)) }
            }),
            tw_inner: [split(layer(128)), split(layer(512)), split(layer(2048))],
            tw_8k: layer(8192),
            tw_32k: layer(32768),
            post_re,
            post_im,
            out: Vec::new(),
        }
    }

    pub fn shrink(&mut self) {
        self.out = Vec::new();
    }

    /// Base-32 FFT of `x[c], x[c + 1024], ...` when only the first two are
    /// nonzero: what `WasmSimdF32Butterfly32` reduces to on such input.
    #[inline(always)]
    unsafe fn base2(dst: *mut v128, x0: v128, x1: v128, tw: &[v128; 2]) {
        let root = f32x4_splat(0.5f32.sqrt());
        for (h, &t) in tw.iter().enumerate() {
            let y = cmul(x1, t);
            let r = rot(y);
            let odd = [
                y,
                f32x4_mul(f32x4_add(r, y), root),
                r,
                f32x4_mul(f32x4_sub(r, y), root),
            ];
            for (k, &o) in odd.iter().enumerate() {
                *dst.add(h + 2 * k) = f32x4_add(x0, o);
                *dst.add(h + 2 * k + 8) = f32x4_sub(x0, o);
            }
        }
    }

    /// Paired base-32 FFT of two columns (one per vector half) in which only the
    /// first `T` of 32 inputs are nonzero (`T` = 4 or 8): what rustfft's
    /// `perform_parallel_fft_contiguous` reduces to on such input.
    #[inline(always)]
    unsafe fn base8_pair<const T: usize>(&self, dst: *mut v128, x: &[v128; 8]) {
        let zero = f32x4_splat(0.0);
        let root = f32x4_splat(0.5f32.sqrt());
        let rot45 = |v: v128| f32x4_mul(f32x4_add(rot(v), v), root);
        let rot135 = |v: v128| f32x4_mul(f32x4_sub(rot(v), v), root);
        for row in 0..4 {
            let mut v = [zero; 8];
            v[..T].copy_from_slice(&x[..T]);
            if row > 0 {
                for (j, v) in v[..T].iter_mut().enumerate().skip(1) {
                    *v = match row * j {
                        4 => rot45(*v),
                        8 => rot(*v),
                        12 => rot135(*v),
                        k => cmul_split(*v, self.tw_base[k].0, self.tw_base[k].1),
                    };
                }
            }
            let ev = bf4(v[0], v[2], v[4], v[6]);
            let od = bf4(v[1], v[3], v[5], v[7]);
            let od = [od[0], rot45(od[1]), rot(od[2]), rot135(od[3])];
            for k in 0..4 {
                for (kk, o) in [(k, f32x4_add(ev[k], od[k])), (k + 4, f32x4_sub(ev[k], od[k]))] {
                    let p = dst.add(2 * kk + row / 2) as *mut u64;
                    let (a, b) = (p.add(row % 2), p.add(BASE + row % 2));
                    v128_store64_lane::<0>(o, a);
                    v128_store64_lane::<1>(o, b);
                }
            }
        }
    }

    /// Complex half-length FFT of `x` (zero-padded to 65536) into `self.out`.
    unsafe fn transform(&mut self, x: &[f32]) {
        if self.out.len() != M / 2 {
            self.out = vec![f32x4_splat(0.0); M / 2];
        }
        let m = x.len().min(N);
        let mc = m / 2;
        let xp = x.as_ptr() as *const u64;
        let zero = f32x4_splat(0.0);
        let load = |i: usize| -> v128 {
            if i < mc {
                v128_load64_splat(xp.add(i))
            } else if i == mc && m & 1 == 1 {
                f32x4(x[m - 1], 0.0, x[m - 1], 0.0)
            } else {
                zero
            }
        };
        let nz = m.div_ceil(2);
        let w32 = |i: usize| {
            let a = (-2f64 * std::f64::consts::PI / 32.0) * i as f64;
            (a.cos() as f32, a.sin() as f32)
        };
        let (w1, w2, w3) = (w32(1), w32(2), w32(3));
        let tw2 = [f32x4(1.0, 0.0, w1.0, w1.1), f32x4(w2.0, w2.1, w3.0, w3.1)];

        let out = self.out.as_mut_ptr();
        for blk in 0..M / BLOCK {
            let bp = out.add(blk * BLOCK / 2);
            for j in (0..BLOCK / BASE).step_by(2) {
                // Two at a time: rustfft's paired butterfly rounds differently
                // from its single one.
                let c = [rev4x5(blk * (BLOCK / BASE) + j), rev4x5(blk * (BLOCK / BASE) + j + 1)];
                let dst = bp.add(j * BASE / 2);
                let first = c[0].min(c[1]);
                if first + 2 * COLS < nz && first + 8 * COLS >= nz {
                    let x: [v128; 8] =
                        std::array::from_fn(|r| u64x2_shuffle::<0, 2>(load(c[0] + r * COLS), load(c[1] + r * COLS)));
                    if first + 4 * COLS >= nz {
                        self.base8_pair::<4>(dst, &x);
                    } else {
                        self.base8_pair::<8>(dst, &x);
                    }
                    continue;
                }
                if first + 2 * COLS < nz {
                    let rows = std::slice::from_raw_parts_mut(dst as *mut Complex<f32>, 2 * BASE);
                    rows.fill(Complex::new(0.0, 0.0));
                    for (h, &c) in c.iter().enumerate() {
                        for (r, i) in (c..nz).step_by(COLS).enumerate() {
                            v128_store64_lane::<0>(load(i), rows.as_mut_ptr().add(h * BASE + r) as *mut u64);
                        }
                    }
                    self.base.process_with_scratch(rows, &mut []);
                    continue;
                }
                for (h, &c) in c.iter().enumerate() {
                    let dst = dst.add(h * BASE / 2);
                    let v = load(c);
                    if c + COLS < nz {
                        Self::base2(dst, v, load(c + COLS), &tw2);
                    } else {
                        for k in 0..BASE / 2 {
                            *dst.add(k) = v;
                        }
                    }
                }
            }
            let mut len = 4 * BASE;
            for tw in &self.tw_inner {
                for s in (0..BLOCK).step_by(len) {
                    layer4(bp.add(s / 2), tw.as_ptr(), len / 8);
                }
                len *= 4;
            }
        }

        // Layers 8192 and 32768 fused, one 16-row column at a time.
        const Q: usize = BLOCK / 2;
        let (t8, t32) = (self.tw_8k.as_ptr(), self.tw_32k.as_ptr());
        for i in 0..Q {
            let t = t8.add(3 * i);
            let mut g = [[zero; 4]; 4];
            for (gi, row) in g.iter_mut().enumerate() {
                let p = out.add(gi * 4 * Q + i);
                *row = bf4(
                    *p,
                    cmul(*p.add(Q), *t),
                    cmul(*p.add(2 * Q), *t.add(1)),
                    cmul(*p.add(3 * Q), *t.add(2)),
                );
            }
            for j in 0..4 {
                let t = t32.add(3 * (j * Q + i));
                let r = bf4(
                    g[0][j],
                    cmul(g[1][j], *t),
                    cmul(g[2][j], *t.add(1)),
                    cmul(g[3][j], *t.add(2)),
                );
                let p = out.add(j * Q + i);
                *p = r[0];
                *p.add(4 * Q) = r[1];
                *p.add(8 * Q) = r[2];
                *p.add(12 * Q) = r[3];
            }
        }
    }

    /// realfft post-processing for bins `k..k+4` and their mirrors `M-k-3..=M-k`.
    /// Returns split (re, im) in ascending k order for both halves (the mirror
    /// half is in descending bin order).
    #[inline(always)]
    unsafe fn post4(&self, k: usize) -> [v128; 4] {
        let o = self.out.as_ptr() as *const f32;
        let a0 = v128_load(o.add(2 * k) as *const v128);
        let a1 = v128_load(o.add(2 * k + 4) as *const v128);
        let r = M - k - 3;
        let b0 = v128_load(o.add(2 * r) as *const v128);
        let b1 = v128_load(o.add(2 * r + 4) as *const v128);
        let ar = u32x4_shuffle::<0, 2, 4, 6>(a0, a1);
        let ai = u32x4_shuffle::<1, 3, 5, 7>(a0, a1);
        let br = u32x4_shuffle::<6, 4, 2, 0>(b0, b1);
        let bi = u32x4_shuffle::<7, 5, 3, 1>(b0, b1);
        let (sr, si) = (f32x4_add(ar, br), f32x4_add(ai, bi));
        let (dr, di) = (f32x4_sub(ar, br), f32x4_sub(ai, bi));
        let tr = v128_load(self.post_re.as_ptr().add(k) as *const v128);
        let ti = v128_load(self.post_im.as_ptr().add(k) as *const v128);
        let half = f32x4_splat(0.5);
        let hr = f32x4_mul(half, sr);
        let hi = f32x4_mul(half, di);
        let wr = f32x4_add(f32x4_mul(si, tr), f32x4_mul(dr, ti));
        let wi = f32x4_sub(f32x4_mul(si, ti), f32x4_mul(dr, tr));
        [
            f32x4_add(hr, wr),
            f32x4_add(hi, wi),
            f32x4_sub(hr, wr),
            f32x4_sub(wi, hi),
        ]
    }

    /// Scalar counterpart of `post4`: bins `k` and `M - k`.
    #[inline]
    fn post1(&self, k: usize) -> (Complex<f32>, Complex<f32>) {
        let o = unsafe { std::slice::from_raw_parts(self.out.as_ptr() as *const Complex<f32>, M) };
        if k == 0 {
            let f = o[0];
            return (Complex::new(f.re + f.im, 0.0), Complex::new(f.re - f.im, 0.0));
        }
        let (a, b) = (o[k], o[M - k]);
        let (s, d) = (a + b, a - b);
        let (tr, ti) = (self.post_re[k], self.post_im[k]);
        let (hr, hi) = (0.5 * s.re, 0.5 * d.im);
        let wr = s.im * tr + d.re * ti;
        let wi = s.im * ti - d.re * tr;
        (Complex::new(hr + wr, hi + wi), Complex::new(hr - wr, wi - hi))
    }

    #[inline]
    fn center(&self) -> Complex<f32> {
        let o = unsafe { std::slice::from_raw_parts(self.out.as_ptr() as *const Complex<f32>, M) };
        Complex::new(o[M / 2].re, -o[M / 2].im)
    }

    /// Bins `from..to` (below 16384) of the half spectrum of `x` (zero-padded).
    pub fn rfft_bins(&mut self, x: &[f32], from: usize, to: usize) -> impl Iterator<Item = Complex<f32>> + '_ {
        unsafe { self.transform(x) };
        (from..to).map(|k| self.post1(k).0)
    }

    /// `x` (zero-padded) -> half spectrum `spec[0..=32768]`.
    pub fn rfft(&mut self, x: &[f32], spec: &mut [Complex<f32>]) {
        let spec = &mut spec[..M + 1];
        unsafe {
            self.transform(x);
            for k in 0..4 {
                (spec[k], spec[M - k]) = self.post1(k);
            }
            let sp = spec.as_mut_ptr() as *mut f32;
            for k in (4..M / 2).step_by(4) {
                let [ar, ai, br, bi] = self.post4(k);
                v128_store(sp.add(2 * k) as *mut v128, u32x4_shuffle::<0, 4, 1, 5>(ar, ai));
                v128_store(sp.add(2 * k + 4) as *mut v128, u32x4_shuffle::<2, 6, 3, 7>(ar, ai));
                let r = M - k - 3;
                v128_store(sp.add(2 * r) as *mut v128, u32x4_shuffle::<3, 7, 2, 6>(br, bi));
                v128_store(sp.add(2 * r + 4) as *mut v128, u32x4_shuffle::<1, 5, 0, 4>(br, bi));
            }
        }
        spec[M / 2] = self.center();
    }

}
