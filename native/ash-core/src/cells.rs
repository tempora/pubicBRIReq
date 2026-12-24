//! Closed form of the LF high-pass on 256-sample HRIR cells.
//!
//! Past lag 0 the filter's impulse response (autocorrelation, for the
//! zero-phase filter) is a combination of a few decaying modes, so
//! `g(n - k) = q(n) . w(k)` with a handful of terms. Filtering a cell then
//! takes one running sum per mode from either side instead of a recursion,
//! and everything after the cell is `nb` mode amplitudes.

use crate::fft::{Complex, FftCache};
use crate::session::HRIR;

/// Bins (of 65536) reached by the part of the tail left out of `body`.
pub const LF_BINS: usize = 4096;
pub const BODY: usize = 2 * HRIR;
const N: usize = 65536;
const MAX_MODES: usize = 16;
/// Cells filtered at once.
const LANES: usize = 4;

/// One sample through the cascade (transposed direct form II, f64).
fn step(sos: &[f64], z: &mut [f64], mut x: f64) -> f64 {
    for (s, z) in sos.chunks_exact(5).zip(z.chunks_exact_mut(2)) {
        let y = s[0] * x + z[0];
        z[0] = s[1] * x - s[3] * y + z[1];
        z[1] = s[2] * x - s[4] * y;
        x = y;
    }
    x
}

/// Samples until every mode of the cascade has decayed by 260 dB.
pub fn ring_len(sos: &[f64]) -> usize {
    decay_len(sos, 30.0).clamp(HRIR, N - HRIR)
}

/// Nepers in 200 dB: how far away input may be before filters ignore it.
pub const DECAY: f64 = 23.0;

/// Samples until every mode of the cascade has decayed by `nepers`.
pub fn decay_len(sos: &[f64], nepers: f64) -> usize {
    let radius = sos.chunks_exact(5).fold(0.0f64, |m, s| {
        let q = s[3] * s[3] - 4.0 * s[4];
        m.max(if q < 0.0 { s[4].sqrt() } else { (s[3].abs() + q.sqrt()) / 2.0 })
    });
    (-nepers / radius.ln()) as usize
}

use lanes::{add, load, mul, splat, store, transpose, unpack, V};

/// Four f32 lanes, one per cell.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod lanes {
    use core::arch::wasm32::*;
    pub use core::arch::wasm32::{f32x4_add as add, f32x4_mul as mul, f32x4_splat as splat};
    pub type V = v128;
    #[inline(always)]
    pub fn load(x: &[f32]) -> V {
        let x: &[f32; 4] = x.first_chunk().unwrap();
        unsafe { v128_load(x.as_ptr().cast()) }
    }
    #[inline(always)]
    pub fn store(x: &mut [f32], v: V) {
        let x: &mut [f32; 4] = x.first_chunk_mut().unwrap();
        unsafe { v128_store(x.as_mut_ptr().cast(), v) }
    }
    #[inline(always)]
    pub fn transpose(v: [V; 4]) -> [V; 4] {
        let (a, b) = (i32x4_shuffle::<0, 4, 1, 5>(v[0], v[1]), i32x4_shuffle::<2, 6, 3, 7>(v[0], v[1]));
        let (c, d) = (i32x4_shuffle::<0, 4, 1, 5>(v[2], v[3]), i32x4_shuffle::<2, 6, 3, 7>(v[2], v[3]));
        [
            i64x2_shuffle::<0, 2>(a, c),
            i64x2_shuffle::<1, 3>(a, c),
            i64x2_shuffle::<0, 2>(b, d),
            i64x2_shuffle::<1, 3>(b, d),
        ]
    }
    #[inline(always)]
    pub fn unpack(v: V) -> [f32; 4] {
        [f32x4_extract_lane::<0>(v), f32x4_extract_lane::<1>(v), f32x4_extract_lane::<2>(v), f32x4_extract_lane::<3>(v)]
    }
}
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
mod lanes {
    pub type V = [f32; 4];
    pub fn add(a: V, b: V) -> V {
        std::array::from_fn(|i| a[i] + b[i])
    }
    pub fn mul(a: V, b: V) -> V {
        std::array::from_fn(|i| a[i] * b[i])
    }
    pub fn splat(a: f32) -> V {
        [a; 4]
    }
    pub fn load(x: &[f32]) -> V {
        *x.first_chunk().unwrap()
    }
    pub fn store(x: &mut [f32], v: V) {
        x[..4].copy_from_slice(&v);
    }
    pub fn transpose(v: [V; 4]) -> [V; 4] {
        std::array::from_fn(|r| std::array::from_fn(|c| v[c][r]))
    }
    pub fn unpack(v: V) -> V {
        v
    }
}

fn row<const NB: usize>(t: &[[f32; MAX_MODES]], n: usize) -> &[f32; NB] {
    t[n].first_chunk().unwrap()
}

pub struct HpModel {
    pub key: Vec<f64>,
    pub nb: usize,
    fb: bool,
    /// `[256][16]`: basis `q(n)`, `w(n) = M^-n a` and `u(n) = M^n a`, where
    /// `q(n + 1) = q(n) M` and `g(n) = q(n) . a`.
    q: Vec<[f32; MAX_MODES]>,
    w: Vec<[f32; MAX_MODES]>,
    u: Vec<[f32; MAX_MODES]>,
    /// `g(0) - q(0) . a`.
    direct: f32,
    /// `[nb][nb]`: `M^256`.
    carry: Vec<f32>,
    /// `[nb][len]`: `q`, orthonormal over its length, one mode per row.
    pub tail: Vec<Vec<f32>>,
}

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(a, b)| a * b).sum()
}

/// `a x = b` by Gauss-Jordan elimination, `[n][n]` row-major.
fn solve(a: &[f64], b: &[f64]) -> Vec<f64> {
    let n = b.len();
    let mut m: Vec<Vec<f64>> = (0..n).map(|r| [&a[r * n..(r + 1) * n], &b[r..r + 1]].concat()).collect();
    for c in 0..n {
        let p = (c..n).max_by(|&x, &y| m[x][c].abs().total_cmp(&m[y][c].abs())).unwrap();
        m.swap(c, p);
        let pivot = m[c].clone();
        for (r, row) in m.iter_mut().enumerate() {
            if r != c {
                let f = row[c] / pivot[c];
                row.iter_mut().zip(&pivot).for_each(|(v, p)| *v -= f * p);
            }
        }
    }
    (0..n).map(|r| m[r][n] / m[r][r]).collect()
}

impl HpModel {
    pub fn key(sos: &[f64], fb: bool) -> Vec<f64> {
        let mut key = sos.to_vec();
        key.push(fb as u8 as f64);
        key
    }

    pub fn new(sos: &[f64], fb: bool) -> HpModel {
        // Response to `x0` at sample 0 from state `z`, then (zero-phase) the
        // backward pass.
        let len = ring_len(sos);
        let ring = |mut z: Vec<f64>, x0: f64| -> Vec<f64> {
            let mut y: Vec<f64> = (0..=len).map(|n| step(sos, &mut z, if n == 0 { x0 } else { 0.0 })).collect();
            if fb {
                z.fill(0.0);
                y.iter_mut().rev().for_each(|v| *v = step(sos, &mut z, *v));
            }
            y
        };
        let ns = sos.len() / 5 * 2;
        let mut basis: Vec<Vec<f64>> = Vec::new();
        // The second state of a first-order section is never set.
        for j in (0..ns).filter(|j| j % 2 == 0 || sos[j / 2 * 5 + 2] != 0.0 || sos[j / 2 * 5 + 4] != 0.0) {
            let mut y = ring((0..ns).map(|i| (i == j) as u8 as f64).collect(), 0.0);
            let size = dot(&y, &y).sqrt();
            for _ in 0..2 {
                for q in &basis {
                    let a = dot(&y, q);
                    y.iter_mut().zip(q).for_each(|(y, q)| *y -= a * q);
                }
            }
            let rest = dot(&y, &y).sqrt();
            if rest > 1e-12 * size {
                y.iter_mut().for_each(|v| *v /= rest);
                basis.push(y);
            }
        }
        let nb = basis.len();
        let m: Vec<f64> = (0..nb * nb).map(|i| dot(&basis[i / nb][..len], &basis[i % nb][1..])).collect();
        let g = ring(vec![0.0; ns], 1.0);
        let next: Vec<f64> = basis.iter().map(|q| dot(&q[..len], &g[1..])).collect();
        let a = solve(&m, &next);
        let mul = |v: &[f64]| -> Vec<f64> { (0..nb).map(|r| dot(&m[r * nb..(r + 1) * nb], v)).collect() };

        let (mut q, mut w, mut u) = (Vec::new(), Vec::new(), Vec::new());
        let (mut wn, mut un) = (a.clone(), a.clone());
        for n in 0..HRIR {
            q.push(std::array::from_fn(|b| basis.get(b).map_or(0.0, |q| q[n] as f32)));
            w.push(std::array::from_fn(|b| wn.get(b).map_or(0.0, |&v| v as f32)));
            u.push(std::array::from_fn(|b| un.get(b).map_or(0.0, |&v| v as f32)));
            wn = solve(&m, &wn);
            un = mul(&un);
        }
        let mut carry = vec![0.0f32; nb * nb];
        for c in 0..nb {
            let mut v: Vec<f64> = (0..nb).map(|r| (r == c) as u8 as f64).collect();
            for _ in 0..HRIR {
                v = mul(&v);
            }
            (0..nb).for_each(|r| carry[r * nb + c] = v[r] as f32);
        }
        let direct = g[0] - basis.iter().zip(&a).map(|(b, a)| b[0] * a).sum::<f64>();
        HpModel {
            key: Self::key(sos, fb),
            nb,
            fb,
            q,
            w,
            u,
            direct: direct as f32,
            carry,
            tail: basis.iter().map(|b| b.iter().map(|&v| v as f32).collect()).collect(),
        }
    }

    /// `[nb]`: low bins of each mode minus the tapered part that is in `body`.
    pub fn lf_spectra(&self, cache: &mut FftCache) -> Vec<Vec<Complex<f32>>> {
        let mut spec = vec![Complex::new(0.0f32, 0.0); N / 2 + 1];
        self.tail
            .iter()
            .map(|t| {
                let mut rest = vec![0.0f32; HRIR + t.len()];
                rest[HRIR..].copy_from_slice(t);
                rest[HRIR..].iter_mut().take(HRIR).enumerate().for_each(|(i, v)| *v *= 1.0 - taper(i));
                cache.rfft_c(&rest, N, &mut spec);
                spec[..LF_BINS].to_vec()
            })
            .collect()
    }

    /// Filter cells `x[k * 256..]`, k = 0..n, into
    /// `out[k * (256 + nb)..]` = 256 samples, then `nb` mode amplitudes.
    pub fn filter(&self, x: &[f32], out: &mut [f32]) {
        let stride = HRIR + self.nb;
        for (x, out) in x.chunks(LANES * HRIR).zip(out.chunks_mut(LANES * stride)) {
            let mut lanes = [splat(0.0); HRIR];
            for (n, v) in lanes.chunks_exact_mut(4).enumerate() {
                let t = transpose(std::array::from_fn(|l| x.get(l * HRIR + 4 * n..).map_or(splat(0.0), load)));
                v.copy_from_slice(&t);
            }
            let amps = match self.nb {
                0..=4 => self.filter_n::<4>(&mut lanes),
                5..=8 => self.filter_n::<8>(&mut lanes),
                _ => self.filter_n::<MAX_MODES>(&mut lanes),
            };
            for (n, v) in lanes.chunks_exact(4).enumerate() {
                let t = transpose([v[0], v[1], v[2], v[3]]);
                for (out, t) in out.chunks_exact_mut(stride).zip(t) {
                    store(&mut out[4 * n..], t);
                }
            }
            for (b, v) in amps[..self.nb].iter().enumerate() {
                for (out, v) in out.chunks_exact_mut(stride).zip(unpack(*v)) {
                    out[HRIR + b] = v;
                }
            }
        }
    }

    /// `out(n) = direct x(n) + q(n) . before + w(n) . after`, where `before`
    /// sums `w(k) x(k)` over k <= n and `after` sums `q(k) x(k)` over k > n.
    #[inline(always)]
    fn filter_n<const NB: usize>(&self, y: &mut [V; HRIR]) -> [V; MAX_MODES] {
        let zero = splat(0.0);
        let (mut before, mut after) = ([zero; NB], [zero; NB]);
        let mut tail = [zero; HRIR]; // w(n) . after
        if self.fb {
            for (n, (x, t)) in y.iter().zip(&mut tail).enumerate().rev() {
                let (q, w, u) = (row::<NB>(&self.q, n), row::<NB>(&self.w, n), row::<NB>(&self.u, n));
                for b in 0..NB {
                    *t = add(*t, mul(splat(w[b]), after[b]));
                    after[b] = add(after[b], mul(splat(q[b]), *x));
                    // The filter sees the cell mirrored around sample 0.
                    if n > 0 {
                        before[b] = add(before[b], mul(splat(u[b]), *x));
                    }
                }
            }
        }
        let direct = splat(self.direct);
        for (n, (y, t)) in y.iter_mut().zip(&tail).enumerate() {
            let (q, w) = (row::<NB>(&self.q, n), row::<NB>(&self.w, n));
            let x = *y;
            let mut s = add(*t, mul(direct, x));
            for b in 0..NB {
                before[b] = add(before[b], mul(splat(w[b]), x));
                s = add(s, mul(splat(q[b]), before[b]));
            }
            *y = s;
        }
        std::array::from_fn(|r| {
            (0..NB.min(self.nb)).fold(zero, |s, c| match self.carry.get(r * self.nb + c) {
                Some(&m) if r < self.nb => add(s, mul(splat(m), before[c])),
                _ => s,
            })
        })
    }

    /// 512-sample body for `dfsoa`: the head plus the Hann-tapered tail.
    pub fn body(&self, y: &[f32], out: &mut [f32]) {
        let (head, tail) = out[..BODY].split_at_mut(HRIR);
        head.copy_from_slice(&y[..HRIR]);
        tail.fill(0.0);
        for (&c, mode) in y[HRIR..].iter().zip(&self.tail) {
            tail.iter_mut().zip(mode).for_each(|(t, &m)| *t += c * m);
        }
        tail.iter_mut().enumerate().for_each(|(i, t)| *t *= taper(i));
    }
}

fn taper(i: usize) -> f32 {
    (0.5 + 0.5 * (std::f64::consts::PI * i as f64 / HRIR as f64).cos()) as f32
}
