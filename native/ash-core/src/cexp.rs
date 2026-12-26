//! Complex exponential over a slice, two f64 lanes at a time.

use crate::fft::Complex;

/// `z = exp(z)`, real parts limited to +-30.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub fn cexp_inplace(z: &mut [Complex<f64>]) {
    for c in z {
        let mag = c.re.clamp(-30.0, 30.0).exp();
        let (s, cs) = c.im.sin_cos();
        *c = Complex::new(mag * cs, mag * s);
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub fn cexp_inplace(z: &mut [Complex<f64>]) {
    use core::arch::wasm32::*;
    let mut pairs = z.chunks_exact_mut(2);
    for p in &mut pairs {
        let p = p.as_mut_ptr().cast::<v128>();
        // Two complex numbers are two unaligned vectors.
        unsafe {
            let (a, b) = (v128_load(p), v128_load(p.add(1)));
            let (re, im) = cexp2(i64x2_shuffle::<0, 2>(a, b), i64x2_shuffle::<1, 3>(a, b));
            v128_store(p, i64x2_shuffle::<0, 2>(re, im));
            v128_store(p.add(1), i64x2_shuffle::<1, 3>(re, im));
        }
    }
    for c in pairs.into_remainder() {
        let (re, im) = cexp2(f64x2_splat(c.re), f64x2_splat(c.im));
        *c = Complex::new(f64x2_extract_lane::<0>(re), f64x2_extract_lane::<0>(im));
    }
}

/// Real and imaginary part of `exp(re + i im)` for |im| < 1e5.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
fn cexp2(re: core::arch::wasm32::v128, im: core::arch::wasm32::v128) -> (core::arch::wasm32::v128, core::arch::wasm32::v128) {
    use core::arch::wasm32::*;
    use std::f64::consts::{FRAC_2_PI, LOG2_E};
    let k = f64x2_splat;
    let madd = |a, b, c| f64x2_add(f64x2_mul(a, b), c);
    let poly = |x, coef: &[f64]| coef[1..].iter().fold(k(coef[0]), |s, &c| madd(s, x, k(c)));
    // Adding 1.5 * 2^52 rounds to an integer and leaves it in the low bits.
    let magic = k(6755399441055744.0);

    // exp: 2^n * exp(r), |r| <= ln 2 / 2.
    let x = f64x2_pmin(f64x2_pmax(re, k(-30.0)), k(30.0));
    let t = madd(x, k(LOG2_E), magic);
    let n = f64x2_sub(t, magic);
    let r = f64x2_sub(f64x2_sub(x, f64x2_mul(n, k(6.93147180369123816490e-01))), f64x2_mul(n, k(1.90821492927058770002e-10)));
    const EXP: [f64; 13] = [
        1.0 / 479001600.0, 1.0 / 39916800.0, 1.0 / 3628800.0, 1.0 / 362880.0, 1.0 / 40320.0, 1.0 / 5040.0,
        1.0 / 720.0, 1.0 / 120.0, 1.0 / 24.0, 1.0 / 6.0, 0.5, 1.0, 1.0,
    ];
    let pow2 = i64x2_shl(i64x2_add(t, i64x2_splat(1023)), 52);
    let mag = f64x2_mul(poly(r, &EXP), pow2);

    // sin and cos of the remainder to the nearest multiple of pi / 2
    // (polynomials and split constants from fdlibm).
    let t = madd(im, k(FRAC_2_PI), magic);
    let n = f64x2_sub(t, magic);
    let y = f64x2_sub(f64x2_sub(im, f64x2_mul(n, k(1.57079632673412561417e+00))), f64x2_mul(n, k(6.07710050650619224932e-11)));
    let y2 = f64x2_mul(y, y);
    const SIN: [f64; 6] = [
        1.58969099521155010221e-10, -2.50507602534068634195e-08, 2.75573137070700676789e-06,
        -1.98412698298579493134e-04, 8.33333333332248946124e-03, -1.66666666666666324348e-01,
    ];
    const COS: [f64; 8] = [
        -1.13596475577881948265e-11, 2.08757232129817482790e-09, -2.75573143513906633035e-07, 2.48015872894767294178e-05,
        -1.38888888888741095749e-03, 4.16666666666666019037e-02, -0.5, 1.0,
    ];
    let s = madd(f64x2_mul(y, y2), poly(y2, &SIN), y);
    let c = poly(y2, &COS);
    // Quadrant q: odd swaps them; bit 1 of q negates sin, of q + 1 cos.
    let one = i64x2_splat(1);
    let odd = i64x2_eq(v128_and(t, one), one);
    let sign = |q| i64x2_shl(u64x2_shr(q, 1), 63);
    let sin = v128_xor(v128_bitselect(c, s, odd), sign(t));
    let cos = v128_xor(v128_bitselect(s, c, odd), sign(i64x2_add(t, one)));
    (f64x2_mul(mag, cos), f64x2_mul(mag, sin))
}

/// Real and imaginary part of `exp(re + i im)` in single precision, for
/// |im| < 1e4 (polynomials and split constants from Cephes).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
pub fn cexp4(re: core::arch::wasm32::v128, im: core::arch::wasm32::v128) -> (core::arch::wasm32::v128, core::arch::wasm32::v128) {
    use core::arch::wasm32::*;
    let k = f32x4_splat;
    let madd = |a, b, c| f32x4_add(f32x4_mul(a, b), c);
    // Adding 1.5 * 2^23 rounds to an integer and leaves it in the low bits.
    let magic = k(12582912.0);

    let x = f32x4_pmin(f32x4_pmax(re, k(-30.0)), k(30.0));
    let t = madd(x, k(std::f32::consts::LOG2_E), magic);
    let n = f32x4_sub(t, magic);
    let r = madd(n, k(2.121_944_4e-4), madd(n, k(-0.693_359_375), x));
    let mut p = k(1.987_569_1e-4);
    for c in [1.398_199_9e-3, 8.333_452e-3, 4.166_579_6e-2, 1.666_666_5e-1, 0.5, 1.0, 1.0] {
        p = madd(p, r, k(c));
    }
    let mag = f32x4_mul(p, i32x4_shl(i32x4_add(t, i32x4_splat(127)), 23));

    let t = madd(im, k(std::f32::consts::FRAC_2_PI), magic);
    let n = f32x4_sub(t, magic);
    let y = madd(n, k(-7.549_79e-8), madd(n, k(-4.837_513e-4), madd(n, k(-1.570_312_5), im)));
    let y2 = f32x4_mul(y, y);
    let s = madd(madd(k(-1.951_529_6e-4), y2, k(8.332_161e-3)), y2, k(-1.666_665_5e-1));
    let s = madd(f32x4_mul(y, y2), s, y);
    let c = madd(madd(k(2.443_315_7e-5), y2, k(-1.388_731_6e-3)), y2, k(4.166_664_6e-2));
    let c = madd(madd(c, y2, k(-0.5)), y2, k(1.0));
    let one = i32x4_splat(1);
    let odd = i32x4_eq(v128_and(t, one), one);
    let sign = |q| i32x4_shl(u32x4_shr(q, 1), 31);
    let sin = v128_xor(v128_bitselect(c, s, odd), sign(t));
    let cos = v128_xor(v128_bitselect(s, c, odd), sign(i32x4_add(t, one)));
    (f32x4_mul(mag, cos), f32x4_mul(mag, sin))
}
