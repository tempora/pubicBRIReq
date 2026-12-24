//! Diffuse-field accumulation kernel for WASM SIMD128: dB power of many short
//! signals (<= 512 samples, zero-padded to 65536) plus a room spectrum.
//!
//! Bins k = 256 q + r are computed as 256-point FFTs over q for each r in
//! 0..=128 (conjugate symmetry covers the rest). Four r are processed per
//! vector in split re/im form, and all signals are run through one group of
//! four r before moving on. The offset r is part of the FFT's own twiddles,
//! which leaves one work buffer and one table per group, both in L1.

use core::arch::wasm32::*;

use crate::dsp::fast_pow_to_db_v128;
use crate::fft::Complex;

const N: usize = 65536;
const HALF: usize = N / 2 + 1;
/// Groups of four consecutive r (the last one only contributes r = 128).
pub const GROUPS: usize = 33;
/// q slots at each end of the transposed layout that map to bins < 4096.
const LF_Q: usize = 16;

/// Split-complex spectrum in `[group][q]` order, 4 r per vector.
pub type Spec = Vec<[v128; 2]>;

type C = [v128; 2];

pub struct DfSoa {
    /// Per group: 1 = weight of samples 256..512, 2..=4 = first stage, then
    /// three factors per butterfly column of the 16-, 64- and 256-point
    /// stages. `[group][TW]`.
    tw: Vec<C>,
    /// Input offset of each first-stage butterfly.
    leaf: [u8; 64],
}
const TW: usize = 4 + 3 * (4 + 16 + 64);

/// One input signal: body samples, room spectrum and remainder coefficients.
pub struct Item<'a> {
    pub x: &'a [f32],
    pub room: Option<&'a [[v128; 2]]>,
    pub coef: &'a [f32],
}

fn cis(k: usize, n: usize) -> (f32, f32) {
    let a = -2.0 * std::f64::consts::PI * (k % n) as f64 / n as f64;
    (a.cos() as f32, a.sin() as f32)
}

fn lanes(f: impl Fn(usize) -> (f32, f32)) -> [v128; 2] {
    let v = [f(0), f(1), f(2), f(3)];
    [
        f32x4(v[0].0, v[1].0, v[2].0, v[3].0),
        f32x4(v[0].1, v[1].1, v[2].1, v[3].1),
    ]
}

#[inline(always)]
fn mul(a: [v128; 2], b: [v128; 2]) -> [v128; 2] {
    [
        f32x4_sub(f32x4_mul(a[0], b[0]), f32x4_mul(a[1], b[1])),
        f32x4_add(f32x4_mul(a[0], b[1]), f32x4_mul(a[1], b[0])),
    ]
}
#[inline(always)]
fn add(a: [v128; 2], b: [v128; 2]) -> [v128; 2] {
    [f32x4_add(a[0], b[0]), f32x4_add(a[1], b[1])]
}
#[inline(always)]
fn sub(a: [v128; 2], b: [v128; 2]) -> [v128; 2] {
    [f32x4_sub(a[0], b[0]), f32x4_sub(a[1], b[1])]
}
/// Radix-4 butterfly (forward).
#[inline(always)]
fn bf4(v: [[v128; 2]; 4]) -> [[v128; 2]; 4] {
    let (a, b) = (add(v[0], v[2]), sub(v[0], v[2]));
    let (c, d) = (add(v[1], v[3]), sub(v[1], v[3]));
    // b -/+ i d
    let (bm, bp) = (
        [f32x4_add(b[0], d[1]), f32x4_sub(b[1], d[0])],
        [f32x4_sub(b[0], d[1]), f32x4_add(b[1], d[0])],
    );
    [add(a, c), bm, sub(a, c), bp]
}

/// Radix-4 stage in place: combines four `Q`-point blocks at a time. Plain
/// pointers with constant offsets, so that V8 folds them into the loads.
///
/// SAFETY: `out` points to 256 and `t` to 3 `Q` complex values.
#[inline(always)]
unsafe fn stage<const Q: usize>(out: *mut v128, t: *const v128) {
    let mut block = out;
    let end = out.wrapping_add(512);
    while block < end {
        let (mut p, mut t) = (block, t);
        let row = block.wrapping_add(2 * Q);
        while p < row {
            let tw = |i: usize, p: *mut v128| -> C {
                let (x, w) = ([*p, *p.add(1)], [*t.add(2 * i), *t.add(2 * i + 1)]);
                mul(x, w)
            };
            let (p1, p2, p3) = (p.add(2 * Q), p.add(4 * Q), p.add(6 * Q));
            let v0 = [*p, *p.add(1)];
            let v2 = tw(1, p2);
            let (a, b) = (add(v0, v2), sub(v0, v2));
            let (v1, v3) = (tw(0, p1), tw(2, p3));
            let (c, d) = (add(v1, v3), sub(v1, v3));
            *p = f32x4_add(a[0], c[0]);
            *p.add(1) = f32x4_add(a[1], c[1]);
            *p2 = f32x4_sub(a[0], c[0]);
            *p2.add(1) = f32x4_sub(a[1], c[1]);
            *p1 = f32x4_add(b[0], d[1]);
            *p1.add(1) = f32x4_sub(b[1], d[0]);
            *p3 = f32x4_sub(b[0], d[1]);
            *p3.add(1) = f32x4_add(b[1], d[0]);
            p = p.add(2);
            t = t.add(6);
        }
        block = block.wrapping_add(8 * Q);
    }
}

impl Default for DfSoa {
    fn default() -> DfSoa {
        let mut tw = Vec::with_capacity(GROUPS * TW);
        for g in 0..GROUPS {
            let r = |l: usize| 4 * g + l;
            tw.push(lanes(|l| cis(r(l), 256)));
            tw.extend((1..4).map(|p| lanes(|l| cis(p * r(l), 1024))));
            for len in [16, 64, 256] {
                for q in 0..len / 4 {
                    tw.extend((1..4).map(|p| lanes(|l| cis(p * (256 * q + r(l)), 256 * len))));
                }
            }
        }
        let leaf = std::array::from_fn(|b| ((b >> 4) | (b & 12) | (b & 3) << 4) as u8);
        DfSoa { tw, leaf }
    }
}

impl DfSoa {
    /// Bins `256 q + r` for the four r of `group`, q = 0..256, into `out`.
    #[inline(always)]
    fn transform<const LONG: bool>(&self, x: &[f32], group: usize, out: &mut [C; 256]) {
        assert!(x.len() == if LONG { 512 } else { 256 });
        let tw: &[C; TW] = self.tw[group * TW..].first_chunk().unwrap();
        let x = x.as_ptr();
        let out = out.as_mut_ptr();
        // SAFETY: input indices are < 256 (+ 256 if LONG); output indices are
        // block + column + 3 * len / 4 < 256; tw indices < TW by construction.
        unsafe {
            for (b, &n) in self.leaf.iter().enumerate() {
                let input = |p: usize| -> C {
                    let n = n as usize + 64 * p;
                    let a = v128_load32_splat(x.add(n).cast());
                    let t = tw.get_unchecked(p);
                    if !LONG {
                        return if p == 0 { [a, f32x4_splat(0.0)] } else { [f32x4_mul(a, t[0]), f32x4_mul(a, t[1])] };
                    }
                    let c = v128_load32_splat(x.add(n + 256).cast());
                    let v = [f32x4_add(a, f32x4_mul(c, tw[0][0])), f32x4_mul(c, tw[0][1])];
                    if p == 0 { v } else { mul(v, *t) }
                };
                let v = bf4([input(0), input(1), input(2), input(3)]);
                for (i, v) in v.into_iter().enumerate() {
                    *out.add(4 * b + i) = v;
                }
            }
            let t = tw.as_ptr().add(4).cast::<v128>();
            let out = out.cast::<v128>();
            stage::<4>(out, t);
            stage::<16>(out, t.add(6 * 4));
            stage::<64>(out, t.add(6 * (4 + 16)));
        }
    }

    /// Sum over `items` of `10 log10 max(|X + room|^2, 1e-24)`, per bin, into
    /// `out[0..=32768]`. `lf`: remainder spectra from `lf_basis` (`[group]`).
    pub fn accumulate(&self, items: &[Item], lf: &[Vec<[v128; 2]>], out: &mut [f32]) {
        let zero = f32x4_splat(0.0);
        let mut spec = [[zero; 2]; 256];
        for g in 0..GROUPS {
            // Sum of logs = log of the product: multiply mantissas, add
            // exponents, and take one logarithm per bin at the end.
            let mut acc = [[f32x4_splat(1.0), zero]; 256];
            for (n, it) in items.iter().enumerate() {
                if it.x.len() == 512 {
                    self.transform::<true>(it.x, g, &mut spec);
                } else {
                    self.transform::<false>(it.x, g, &mut spec);
                }
                for (b, &c) in it.coef.iter().enumerate() {
                    let c = f32x4_splat(c);
                    let basis = &lf[b][g * 2 * LF_Q..][..2 * LF_Q];
                    for (i, v) in basis.iter().enumerate() {
                        let q = if i < LF_Q { i } else { 256 - 2 * LF_Q + i };
                        spec[q] = [
                            f32x4_add(spec[q][0], f32x4_mul(c, v[0])),
                            f32x4_add(spec[q][1], f32x4_mul(c, v[1])),
                        ];
                    }
                }
                // The floor only matters for empty spectra; adding it is
                // cheaper than a max, which LLVM lowers to a compare and blend.
                let floor = f32x4_splat(1e-24);
                let mantissa = i32x4_splat(0x007f_ffff);
                let one = f32x4_splat(1.0);
                let mut power = |q: usize, v: C| {
                    let p = f32x4_add(f32x4_add(f32x4_mul(v[0], v[0]), f32x4_mul(v[1], v[1])), floor);
                    let a = &mut acc[q];
                    a[1] = i32x4_add(a[1], u32x4_shr(p, 23));
                    a[0] = f32x4_mul(a[0], v128_or(v128_and(p, mantissa), one));
                };
                match it.room.map(|r| &r[g * 256..][..256]) {
                    Some(room) => {
                        for (q, (v, r)) in spec.iter().zip(room).enumerate() {
                            power(q, add(*v, *r));
                        }
                    }
                    None => spec.iter().enumerate().for_each(|(q, v)| power(q, *v)),
                }
                if n % 64 == 63 {
                    // Keep the mantissa product in range.
                    for [m, e] in acc.iter_mut() {
                        *e = i32x4_add(*e, i32x4_sub(u32x4_shr(*m, 23), i32x4_splat(127)));
                        *m = v128_or(v128_and(*m, mantissa), one);
                    }
                }
            }
            let bias = i32x4_splat(127 * items.len() as i32);
            for (q, [m, e]) in acc.iter().enumerate() {
                let e = f32x4_convert_i32x4(i32x4_sub(*e, bias));
                let a = f32x4_add(f32x4_mul(e, f32x4_splat(3.010_3)), unsafe { fast_pow_to_db_v128(*m) });
                let mut l = [0.0f32; 4];
                unsafe { v128_store(l.as_mut_ptr() as *mut v128, a) };
                for (i, v) in l.into_iter().enumerate() {
                    let r = 4 * g + i;
                    let k = 256 * q + r;
                    if r < 128 || (r == 128 && k < HALF) {
                        out[if k < HALF { k } else { N - k }] = v;
                    }
                }
            }
        }
    }

    fn pick(spec: &[Complex<f32>], k: usize) -> (f32, f32) {
        let k = k % N;
        let (c, s) = if k < HALF { (k, 1.0) } else { (N - k, -1.0) };
        spec.get(c).map_or((0.0, 0.0), |v| (v.re, s * v.im))
    }

    /// Half spectrum -> `[group][q]` layout.
    pub fn transpose(spec: &[Complex<f32>]) -> Spec {
        (0..GROUPS * 256)
            .map(|i| lanes(|l| Self::pick(spec, 256 * (i % 256) + 4 * (i / 256) + l)))
            .collect()
    }

    /// Low bins of a remainder spectrum -> `[group][2 * LF_Q]`: slots that map
    /// to bins below 4096 at either end of the q range.
    pub fn lf_basis(spec: &[Complex<f32>]) -> Vec<[v128; 2]> {
        (0..GROUPS * 2 * LF_Q)
            .map(|i| {
                let (g, s) = (i / (2 * LF_Q), i % (2 * LF_Q));
                let q = if s < LF_Q { s } else { 256 - 2 * LF_Q + s };
                lanes(|l| Self::pick(spec, 256 * q + 4 * g + l))
            })
            .collect()
    }
}
