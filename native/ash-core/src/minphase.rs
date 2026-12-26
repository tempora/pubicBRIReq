//! Minimum-phase FIR of the inverse calibration curve as a function of the
//! calibration factor. The log spectrum is `factor * a + c`: the cepstral
//! fold is linear, so `a` and `c` are folded once and a new factor costs one
//! complex exponential and one inverse transform (tests/ash-warm.lean).

use crate::fft::*;
use crate::session::DF_NF;
use crate::spectrum::{hann_window_value, min_phase_from_ln};

/// ln(1e-8), the level floor of `min_phase_from_ln`.
const LN_FLOOR: f64 = -18.420680743952367;

pub struct FactorBasis {
    fir_len: usize,
    simple: bool,
    /// Length of the partial transforms, at least `fir_len`.
    m: usize,
    /// Folded log spectra, `[r][m]` with bin `k = (DF_NF / m) * q + r`, for the
    /// remainders up to half; the others are their conjugates.
    a: Vec<Complex<f32>>,
    c: Vec<Complex<f32>>,
    /// Both curves (ln), if the floor can apply for some factor in 0..1.
    floored: Option<(Vec<f64>, Vec<f64>)>,
}

/// `[r][fir_len]`: twiddle, window and scale of each partial transform. They
/// depend on nothing else, so they outlive the basis.
pub struct Twiddles {
    fir_len: usize,
    simple: bool,
    tw: Vec<Complex<f32>>,
}

impl Twiddles {
    fn new(fir_len: usize, simple: bool) -> Twiddles {
        let step = DF_NF / split_len(fir_len);
        let fade = if simple { 0 } else { fir_len / 4 };
        let len = fir_len - fade;
        let window: Vec<f64> = (0..fir_len)
            .map(|n| if n < fade { 1.0 } else { hann_window_value(2.0 * len as f64, (len + n - fade) as f64) } / DF_NF as f64)
            .collect();
        let tw = (0..=step / 2)
            .flat_map(|r| {
                let twice = if r == 0 || r == step / 2 { 1.0 } else { 2.0 };
                window.iter().enumerate().map(move |(n, w)| {
                    let (s, c) = (std::f64::consts::TAU * (n * r) as f64 / DF_NF as f64).sin_cos();
                    Complex::new((twice * w * c) as f32, (twice * w * s) as f32)
                })
            })
            .collect();
        Twiddles { fir_len, simple, tw }
    }
}

/// Length of the partial transforms.
fn split_len(fir_len: usize) -> usize {
    next_pow2(fir_len).max(4096)
}

/// Log magnitude -> log spectrum of the minimum-phase filter.
fn fold(cache: &mut Fft64Cache, ln: &[f64]) -> Vec<Complex<f64>> {
    let half = DF_NF / 2;
    let mut spec: Vec<_> = ln.iter().map(|&v| Complex::new(v, 0.0)).collect();
    let mut time = vec![0.0f64; DF_NF];
    cache.irfft(&mut spec, &mut time);
    time[1..half].iter_mut().for_each(|v| *v *= 2.0);
    time[half + 1..].fill(0.0);
    cache.rfft(&mut time, &mut spec);
    spec
}

impl FactorBasis {
    /// `a`, `c`: half spectra (ln); `c` may be empty.
    pub fn new(cache: &mut Fft64Cache, a: Vec<f64>, c: Vec<f64>, fir_len: usize, simple: bool) -> FactorBasis {
        let m = split_len(fir_len);
        let step = DF_NF / m;
        // Linear in the factor, so the ends of 0..1 bound every bin.
        let at = |k: usize| c.get(k).copied().unwrap_or(0.0);
        let safe = a.iter().enumerate().all(|(k, &v)| at(k) >= LN_FLOOR && v + at(k) >= LN_FLOOR);
        let mut split = |ln: &[f64]| -> Vec<Complex<f32>> {
            if ln.is_empty() {
                return Vec::new();
            }
            let spec = fold(cache, ln);
            (0..=step / 2)
                .flat_map(|r| (0..m).map(move |q| step * q + r))
                .map(|k| if k <= DF_NF / 2 { spec[k] } else { spec[DF_NF - k].conj() })
                .map(|z| Complex::new(z.re as f32, z.im as f32))
                .collect()
        };
        let (sa, sc) = (split(&a), split(&c));
        FactorBasis { fir_len, simple, m, a: sa, c: sc, floored: (!safe).then_some((a, c)) }
    }

    /// From `a` as already folded and split elsewhere (js/ash-webgpu.js).
    pub fn from_split(a: &[Complex<f32>], fir_len: usize, simple: bool) -> FactorBasis {
        FactorBasis { fir_len, simple, m: split_len(fir_len), a: a.to_vec(), c: Vec::new(), floored: None }
    }

    pub fn fir(&self, cache: &mut FftCache, cache64: &mut Fft64Cache, twiddles: &mut Option<Twiddles>, factor: f64) -> Vec<f32> {
        let mut out = vec![0.0f32; self.fir_len];
        if let Some((a, c)) = &self.floored {
            let ln: Vec<f64> = a.iter().enumerate().map(|(k, v)| v * factor + c.get(k).copied().unwrap_or(0.0)).collect();
            min_phase_from_ln(cache64, &ln, DF_NF, self.fir_len, self.simple, &mut out);
            return out;
        }
        if !twiddles.as_ref().is_some_and(|t| (t.fir_len, t.simple) == (self.fir_len, self.simple)) {
            *twiddles = Some(Twiddles::new(self.fir_len, self.simple));
        }
        // The first `m` outputs of the full transform, from one transform of
        // length `m` per remainder.
        let mut part = vec![Complex::new(0.0f32, 0.0); self.m];
        for (r, tw) in twiddles.as_ref().unwrap().tw.chunks_exact(self.fir_len).enumerate() {
            let at = r * self.m..(r + 1) * self.m;
            let c = if self.c.is_empty() { &[][..] } else { &self.c[at.clone()] };
            exp_line(&self.a[at], c, factor as f32, &mut part);
            cache.ifft_c(&mut part);
            add_real_product(&part, tw, &mut out);
        }
        out
    }
}

/// `out += re(y * tw)`
fn add_real_product(y: &[Complex<f32>], tw: &[Complex<f32>], out: &mut [f32]) {
    for ((o, y), t) in out.iter_mut().zip(y).zip(tw) {
        *o += y.re * t.re - y.im * t.im;
    }
}

/// `out = exp(a * factor + c)`, `c` empty = 0.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn exp_line(a: &[Complex<f32>], c: &[Complex<f32>], factor: f32, out: &mut [Complex<f32>]) {
    for (i, (o, a)) in out.iter_mut().zip(a).enumerate() {
        *o = (a * factor + c.get(i).copied().unwrap_or_default()).exp();
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn exp_line(a: &[Complex<f32>], c: &[Complex<f32>], factor: f32, out: &mut [Complex<f32>]) {
    use core::arch::wasm32::*;
    let k = f32x4_splat(factor);
    let load = |z: &[Complex<f32>]| unsafe {
        let p = z.as_ptr().cast::<v128>();
        (v128_load(p), v128_load(p.add(1)))
    };
    // The lengths are multiples of 4096.
    for (i, (o, a)) in out.chunks_exact_mut(4).zip(a.chunks_exact(4)).enumerate() {
        let (mut x, mut y) = load(a);
        (x, y) = (f32x4_mul(x, k), f32x4_mul(y, k));
        if !c.is_empty() {
            let (cx, cy) = load(&c[4 * i..4 * i + 4]);
            (x, y) = (f32x4_add(x, cx), f32x4_add(y, cy));
        }
        let (re, im) = crate::cexp::cexp4(i32x4_shuffle::<0, 2, 4, 6>(x, y), i32x4_shuffle::<1, 3, 5, 7>(x, y));
        unsafe {
            let p = o.as_mut_ptr().cast::<v128>();
            v128_store(p, i32x4_shuffle::<0, 4, 1, 5>(re, im));
            v128_store(p.add(1), i32x4_shuffle::<2, 6, 3, 7>(re, im));
        }
    }
}
