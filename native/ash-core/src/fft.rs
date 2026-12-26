//! High-performance FFT engine backed by `rustfft` + `realfft` (with WASM
//! SIMD128 kernels when compiled with `--features wasm_simd`), plus a
//! L1-cache-resident pruned 256->65536 real FFT for short HRIR transforms.
//!
//! All scratch buffers live inside `FftCache` / `Fft64Cache` so steady-state
//! transforms perform zero heap allocations.

use std::collections::HashMap;
use std::sync::Arc;

use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use rustfft::{Fft, FftPlanner};

pub use rustfft::num_complex::Complex;

pub fn next_pow2(n: usize) -> usize {
    if n <= 1 {
        return 1;
    }
    n.next_power_of_two()
}

/// Real transform length for a convolution of `len` samples.
pub fn conv_len(len: usize) -> usize {
    let n = next_pow2(len).max(2);
    // 9/16 and 3/4 of it, from lengths where the odd factor pays off.
    if n < 8192 {
        return n;
    }
    [n / 16 * 9, n / 4 * 3, n].into_iter().find(|&m| m >= len).unwrap()
}

/// Pruned 256-sample (zero-padded to 65536) real FFT helper.
///
/// Decomposes k = 256*q + r (q in 0..128, r in 0..256):
/// - r = 0: one 256-pt real FFT gives k = 256*q (q = 0..=128, incl. DC & Nyq).
/// - r = 1..128: one 256-pt complex FFT of x[n] * W_65536^(n*r) gives
///   q = 0..128 -> X[256*q + r] and
///   q = 128..256 -> conj(X[256*(255-q) + (256-r)]).
/// - r = 128: one 256-pt complex FFT of x[n] * W_65536^(n*128) gives
///   q = 0..128 -> X[256*q + 128].
///
/// Working set is 256 complex f32s (2 KB, L1 resident), skipping butterflies
/// over 65,280 trailing zeros.
pub struct Pruned256To65536 {
    fft256: Arc<dyn Fft<f32>>,
    rfft256: Arc<dyn RealToComplex<f32>>,
    /// Contiguous twiddle tables [128][256] for r = 1..=128, n = 0..256.
    tw_re: Vec<f32>,
    tw_im: Vec<f32>,
    work: [Complex<f32>; 256],
    scratch: Vec<Complex<f32>>,
    r_in: [f32; 256],
    r_out: [Complex<f32>; 129],
    r_scratch: Vec<Complex<f32>>,
}

impl Pruned256To65536 {
    pub fn new(c_planner: &mut FftPlanner<f32>, r_planner: &mut RealFftPlanner<f32>) -> Self {
        let fft256 = c_planner.plan_fft_forward(256);
        let rfft256 = r_planner.plan_fft_forward(256);
        let scratch_len = fft256.get_inplace_scratch_len();
        let r_scratch_len = rfft256.get_scratch_len();
        let mut tw_re = vec![0f32; 128 * 256];
        let mut tw_im = vec![0f32; 128 * 256];
        // Build full 65536-pt unit-circle lookup from one quarter-turn (16384 sin_cos).
        let mut base_re = vec![0f32; 65536];
        let mut base_im = vec![0f32; 65536];
        let step = -2.0 * std::f64::consts::PI / 65536.0;
        for k in 0..16384usize {
            let (s, c) = (step * k as f64).sin_cos();
            let (cf, sf) = (c as f32, s as f32);
            base_re[k] = cf;
            base_im[k] = sf;
            base_re[k + 16384] = sf;
            base_im[k + 16384] = -cf;
            base_re[k + 32768] = -cf;
            base_im[k + 32768] = -sf;
            base_re[k + 49152] = -sf;
            base_im[k + 49152] = cf;
        }
        for r in 1..=128usize {
            let row = (r - 1) * 256;
            for n in 0..256usize {
                let idx = (n * r) & 65535;
                tw_re[row + n] = base_re[idx];
                tw_im[row + n] = base_im[idx];
            }
        }
        Pruned256To65536 {
            fft256,
            rfft256,
            tw_re,
            tw_im,
            work: [Complex::new(0.0, 0.0); 256],
            scratch: vec![Complex::new(0.0, 0.0); scratch_len],
            r_in: [0.0f32; 256],
            r_out: [Complex::new(0.0, 0.0); 129],
            r_scratch: vec![Complex::new(0.0, 0.0); r_scratch_len],
        }
    }

    #[inline]
    fn prepare_row(&mut self, x: &[f32; 256], r_idx: usize) {
        let row = r_idx * 256;
        let tr = &self.tw_re[row..row + 256];
        let ti = &self.tw_im[row..row + 256];
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        unsafe {
            use core::arch::wasm32::*;
            let xp = x.as_ptr();
            let trp = tr.as_ptr();
            let tip = ti.as_ptr();
            let wp = self.work.as_mut_ptr() as *mut f32;
            let mut n = 0usize;
            while n < 256 {
                let vx = v128_load(xp.add(n) as *const v128);
                let vr = f32x4_mul(vx, v128_load(trp.add(n) as *const v128));
                let vi = f32x4_mul(vx, v128_load(tip.add(n) as *const v128));
                let lo = i32x4_shuffle::<0, 4, 1, 5>(vr, vi);
                let hi = i32x4_shuffle::<2, 6, 3, 7>(vr, vi);
                v128_store(wp.add(2 * n) as *mut v128, lo);
                v128_store(wp.add(2 * n + 4) as *mut v128, hi);
                n += 4;
            }
            return;
        }
        #[allow(unreachable_code)]
        for n in 0..256 {
            let v = x[n];
            self.work[n] = Complex::new(v * tr[n], v * ti[n]);
        }
    }

    /// Accumulate `10 * log10(max(|X[k]|^2, 1e-24))` for a 256-sample real
    /// signal into a transposed 32769-bin accumulator:
    /// - `sum_db_t[0..129]` holds r = 0, q = 0..=128 (k = 256*q).
    /// - `sum_db_t[129 + (r-1)*256 + q]` for r in 1..128 holds k = 256*q + r
    ///   for q in 0..128 and k = 256*(255-q) + (256-r) for q in 128..256.
    /// - `sum_db_t[129 + 127*256 + q]` for q in 0..128 holds k = 256*q + 128.
    pub fn accum_pow_db_transposed(&mut self, x: &[f32], sum_db_t: &mut [f64; 32769]) {
        let mut x256 = [0.0f32; 256];
        let m = x.len().min(256);
        x256[..m].copy_from_slice(&x[..m]);

        // r = 0: 256-pt real FFT -> 129 bins
        self.r_in.copy_from_slice(&x256);
        let _ = self
            .rfft256
            .process_with_scratch(&mut self.r_in, &mut self.r_out, &mut self.r_scratch);
        crate::dsp::accum_spec_pow_db(&self.r_out, &mut sum_db_t[0..129]);

        // r = 1..128 (127 rows of 256 bins)
        for r in 1..128usize {
            self.prepare_row(&x256, r - 1);
            self.fft256
                .process_with_scratch(&mut self.work, &mut self.scratch);
            let off = 129 + (r - 1) * 256;
            crate::dsp::accum_spec_pow_db(&self.work, &mut sum_db_t[off..off + 256]);
        }

        // r = 128 (128 bins: q = 0..128)
        self.prepare_row(&x256, 127);
        self.fft256
            .process_with_scratch(&mut self.work, &mut self.scratch);
        let off = 129 + 127 * 256;
        crate::dsp::accum_spec_pow_db(&self.work[..128], &mut sum_db_t[off..off + 128]);
    }

    /// Untranspose `sum_db_t` back into linear bin order `0..32769`, optionally
    /// dividing by `denom` and writing to `out: &mut [f32]`.
    pub fn untranspose_db(sum_db_t: &[f64; 32769], inv_denom: f64, out: &mut [f32]) {
        for q in 0..=128usize {
            out[256 * q] = (sum_db_t[q] * inv_denom) as f32;
        }
        for r in 1..128usize {
            let off = 129 + (r - 1) * 256;
            for q in 0..128usize {
                out[256 * q + r] = (sum_db_t[off + q] * inv_denom) as f32;
            }
            for q in 128..256usize {
                let k = 256 * (255 - q) + (256 - r);
                out[k] = (sum_db_t[off + q] * inv_denom) as f32;
            }
        }
        let off = 129 + 127 * 256;
        for q in 0..128usize {
            out[256 * q + 128] = (sum_db_t[off + q] * inv_denom) as f32;
        }
    }
}

pub struct FftCache {
    c_planner: FftPlanner<f32>,
    r_planner: RealFftPlanner<f32>,
    c_fwd: HashMap<usize, Arc<dyn Fft<f32>>>,
    c_inv: HashMap<usize, Arc<dyn Fft<f32>>>,
    r_fwd: HashMap<usize, Arc<dyn RealToComplex<f32>>>,
    r_inv: HashMap<usize, Arc<dyn ComplexToReal<f32>>>,
    // Reusable scratch (zero allocations in hot loops)
    in_buf: Vec<f32>,
    c_buf: Vec<Complex<f32>>,
    spec_buf: Vec<Complex<f32>>,
    input_buf: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
    pruned_256: Option<Box<Pruned256To65536>>,
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    rfft64k: Option<Box<crate::rfft64k::Rfft64k>>,
}

impl Default for FftCache {
    fn default() -> Self {
        FftCache {
            c_planner: FftPlanner::new(),
            r_planner: RealFftPlanner::new(),
            c_fwd: HashMap::new(),
            c_inv: HashMap::new(),
            r_fwd: HashMap::new(),
            r_inv: HashMap::new(),
            in_buf: Vec::new(),
            c_buf: Vec::new(),
            spec_buf: Vec::new(),
            input_buf: Vec::new(),
            scratch: Vec::new(),
            pruned_256: None,
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            rfft64k: None,
        }
    }
}

impl FftCache {
    pub fn pruned_256(&mut self) -> &mut Pruned256To65536 {
        if self.pruned_256.is_none() {
            let p = Pruned256To65536::new(&mut self.c_planner, &mut self.r_planner);
            self.pruned_256 = Some(Box::new(p));
        }
        self.pruned_256.as_mut().unwrap()
    }

    pub fn plan_r2c(&mut self, n: usize) -> Arc<dyn RealToComplex<f32>> {
        if let Some(p) = self.r_fwd.get(&n) {
            return Arc::clone(p);
        }
        let p = self.r_planner.plan_fft_forward(n);
        self.r_fwd.insert(n, Arc::clone(&p));
        p
    }

    pub fn plan_c2r(&mut self, n: usize) -> Arc<dyn ComplexToReal<f32>> {
        if let Some(p) = self.r_inv.get(&n) {
            return Arc::clone(p);
        }
        let p = self.r_planner.plan_fft_inverse(n);
        self.r_inv.insert(n, Arc::clone(&p));
        p
    }

    fn plan_c(&mut self, n: usize, inverse: bool) -> Arc<dyn Fft<f32>> {
        let map = if inverse { &mut self.c_inv } else { &mut self.c_fwd };
        if let Some(p) = map.get(&n) {
            return Arc::clone(p);
        }
        let p = if inverse {
            self.c_planner.plan_fft_inverse(n)
        } else {
            self.c_planner.plan_fft_forward(n)
        };
        map.insert(n, Arc::clone(&p));
        p
    }

    /// Release large scratch vectors (keeps lightweight cached plans).
    pub fn shrink_scratch(&mut self) {
        self.in_buf = Vec::new();
        self.c_buf = Vec::new();
        self.spec_buf = Vec::new();
        self.input_buf = Vec::new();
        self.scratch = Vec::new();
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        if let Some(r) = self.rfft64k.as_mut() {
            r.shrink();
        }
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    pub fn rfft64k(&mut self) -> &mut crate::rfft64k::Rfft64k {
        let planner = &mut self.c_planner;
        self.rfft64k
            .get_or_insert_with(|| Box::new(crate::rfft64k::Rfft64k::new(planner)))
    }

    /// In-place split-complex FFT (compatible with FFI `fft_forward`).
    pub fn fft(&mut self, re: &mut [f32], im: &mut [f32], inverse: bool) {
        let n = re.len();
        if n <= 1 {
            return;
        }
        let plan = self.plan_c(n, inverse);
        if self.c_buf.len() < n {
            self.c_buf.resize(n, Complex::new(0.0, 0.0));
        }
        let scratch_len = plan.get_inplace_scratch_len();
        if self.scratch.len() < scratch_len {
            self.scratch.resize(scratch_len, Complex::new(0.0, 0.0));
        }
        let cbuf = &mut self.c_buf[..n];
        for i in 0..n {
            cbuf[i] = Complex::new(re[i], im[i]);
        }
        plan.process_with_scratch(cbuf, &mut self.scratch[..scratch_len]);
        if inverse {
            let s = 1.0 / n as f32;
            for i in 0..n {
                re[i] = cbuf[i].re * s;
                im[i] = cbuf[i].im * s;
            }
        } else {
            for i in 0..n {
                re[i] = cbuf[i].re;
                im[i] = cbuf[i].im;
            }
        }
    }

    /// In-place inverse of a complex spectrum (unnormalized).
    pub fn ifft_c(&mut self, buf: &mut [Complex<f32>]) {
        let plan = self.plan_c(buf.len(), true);
        let len = plan.get_inplace_scratch_len();
        if self.scratch.len() < len {
            self.scratch.resize(len, Complex::new(0.0, 0.0));
        }
        plan.process_with_scratch(buf, &mut self.scratch[..len]);
    }

    /// Real-to-complex FFT of `x` (zero-padded to `n`) -> `out` (length n/2+1).
    /// Zero allocations once scratch is warm.
    pub fn rfft_c(&mut self, x: &[f32], n: usize, out: &mut [Complex<f32>]) {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        if n == crate::rfft64k::N {
            self.rfft64k().rfft(x, out);
            return;
        }
        let plan = self.plan_r2c(n);
        if self.in_buf.len() < n {
            self.in_buf.resize(n, 0.0);
        }
        let m = x.len().min(n);
        self.in_buf[..m].copy_from_slice(&x[..m]);
        if m < n {
            self.in_buf[m..n].fill(0.0);
        }
        let scratch_len = plan.get_scratch_len();
        if self.scratch.len() < scratch_len {
            self.scratch.resize(scratch_len, Complex::new(0.0, 0.0));
        }
        let _ = plan.process_with_scratch(
            &mut self.in_buf[..n],
            &mut out[..n / 2 + 1],
            &mut self.scratch[..scratch_len],
        );
    }

    /// Complex-to-real inverse FFT (UNNORMALIZED, scaled by `n`).
    /// Modifies `spec` in place (forces DC/Nyquist imag to 0 as required by realfft).
    pub fn irfft_c_unnorm(&mut self, spec: &mut [Complex<f32>], n: usize, out: &mut [f32]) {
        let plan = self.plan_c2r(n);
        let half = n / 2;
        spec[0].im = 0.0;
        spec[half].im = 0.0;
        let scratch_len = plan.get_scratch_len();
        if self.scratch.len() < scratch_len {
            self.scratch.resize(scratch_len, Complex::new(0.0, 0.0));
        }
        let _ = plan.process_with_scratch(
            &mut spec[..half + 1],
            &mut out[..n],
            &mut self.scratch[..scratch_len],
        );
    }

    /// Complex-to-real inverse FFT (normalized by 1/n).
    pub fn irfft_c(&mut self, spec: &mut [Complex<f32>], n: usize, out: &mut [f32]) {
        self.irfft_c_unnorm(spec, n, out);
        let inv_n = 1.0 / n as f32;
        crate::dsp::scale_f32_inplace(&mut out[..n], inv_n);
    }

    /// Planned real convolution using pre-scaled `ConvPlan` (`1/n` already folded
    /// into `plan.spec`), zero heap allocations. Writes `plan.n` samples into `full_out`.
    pub fn convolve_real_c(&mut self, a: &[f32], plan: &ConvPlan, full_out: &mut [f32]) -> usize {
        let half = plan.n / 2 + 1;
        let mut spec = std::mem::take(&mut self.input_buf);
        if spec.len() < half {
            spec.resize(half, Complex::default());
        }
        self.rfft_c(a, plan.n, &mut spec[..half]);
        self.convolve_spectra(&spec[..half], &plan.spec, plan.n, full_out);
        self.input_buf = spec;
        a.len() + plan.filter_len - 1
    }

    /// `out` = inverse of `a * b`, `b` with the scale of a `ConvPlan`.
    pub fn convolve_spectra(&mut self, a: &[Complex<f32>], b: &[Complex<f32>], n: usize, out: &mut [f32]) {
        let half = n / 2 + 1;
        let mut buf = std::mem::take(&mut self.spec_buf);
        if buf.len() < half {
            buf.resize(half, Complex::default());
        }
        let spec = &mut buf[..half];
        spec.copy_from_slice(a);
        crate::dsp::mul_complex_inplace(spec, b);
        self.irfft_c_unnorm(spec, n, out);
        self.spec_buf = buf;
    }
}

/// F64 real/complex FFT cache (for minimum-phase filter design).
pub struct Fft64Cache {
    r_planner: RealFftPlanner<f64>,
    r_fwd: HashMap<usize, Arc<dyn RealToComplex<f64>>>,
    r_inv: HashMap<usize, Arc<dyn ComplexToReal<f64>>>,
    scratch: Vec<Complex<f64>>,
}

impl Default for Fft64Cache {
    fn default() -> Self {
        Fft64Cache {
            r_planner: RealFftPlanner::new(),
            r_fwd: HashMap::new(),
            r_inv: HashMap::new(),
            scratch: Vec::new(),
        }
    }
}

impl Fft64Cache {
    pub fn plan_r2c(&mut self, n: usize) -> Arc<dyn RealToComplex<f64>> {
        if let Some(p) = self.r_fwd.get(&n) {
            return Arc::clone(p);
        }
        let p = self.r_planner.plan_fft_forward(n);
        self.r_fwd.insert(n, Arc::clone(&p));
        p
    }

    pub fn plan_c2r(&mut self, n: usize) -> Arc<dyn ComplexToReal<f64>> {
        if let Some(p) = self.r_inv.get(&n) {
            return Arc::clone(p);
        }
        let p = self.r_planner.plan_fft_inverse(n);
        self.r_inv.insert(n, Arc::clone(&p));
        p
    }

    pub fn rfft(&mut self, input: &mut [f64], out: &mut [Complex<f64>]) {
        let n = input.len();
        let plan = self.plan_r2c(n);
        let slen = plan.get_scratch_len();
        if self.scratch.len() < slen {
            self.scratch.resize(slen, Complex::new(0.0, 0.0));
        }
        let _ = plan.process_with_scratch(input, out, &mut self.scratch[..slen]);
    }

    pub fn irfft(&mut self, spec: &mut [Complex<f64>], out: &mut [f64]) {
        let n = out.len();
        let plan = self.plan_c2r(n);
        let half = n / 2;
        spec[0].im = 0.0;
        spec[half].im = 0.0;
        let slen = plan.get_scratch_len();
        if self.scratch.len() < slen {
            self.scratch.resize(slen, Complex::new(0.0, 0.0));
        }
        let _ = plan.process_with_scratch(spec, out, &mut self.scratch[..slen]);
        let s = 1.0 / n as f64;
        for v in out.iter_mut() {
            *v *= s;
        }
    }

    pub fn shrink_scratch(&mut self) {
        self.scratch = Vec::new();
    }
}

/// Pre-scaled real-FFT convolution plan (`spec` already multiplied by `1/n`).
pub struct ConvPlan {
    pub n: usize,
    pub spec: Vec<Complex<f32>>,
    pub filter_len: usize,
}

impl ConvPlan {
    pub fn build(cache: &mut FftCache, filter: &[f32], n: usize) -> ConvPlan {
        let half1 = n / 2 + 1;
        let mut spec = vec![Complex::new(0.0, 0.0); half1];
        cache.rfft_c(filter, n, &mut spec);
        let inv_n = 1.0 / n as f32;
        for c in spec.iter_mut() {
            c.re *= inv_n;
            c.im *= inv_n;
        }
        ConvPlan {
            n,
            spec,
            filter_len: filter.len(),
        }
    }
}

/// Split-output real FFT adapter (used by FFI `rfft_forward` unit tests).
pub fn rfft_forward_split(
    cache: &mut FftCache,
    x: &[f32],
    n: usize,
    out_re: &mut [f32],
    out_im: &mut [f32],
) {
    let half1 = n / 2 + 1;
    let mut spec = vec![Complex::new(0.0, 0.0); half1];
    cache.rfft_c(x, n, &mut spec);
    for k in 0..half1 {
        out_re[k] = spec[k].re;
        out_im[k] = spec[k].im;
    }
}

/// Split-input inverse real FFT adapter (used by FFI `irfft_half` unit tests).
pub fn irfft_half_split(
    cache: &mut FftCache,
    half_re: &[f32],
    half_im: &[f32],
    n: usize,
    out: &mut [f32],
) {
    let half1 = n / 2 + 1;
    let mut spec = vec![Complex::new(0.0, 0.0); half1];
    for k in 0..half1 {
        spec[k] = Complex::new(half_re[k], half_im[k]);
    }
    cache.irfft_c(&mut spec, n, out);
}
