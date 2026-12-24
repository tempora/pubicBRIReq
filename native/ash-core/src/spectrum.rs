//! Spectrum shaping kernels ported from js/ash-toolset.js (smooth_gaussian_octave,
//! level_spectrum_ends, build_min_phase_filter, normalize_brir_band) and
//! the analyzer fractional-octave smoothing from js/calculation-engine.js.

use crate::dsp::*;
use crate::fft::*;
use crate::session::gaussian_fft;

const LN10_DIV_20: f64 = std::f64::consts::LN_10 / 20.0;
const LN10_DIV_10: f64 = std::f64::consts::LN_10 / 10.0;

#[inline]
pub fn hann_window_value(m: f64, k: f64) -> f64 {
    if m <= 1.0 {
        return 1.0;
    }
    0.5 - 0.5 * (2.0 * std::f64::consts::PI * k / (m - 1.0)).cos()
}

/// Fast linear interpolation when `xs = [0, 1, ..., n-1]`.
fn interp_unit_grid(ys: &[f64], x_out: &[f64], out: &mut [f64]) {
    let n = ys.len();
    if n == 0 {
        out.fill(0.0);
        return;
    }
    if n == 1 {
        out.fill(ys[0]);
        return;
    }
    let last = (n - 1) as f64;
    let last_slope = ys[n - 1] - ys[n - 2];
    let first_slope = ys[1] - ys[0];
    for (i, &x) in x_out.iter().enumerate() {
        if x <= 0.0 {
            out[i] = ys[0] + x * first_slope;
        } else if x >= last {
            out[i] = ys[n - 1] + (x - last) * last_slope;
        } else {
            let j = x as usize;
            let t = x - j as f64;
            out[i] = ys[j] + t * (ys[j + 1] - ys[j]);
        }
    }
}

/// Monotone linear interpolation when `x_out = [0, 1, ..., n-1]`.
fn interp_to_unit_grid(xs: &[f64], ys: &[f64], out: &mut [f64]) {
    let n = xs.len();
    if n == 0 {
        out.fill(0.0);
        return;
    }
    if n == 1 {
        out.fill(ys[0]);
        return;
    }
    let x0 = xs[0];
    let dx0 = xs[1] - x0;
    let inv_dx0 = if dx0 > 0.0 { 1.0 / dx0 } else { 0.0 };
    let xn = xs[n - 1];
    let dxn = xn - xs[n - 2];
    let inv_dxn = if dxn > 0.0 { 1.0 / dxn } else { 0.0 };
    let mut j = 0usize;
    for (i, slot) in out.iter_mut().enumerate() {
        let x = i as f64;
        if x <= x0 {
            *slot = ys[0] + (x - x0) * inv_dx0 * (ys[1] - ys[0]);
            continue;
        }
        if x >= xn {
            *slot = ys[n - 1] + (x - xn) * inv_dxn * (ys[n - 1] - ys[n - 2]);
            continue;
        }
        while j < n - 2 && xs[j + 1] < x {
            j += 1;
        }
        let dx = xs[j + 1] - xs[j];
        let t = if dx > 0.0 { (x - xs[j]) / dx } else { 0.0 };
        *slot = ys[j] + t * (ys[j + 1] - ys[j]);
    }
}

/// js/ash-toolset.js `smoothGaussianOctavePrepareAsh` (no `xs` allocation, O(1) unit-grid interp).
pub fn smooth_octave_prepare(
    half_mag: &[f64],
    fraction: f64,
) -> (Vec<f64>, Vec<f64>, Vec<f64>, f64) {
    let num_bins = half_mag.len();
    let mut db = vec![0.0f64; num_bins];
    for i in 0..num_bins {
        db[i] = 20.0 * half_mag[i].max(1e-12).log10();
    }
    let top_log = (num_bins.max(1) - 1) as f64;
    let top_log = if top_log < 1.0 { 0.0 } else { top_log.ln() };
    let denom = (num_bins - 1).max(1) as f64;
    let mut log_indices = vec![0.0f64; num_bins];
    let step = top_log / denom;
    for (j, slot) in log_indices.iter_mut().enumerate() {
        *slot = (step * j as f64).exp();
    }
    let mut log_spectrum = vec![0.0f64; num_bins];
    interp_unit_grid(&db, &log_indices, &mut log_spectrum);
    let num_octaves = ((num_bins.max(1) - 1) as f64).max(1.0).log2();
    let points_per_octave = num_bins as f64 / num_octaves.max(1e-9);
    let sigma = points_per_octave / fraction.max(1e-9) / 2.5;
    (db, log_indices, log_spectrum, sigma)
}

/// js/ash-toolset.js `smoothGaussianOctaveFinishAsh` (no `idx` allocation, fast exp).
pub fn smooth_octave_finish(
    db: &[f64],
    log_indices: &[f64],
    log_smoothed: &[f64],
    out: &mut [f32],
) {
    let num_bins = db.len();
    let mut smoothed_db = vec![0.0f64; num_bins];
    interp_to_unit_grid(log_indices, log_smoothed, &mut smoothed_db);
    if num_bins > 0 {
        smoothed_db[0] = db[0];
    }
    for i in 0..num_bins.min(out.len()) {
        out[i] = (smoothed_db[i] * LN10_DIV_20).exp() as f32;
    }
}

/// Whole js/ash-toolset.js `smoothGaussianOctaveAsh`: prepare + reflective Gaussian
/// (FFT path for large kernels, direct otherwise) + finish.
pub fn smooth_gaussian_octave(
    cache: &mut FftCache,
    half_mag: &[f64],
    fraction: f64,
    out: &mut [f32],
) {
    let n = half_mag.len();
    if n == 0 {
        return;
    }
    let (db, log_indices, log_spectrum, sigma) = smooth_octave_prepare(half_mag, fraction);
    let smoothed: Vec<f64> = if sigma <= 0.0 || !sigma.is_finite() || n <= 1 {
        log_spectrum
    } else {
        let radius = (4.0 * sigma + 0.5).floor().max(1.0) as usize;
        let klen = 2 * radius + 1;
        let mut kernel32 = vec![0.0f32; klen];
        let inv_2s2 = -0.5 / (sigma * sigma);
        let mut k_sum = 0.0f64;
        // Gaussian kernel is symmetric: compute half and mirror!
        let center = 1.0f64;
        kernel32[radius] = 1.0;
        k_sum += center;
        for d in 1..=radius {
            let v = (inv_2s2 * (d as f64) * (d as f64)).exp();
            let vf = v as f32;
            kernel32[radius - d] = vf;
            kernel32[radius + d] = vf;
            k_sum += 2.0 * v;
        }
        let inv_sum = (1.0 / k_sum) as f32;
        scale_f32_inplace(&mut kernel32, inv_sum);
        let data32: Vec<f32> = log_spectrum.iter().map(|&v| v as f32).collect();
        let mut out32 = vec![0f32; n];
        if n >= 4096 && klen > 63 {
            gaussian_fft(cache, &data32, &kernel32, radius, &mut out32);
        } else {
            let mut ext: Vec<f32> = Vec::new();
            gaussian_range(&data32, &kernel32, radius, 0, n, &mut out32, &mut ext);
        }
        out32.iter().map(|&v| v as f64).collect()
    };
    smooth_octave_finish(&db, &log_indices, &smoothed, out);
}

/// js/ash-toolset.js `levelSpectrumEndsAsh`.
#[allow(clippy::too_many_arguments)]
pub fn level_spectrum_ends(
    cache: &mut FftCache,
    half_mag: &[f64],
    low_freq: f64,
    high_freq: f64,
    nfft: f64,
    fs: f64,
    smooth_win: f64,
    out: &mut [f32],
) {
    let len = half_mag.len();
    if len == 0 {
        return;
    }
    let mut flat: Vec<f64> = half_mag.to_vec();
    let freq_res = fs / nfft;
    let mut low_bin = (low_freq / freq_res).floor() as i64;
    let high_bin = ((high_freq / freq_res).floor() as i64).min(len as i64 - 1);
    if low_bin > high_bin {
        low_bin = high_bin;
    }
    if low_bin > 0 {
        let v = half_mag[low_bin as usize];
        flat[..low_bin as usize].fill(v);
    }
    if high_bin < len as i64 && high_bin > 0 {
        let v = half_mag[(high_bin - 1) as usize];
        flat[high_bin as usize..].fill(v);
    }
    if smooth_win >= 1.0 {
        smooth_gaussian_octave(cache, &flat, 12.0, out);
    } else {
        for i in 0..len.min(out.len()) {
            out[i] = flat[i] as f32;
        }
    }
}

/// js/ash-toolset.js `buildMinPhaseFilterAsh` using 3 real f64 FFTs (`realfft` + `rustfft`
/// SIMD128) instead of 3 full complex FFTs (half memory, ~6x–10x faster).
pub fn build_min_phase_filter(
    cache: &mut Fft64Cache,
    half_mag: &[f64],
    nfft: usize,
    truncate_len: usize,
    simple: bool,
    out: &mut [f32],
) {
    let ln: Vec<f64> = half_mag.iter().map(|v| v.abs().max(1e-8).ln()).collect();
    min_phase_from_ln(cache, &ln, nfft, truncate_len, simple, out);
}

/// `build_min_phase_filter` from the natural log of the half magnitude.
pub fn min_phase_from_ln(
    cache: &mut Fft64Cache,
    ln_mag: &[f64],
    nfft: usize,
    truncate_len: usize,
    simple: bool,
    out: &mut [f32],
) {
    if nfft == 0 || !nfft.is_power_of_two() {
        return;
    }
    let half = (nfft >> 1) + 1;
    let mut spec = vec![Complex::new(0.0f64, 0.0f64); half];
    let mut time = vec![0.0f64; nfft];
    for (c, &v) in spec.iter_mut().zip(ln_mag) {
        c.re = v.max(-18.420680743952367); // ln(1e-8)
    }
    // 1. Real even spectrum -> purely real cepstrum via irfft
    cache.irfft(&mut spec, &mut time);
    // 2. Minimum-phase causal window on real cepstrum
    for v in &mut time[1..(nfft >> 1)] {
        *v *= 2.0;
    }
    time[(nfft >> 1) + 1..nfft].fill(0.0);
    // 3. Real cepstrum -> Hermitian half-spectrum via rfft
    cache.rfft(&mut time, &mut spec);
    // 4. Complex exponential on half-spectrum (still Hermitian symmetric!)
    crate::cexp::cexp_inplace(&mut spec);
    // 5. Hermitian spectrum -> purely real minimum-phase impulse via irfft
    cache.irfft(&mut spec, &mut time);
    let trunc = truncate_len.min(nfft).min(out.len());
    for i in 0..trunc {
        out[i] = time[i] as f32;
    }
    if simple {
        for (j, slot) in out.iter_mut().enumerate().take(trunc) {
            *slot *= hann_window_value(2.0 * trunc as f64, (trunc + j) as f64) as f32;
        }
    } else {
        let fade_start = trunc / 4;
        let fade_len = trunc - fade_start;
        if fade_len > 0 {
            for j in 0..fade_len {
                out[fade_start + j] *=
                    hann_window_value(2.0 * fade_len as f64, (fade_len + j) as f64) as f32;
            }
        }
    }
}

/// js/ash-toolset.js `normalizeBrirBandAsh` measurement half: dB sum over [f0,f1].
#[allow(clippy::too_many_arguments)]
pub fn normalize_band_db_sum(
    cache: &mut FftCache,
    packed: &[f32],
    n_channels: usize,
    channel_len: usize,
    segment_len: usize,
    nfft: usize,
    fs: f64,
    f0: f64,
    f1: f64,
) -> (f64, usize) {
    if nfft == 0 || n_channels == 0 || channel_len == 0 {
        return (0.0, 0);
    }
    let fb_start = (f0 * nfft as f64 / fs).floor() as usize;
    let fb_end = ((f1 * nfft as f64 / fs).floor() as usize).min(nfft / 2 + 1);
    let seg_len = segment_len.min(channel_len).min(nfft);
    let mut spec = vec![Complex::new(0.0f32, 0.0f32); nfft / 2 + 1];
    let mut sum_db = 0.0f64;
    let mut count = 0usize;
    for c in 0..n_channels {
        let base = c * channel_len;
        if base + seg_len > packed.len() {
            break;
        }
        cache.rfft_c(&packed[base..base + seg_len], nfft, &mut spec);
        for s in &spec[fb_start..fb_end] {
            sum_db += fast_pow_to_db_f32(s.re * s.re + s.im * s.im) as f64;
            count += 1;
        }
    }
    (sum_db, count)
}

/// js/calculation-engine.js `applyOctaveSmoothing` (split interior/boundary loops so interior
/// avoids weight summation and division and auto-vectorizes cleanly).
pub fn octave_smoothing(
    input: &[f64],
    step_oct: f64,
    octaves: f64,
    power: bool,
    out: &mut [f64],
) {
    let n = input.len().min(out.len());
    if n == 0 {
        return;
    }
    if octaves <= 1e-5 {
        out[..n].copy_from_slice(&input[..n]);
        return;
    }
    let sigma_bins = (octaves / (2.0 * (2.0 * std::f64::consts::LN_2).sqrt())) / step_oct;
    if sigma_bins < 0.25 {
        out[..n].copy_from_slice(&input[..n]);
        return;
    }
    let radius = (((sigma_bins * 3.2).ceil() as i64).min(n as i64 - 1)).max(0) as usize;
    let klen = 2 * radius + 1;
    let mut kernel = vec![0.0f64; klen];
    let inv_2s2 = -0.5 / (sigma_bins * sigma_bins);
    kernel[radius] = 1.0;
    let mut k_sum = 1.0f64;
    for d in 1..=radius {
        let w = (inv_2s2 * (d as f64) * (d as f64)).exp();
        kernel[radius - d] = w;
        kernel[radius + d] = w;
        k_sum += 2.0 * w;
    }
    let inv_ksum = 1.0 / k_sum;
    for v in kernel.iter_mut() {
        *v *= inv_ksum;
    }
    let mut src = vec![0.0f64; n];
    if power {
        for i in 0..n {
            src[i] = (input[i] * LN10_DIV_10).exp();
        }
    } else {
        src.copy_from_slice(&input[..n]);
    }
    let left_end = radius.min(n);
    let right_start = n.saturating_sub(radius).max(left_end);
    // Left boundary
    for i in 0..left_end {
        let k_min = -(i as isize);
        let k_max = (radius as isize).min((n - 1 - i) as isize);
        let mut acc = 0.0f64;
        let mut w_acc = 0.0f64;
        for k in k_min..=k_max {
            let w = kernel[(k + radius as isize) as usize];
            acc += src[(i as isize + k) as usize] * w;
            w_acc += w;
        }
        let val = acc / w_acc.max(1e-30);
        out[i] = if power { 10.0 * val.max(1e-30).log10() } else { val };
    }
    // Interior: full kernel fits inside [0..n], so w_acc == 1.0 identically!
    for i in left_end..right_start {
        let s = &src[i - radius..i + radius + 1];
        let mut acc = 0.0f64;
        for k in 0..klen {
            acc += s[k] * kernel[k];
        }
        out[i] = if power { 10.0 * acc.max(1e-30).log10() } else { acc };
    }
    // Right boundary
    for i in right_start..n {
        let k_min = (-(radius as isize)).max(-(i as isize));
        let k_max = (n - 1 - i) as isize;
        let mut acc = 0.0f64;
        let mut w_acc = 0.0f64;
        for k in k_min..=k_max {
            let w = kernel[(k + radius as isize) as usize];
            acc += src[(i as isize + k) as usize] * w;
            w_acc += w;
        }
        let val = acc / w_acc.max(1e-30);
        out[i] = if power { 10.0 * val.max(1e-30).log10() } else { val };
    }
}
