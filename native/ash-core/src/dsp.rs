//! SOS filtering (scipy sosfilt / sosfiltfilt ports, js/ash-toolset.js), reflective
//! Gaussian smoothing, polyphase resampling, and WASM SIMD128 inner kernels
//! (vectorized power-to-dB, complex multiply, sparse SOS filtfilt, max-abs).

use rustfft::num_complex::Complex;

/// scipy sosfilt_zi steady state per section (js/ash-toolset.js formula).
pub fn sos_zi_steady(sos: &[f64], x0: f64) -> Vec<(f64, f64)> {
    let nsec = sos.len() / 5;
    let mut zis = Vec::with_capacity(nsec);
    let mut u = x0;
    for s in 0..nsec {
        let b0 = sos[s * 5];
        let b1 = sos[s * 5 + 1];
        let b2 = sos[s * 5 + 2];
        let a1 = sos[s * 5 + 3];
        let a2 = sos[s * 5 + 4];
        let g = (b0 + b1 + b2) / (1.0 + a1 + a2);
        let out = u * g;
        zis.push((out - b0 * u, b2 * u - a2 * out));
        u = out;
    }
    zis
}

/// DF2T cascade in place (forward direction).
pub fn sos_filter_inplace(buf: &mut [f32], sos: &[f64], zis: Option<&[(f64, f64)]>) {
    let nsec = sos.len() / 5;
    for si in 0..nsec {
        let b0 = sos[si * 5];
        let b1 = sos[si * 5 + 1];
        let b2 = sos[si * 5 + 2];
        let a1 = sos[si * 5 + 3];
        let a2 = sos[si * 5 + 4];
        let (mut z1, mut z2) = match zis {
            Some(z) => z[si],
            None => (0.0, 0.0),
        };
        for v in buf.iter_mut() {
            let x = *v as f64;
            let y = b0 * x + z1;
            z1 = b1 * x - a1 * y + z2;
            z2 = b2 * x - a2 * y;
            *v = y as f32;
        }
    }
}

/// DF2T cascade in place running BACKWARD from `buf[len-1]` down to `buf[stop_at]`,
/// avoiding two full-buffer reverses AND skipping the discarded `[0..padlen]` tail!
fn sos_filter_backward_inplace(
    buf: &mut [f32],
    stop_at: usize,
    sos: &[f64],
    zis: Option<&[(f64, f64)]>,
) {
    let nsec = sos.len() / 5;
    let len = buf.len();
    if stop_at >= len {
        return;
    }
    for si in 0..nsec {
        let b0 = sos[si * 5];
        let b1 = sos[si * 5 + 1];
        let b2 = sos[si * 5 + 2];
        let a1 = sos[si * 5 + 3];
        let a2 = sos[si * 5 + 4];
        let (mut z1, mut z2) = match zis {
            Some(z) => z[si],
            None => (0.0, 0.0),
        };
        let mut i = len;
        while i > stop_at {
            i -= 1;
            let x = buf[i] as f64;
            let y = b0 * x + z1;
            z1 = b1 * x - a1 * y + z2;
            z2 = b2 * x - a2 * y;
            buf[i] = y as f32;
        }
    }
}

/// scipy sosfiltfilt (padtype 'even', padlen=min(20000,n-1)), js/ash-toolset.js port.
/// Runs backward pass in-place without reversing and stops at `padlen`.
pub fn sos_filtfilt_inplace(buf: &mut [f32], sos: &[f64], scratch: &mut Vec<f32>) {
    sos_filtfilt_padded(buf, sos, 20000, scratch);
}

/// The same with at most `pad` samples reflected at either end.
pub fn sos_filtfilt_padded(buf: &mut [f32], sos: &[f64], pad: usize, scratch: &mut Vec<f32>) {
    let n = buf.len();
    if n <= 1 || sos.is_empty() {
        return;
    }
    let padlen = (n - 1).min(pad);
    let total = n + 2 * padlen;
    scratch.resize(total, 0.0);
    scratch[padlen..padlen + n].copy_from_slice(buf);
    for j in 0..padlen {
        scratch[j] = buf[padlen - j];
        scratch[padlen + n + j] = buf[n - 2 - j];
    }
    let zi = sos_zi_steady(sos, scratch[0] as f64);
    sos_filter_inplace(&mut scratch[..total], sos, Some(&zi));
    let zi2 = sos_zi_steady(sos, scratch[total - 1] as f64);
    sos_filter_backward_inplace(&mut scratch[..total], padlen, sos, Some(&zi2));
    buf.copy_from_slice(&scratch[padlen..padlen + n]);
}

/// Filter two equal-length channels: `sos_filtfilt_inplace` if `fb`, else
/// `sos_filter_inplace`.
pub fn sos_filter_pair_inplace(l: &mut [f32], r: &mut [f32], sos: &[f64], fb: bool, scratch: &mut Vec<f32>) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    crate::sos_pair::filter_pair_inplace(l, r, sos, fb, scratch);
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    for buf in [l, r] {
        if fb {
            sos_filtfilt_inplace(buf, sos, scratch);
        } else {
            sos_filter_inplace(buf, sos, None);
        }
    }
}

/// One DF2T biquad section over f32 data with f64 state.
pub fn biquad_inplace(buf: &mut [f32], c: &[f64]) {
    let (b0, b1, b2, a1, a2) = (c[0], c[1], c[2], c[3], c[4]);
    let (mut z1, mut z2) = (0.0f64, 0.0f64);
    for v in buf.iter_mut() {
        let x = *v as f64;
        let y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        *v = y as f32;
    }
}

/// DF2T SOS cascade over an f64 buffer (js/ash-toolset.js `sosFilterAsh` semantics).
pub fn sos_filter_f64_inplace(buf: &mut [f64], sos: &[f64]) {
    let nsec = sos.len() / 5;
    for si in 0..nsec {
        let b0 = sos[si * 5];
        let b1 = sos[si * 5 + 1];
        let b2 = sos[si * 5 + 2];
        let a1 = sos[si * 5 + 3];
        let a2 = sos[si * 5 + 4];
        let (mut z1, mut z2) = (0.0f64, 0.0f64);
        for v in buf.iter_mut() {
            let x = *v;
            let y = b0 * x + z1;
            z1 = b1 * x - a1 * y + z2;
            z2 = b2 * x - a2 * y;
            *v = y;
        }
    }
}

/// Legacy-EQ biquads (flat f64, 5/section) applied in place.
pub fn legacy_eq_inplace(buf: &mut [f32], legacy: &[f64]) {
    let n = legacy.len() / 5;
    for s in 0..n {
        biquad_inplace(buf, &legacy[s * 5..s * 5 + 5]);
    }
}

/// Build the reflected ('reflect' = edge-duplicated) extension of `data`
/// with `radius` samples on each side (js/ash-toolset.js `gaussianReflectKernelExtAsh`).
pub fn gaussian_ext(data: &[f32], radius: usize, ext: &mut Vec<f32>) {
    let n = data.len();
    ext.resize(n + 2 * radius, 0.0);
    if n == 0 {
        return;
    }
    // Fast path when radius <= n (almost always true): direct copy + mirrors.
    if radius <= n {
        ext[radius..radius + n].copy_from_slice(data);
        for i in 0..radius {
            ext[radius - 1 - i] = data[i];
            ext[radius + n + i] = data[n - 1 - i];
        }
        return;
    }
    let period = 2 * n;
    let refl = |idx: i64| -> usize {
        let mut m = idx % period as i64;
        if m < 0 {
            m += period as i64;
        }
        let m = m as usize;
        if m < n {
            m
        } else {
            period - 1 - m
        }
    };
    for i in -(radius as i64)..(n as i64 + radius as i64) {
        ext[(i + radius as i64) as usize] = data[refl(i)];
    }
}

/// Outputs [start,end) of the reflective Gaussian convolution into `out`.
pub fn gaussian_range(
    data: &[f32],
    kernel: &[f32],
    radius: usize,
    start: usize,
    end: usize,
    out: &mut [f32],
    ext: &mut Vec<f32>,
) {
    gaussian_ext(data, radius, ext);
    let klen = 2 * radius + 1;
    for (oi, i) in (start..end).enumerate() {
        let mut acc = 0.0f64;
        let slice = &ext[i..i + klen];
        for k in 0..klen {
            acc += kernel[k] as f64 * slice[k] as f64;
        }
        out[oi] = acc as f32;
    }
}

/// js/ash-toolset.js `resamplePolyAsh` inner loop, branch-free inner bounds.
#[allow(clippy::too_many_arguments)]
pub fn resample_poly(
    x: &[f32],
    taps: &[f32],
    up: i64,
    down: i64,
    half_len: i64,
    out: &mut [f32],
) -> usize {
    let n_in = x.len() as i64;
    if n_in == 0 || up <= 0 || down <= 0 {
        return 0;
    }
    let n_out = (n_in * up) / down + if (n_in * up) % down != 0 { 1 } else { 0 };
    let n_pre_pad = down - (half_len % down);
    let n_pre_remove = (half_len + n_pre_pad) / down;
    let taps_len = taps.len() as i64;
    let fill = (n_out as usize).min(out.len());
    let up_u = up as usize;
    for j in 0..fill as i64 {
        let t = (n_pre_remove + j) * down - n_pre_pad;
        // Require 0 <= t - n*up < taps_len  <=>  (t - taps_len)/up < n <= t/up
        let n0 = ((t - taps_len).div_euclid(up) + 1).max(0);
        let n1 = (t.div_euclid(up)).min(n_in - 1);
        let mut acc = 0.0f64;
        if n0 <= n1 {
            let mut ti = (t - n0 * up) as usize;
            let mut n = n0 as usize;
            let n1_u = n1 as usize;
            while n <= n1_u {
                acc += unsafe { *x.get_unchecked(n) as f64 * *taps.get_unchecked(ti) as f64 };
                n += 1;
                ti = ti.wrapping_sub(up_u);
            }
        }
        out[j as usize] = acc as f32;
    }
    n_out as usize
}

/// Polyphase table of a resampler: `[phase][24]`, in input order.
#[derive(Default)]
pub struct Phases {
    taps: Vec<f32>,
    rows: Vec<[f32; 24]>,
}

/// Scale one speaker pair and resample 44100 -> 48000 or 96000 (`up == down`:
/// scale only). Both ears share the phase, so they are filtered together.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(clippy::too_many_arguments)]
pub fn export_pair(l: &[f32], r: &[f32], gain: f64, taps: &[f32], up: usize, down: usize, out: &mut [f32], phases: &mut Phases) {
    use core::arch::wasm32::*;
    let (left, right) = out.split_at_mut(out.len() / 2);
    let scale = |x: f32| (x as f64 * gain) as f32;
    if up == down {
        for (src, dst) in [(l, left), (r, right)] {
            src.iter().zip(dst).for_each(|(&x, y)| *y = scale(x));
        }
        return;
    }
    assert!(matches!((up, down), (160 | 320, 147)) && taps.len() == 20 * up + 1);
    if phases.taps != taps {
        phases.taps = taps.to_vec();
        // Input `t - 10` from the centre meets tap `(20 - t) * up + phase`.
        phases.rows = (0..up)
            .map(|phase| std::array::from_fn(|t| if t > 20 { 0.0 } else { taps.get((20 - t) * up + phase).copied().unwrap_or(0.0) }))
            .collect();
    }
    // Interleaved, with silence for the taps beyond either end.
    let mut x = vec![0.0f32; 2 * (l.len() + 36)];
    for (p, (&a, &b)) in x[20..].chunks_exact_mut(2).zip(l.iter().zip(r)) {
        (p[0], p[1]) = (scale(a), scale(b));
    }
    let (mut center, mut phase) = (0usize, 0usize);
    for (a, b) in left.iter_mut().zip(right) {
        let (row, x) = (&phases.rows[phase], &x[2 * center..][..48]);
        let mut acc = [f32x4_splat(0.0); 4];
        for i in 0..6 {
            // Within the 24 taps and 48 samples sliced above.
            let (t, x0, x1) = unsafe {
                let x = x.as_ptr().add(8 * i);
                (v128_load(row.as_ptr().add(4 * i).cast()), v128_load(x.cast()), v128_load(x.add(4).cast()))
            };
            let k = 2 * (i % 2);
            acc[k] = f32x4_add(acc[k], f32x4_mul(x0, i32x4_shuffle::<0, 0, 1, 1>(t, t)));
            acc[k + 1] = f32x4_add(acc[k + 1], f32x4_mul(x1, i32x4_shuffle::<2, 2, 3, 3>(t, t)));
        }
        let sum = f32x4_add(f32x4_add(acc[0], acc[1]), f32x4_add(acc[2], acc[3]));
        *a = f32x4_extract_lane::<0>(sum) + f32x4_extract_lane::<2>(sum);
        *b = f32x4_extract_lane::<1>(sum) + f32x4_extract_lane::<3>(sum);
        phase += down;
        if phase >= up {
            phase -= up;
            center += 1;
        }
    }
}

// =========================================================================
// Fast SIMD128 + scalar DSP vector kernels
// =========================================================================

/// Fast `10 * log10(max(p, 1e-24))` in f32 (accurate to < 2e-6 dB across
/// [1e-24, 1e38], 100% branch-free, no libm call).
#[inline(always)]
pub fn fast_pow_to_db_f32(p: f32) -> f32 {
    let p = p.max(1e-24f32);
    let u = p.to_bits().wrapping_add(0x004afb0d);
    let e = ((u >> 23) as i32 - 127) as f32;
    let m = f32::from_bits((u & 0x007fffff).wrapping_add(0x3f3504f3));
    let f = (m - 1.0) / (m + 1.0);
    let f2 = f * f;
    let poly = 8.685_89_f32
        + f2 * (2.895_296_6_f32 + f2 * (1.737_178_f32 + f2 * 1.240_841_4_f32));
    e * 3.0103f32 + f * poly
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
pub unsafe fn fast_pow_to_db_v128(p: core::arch::wasm32::v128) -> core::arch::wasm32::v128 {
    use core::arch::wasm32::*;
    let p = f32x4_pmax(p, f32x4_splat(1e-24f32));
    let u = i32x4_add(p, i32x4_splat(0x004afb0d));
    let e = f32x4_convert_i32x4(i32x4_sub(u32x4_shr(u, 23), i32x4_splat(127)));
    let m = i32x4_add(v128_and(u, i32x4_splat(0x007fffff)), i32x4_splat(0x3f3504f3));
    let one = f32x4_splat(1.0);
    let f = f32x4_div(f32x4_sub(m, one), f32x4_add(m, one));
    let f2 = f32x4_mul(f, f);
    let mut poly = f32x4_add(f32x4_splat(1.737_178_f32), f32x4_mul(f2, f32x4_splat(1.240_841_4_f32)));
    poly = f32x4_add(f32x4_splat(2.895_296_6_f32), f32x4_mul(f2, poly));
    poly = f32x4_add(f32x4_splat(8.685_89_f32), f32x4_mul(f2, poly));
    f32x4_add(f32x4_mul(e, f32x4_splat(3.0103f32)), f32x4_mul(f, poly))
}

/// Accumulate `10 * log10(max(|spec[b]|^2, 1e-24))` into `sum_db[b]`.
pub fn accum_spec_pow_db(spec: &[Complex<f32>], sum_db: &mut [f64]) {
    let n = spec.len().min(sum_db.len());
    let mut b = 0usize;
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let sp = spec.as_ptr() as *const f32;
        let dp = sum_db.as_mut_ptr();
        while b + 4 <= n {
            // Load 4 Complex<f32> = 8 f32s: [r0,i0,r1,i1] and [r2,i2,r3,i3]
            let v0 = v128_load(sp.add(2 * b) as *const v128);
            let v1 = v128_load(sp.add(2 * b + 4) as *const v128);
            let sq0 = f32x4_mul(v0, v0);
            let sq1 = f32x4_mul(v1, v1);
            let re2 = i32x4_shuffle::<0, 2, 4, 6>(sq0, sq1);
            let im2 = i32x4_shuffle::<1, 3, 5, 7>(sq0, sq1);
            let p = f32x4_add(re2, im2);
            let db = fast_pow_to_db_v128(p);
            let db_lo = f64x2_promote_low_f32x4(db);
            let db_hi = f64x2_promote_low_f32x4(i32x4_shuffle::<2, 3, 2, 3>(db, db));
            let s0 = f64x2_add(v128_load(dp.add(b) as *const v128), db_lo);
            let s1 = f64x2_add(v128_load(dp.add(b + 2) as *const v128), db_hi);
            v128_store(dp.add(b) as *mut v128, s0);
            v128_store(dp.add(b + 2) as *mut v128, s1);
            b += 4;
        }
    }
    while b < n {
        let c = spec[b];
        sum_db[b] += fast_pow_to_db_f32(c.re * c.re + c.im * c.im) as f64;
        b += 1;
    }
}

/// Complex elementwise multiply: `a[k] *= b[k]`.
pub fn mul_complex_inplace(a: &mut [Complex<f32>], b: &[Complex<f32>]) {
    let n = a.len().min(b.len());
    let mut k = 0usize;
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let ap = a.as_mut_ptr() as *mut f32;
        let bp = b.as_ptr() as *const f32;
        let sign = f32x4(-1.0, 1.0, -1.0, 1.0);
        while k + 2 <= n {
            // [ar0, ai0, ar1, ai1], [br0, bi0, br1, bi1]
            let va = v128_load(ap.add(2 * k) as *const v128);
            let vb = v128_load(bp.add(2 * k) as *const v128);
            let a_re = i32x4_shuffle::<0, 0, 2, 2>(va, va);
            let a_im = i32x4_shuffle::<1, 1, 3, 3>(va, va);
            let b_sw = i32x4_shuffle::<1, 0, 3, 2>(vb, vb);
            let t1 = f32x4_mul(a_re, vb);
            let t2 = f32x4_mul(f32x4_mul(a_im, b_sw), sign);
            v128_store(ap.add(2 * k) as *mut v128, f32x4_add(t1, t2));
            k += 2;
        }
    }
    while k < n {
        let (ar, ai) = (a[k].re, a[k].im);
        let (br, bi) = (b[k].re, b[k].im);
        a[k] = Complex::new(ar * br - ai * bi, ar * bi + ai * br);
        k += 1;
    }
}

/// Scale `buf[i] *= s` with SIMD128.
pub fn scale_f32_inplace(buf: &mut [f32], s: f32) {
    let n = buf.len();
    let mut i = 0usize;
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let vs = f32x4_splat(s);
        let p = buf.as_mut_ptr();
        while i + 4 <= n {
            let v = v128_load(p.add(i) as *const v128);
            v128_store(p.add(i) as *mut v128, f32x4_mul(v, vs));
            i += 4;
        }
    }
    while i < n {
        buf[i] *= s;
        i += 1;
    }
}

/// Euclidean norm.
pub fn l2_norm(a: &[f32]) -> f64 {
    a.iter().map(|&v| v as f64 * v as f64).sum::<f64>().sqrt()
}

/// Max absolute value of `a[i]`.
pub fn max_abs_f32(a: &[f32]) -> f32 {
    let n = a.len();
    let mut i = 0usize;
    #[allow(unused_assignments)]
    let mut peak = 0.0f32;
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe {
        use core::arch::wasm32::*;
        let ap = a.as_ptr();
        let mut vmax = f32x4_splat(0.0);
        while i + 4 <= n {
            vmax = f32x4_pmax(vmax, f32x4_abs(v128_load(ap.add(i) as *const v128)));
            i += 4;
        }
        peak = f32x4_extract_lane::<0>(vmax)
            .max(f32x4_extract_lane::<1>(vmax))
            .max(f32x4_extract_lane::<2>(vmax))
            .max(f32x4_extract_lane::<3>(vmax));
    }
    while i < n {
        let v = a[i].abs();
        if v > peak {
            peak = v;
        }
        i += 1;
    }
    peak
}
