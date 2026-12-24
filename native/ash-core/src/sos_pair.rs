//! Two-channel SOS cascades for WASM SIMD128: one channel per f64x2 lane and
//! all sections fused into one pass. Every lane performs the same f64
//! operations (and per-section f32 rounding) as the scalar kernels in
//! `dsp.rs`, so results are bit-identical (up to the sign of zeros).

use core::arch::wasm32::*;

use crate::dsp::sos_zi_steady;

#[derive(Clone, Copy)]
struct Section {
    b0: v128,
    b1: v128,
    b2: v128,
    a1: v128,
    a2: v128,
    z1: v128,
    z2: v128,
}

impl Section {
    #[inline(always)]
    unsafe fn step(&mut self, x: v128) -> v128 {
        let y = f64x2_add(f64x2_mul(self.b0, x), self.z1);
        self.z1 = f64x2_add(f64x2_sub(f64x2_mul(self.b1, x), f64x2_mul(self.a1, y)), self.z2);
        self.z2 = f64x2_sub(f64x2_mul(self.b2, x), f64x2_mul(self.a2, y));
        y
    }
}

/// Load sections with steady-state memory for initial inputs `x0` (zeros = none).
fn sections(sos: &[f64], x0: [f32; 2]) -> Vec<Section> {
    let zi = x0.map(|x| sos_zi_steady(sos, x as f64));
    sos.chunks_exact(5)
        .enumerate()
        .map(|(i, c)| Section {
            b0: f64x2_splat(c[0]),
            b1: f64x2_splat(c[1]),
            b2: f64x2_splat(c[2]),
            a1: f64x2_splat(c[3]),
            a2: f64x2_splat(c[4]),
            z1: f64x2(zi[0][i].0, zi[1][i].0),
            z2: f64x2(zi[0][i].1, zi[1][i].1),
        })
        .collect()
}

/// Run one interleaved sample through the cascade in place.
#[inline(always)]
unsafe fn cascade(p: *mut f32, secs: &mut [Section]) {
    let mut v = v128_load64_zero(p as *const u64);
    for s in secs.iter_mut() {
        v = f32x4_demote_f64x2_zero(s.step(f64x2_promote_low_f32x4(v)));
    }
    v128_store64_lane::<0>(v, p as *mut u64);
}

#[inline(always)]
unsafe fn run<const NSEC: usize>(p: *mut f32, range: (usize, usize), backward: bool, secs: &mut [Section]) {
    let mut s = [secs[0]; NSEC];
    s.copy_from_slice(&secs[..NSEC]);
    if backward {
        for i in (range.0..range.1).rev() {
            cascade(p.add(2 * i), &mut s);
        }
    } else {
        for i in range.0..range.1 {
            cascade(p.add(2 * i), &mut s);
        }
    }
    secs[..NSEC].copy_from_slice(&s);
}

fn pass(buf: &mut [f32], from: usize, to: usize, backward: bool, secs: &mut [Section]) {
    debug_assert!(buf.len() >= 2 * to);
    let p = buf.as_mut_ptr();
    for part in secs.chunks_mut(2) {
        unsafe {
            if part.len() == 2 {
                run::<2>(p, (from, to), backward, part);
            } else {
                run::<1>(p, (from, to), backward, part);
            }
        }
    }
}

/// Pair version of `sos_filtfilt_inplace` (`fb`) / `sos_filter_inplace`.
pub fn filter_pair_inplace(l: &mut [f32], r: &mut [f32], sos: &[f64], fb: bool, scratch: &mut Vec<f32>) {
    let n = l.len().min(r.len());
    filter_pair_span(l, r, sos, fb, 20000, n, scratch);
}

/// The same for signals whose samples from `n` on are zero and stay so, with
/// at most `pad` samples reflected at either end.
pub fn filter_pair_span(l: &mut [f32], r: &mut [f32], sos: &[f64], fb: bool, pad: usize, n: usize, scratch: &mut Vec<f32>) {
    let len = l.len().min(r.len());
    if sos.is_empty() || n == 0 || (fb && n == 1) {
        return;
    }
    let pad = if fb { (n - 1).min(pad) } else { 0 };
    let after = if n == len { pad } else { 0 };
    let total = pad + n + after;
    if scratch.len() < 2 * total {
        scratch.resize(2 * total, 0.0);
    }
    // Even reflection (padtype 'even') around both ends.
    let (left, rest) = scratch[..2 * total].split_at_mut(2 * pad);
    let (mid, right) = rest.split_at_mut(2 * n);
    for (s, i) in left.chunks_exact_mut(2).zip((1..=pad).rev()) {
        s.copy_from_slice(&[l[i], r[i]]);
    }
    for ((s, &a), &b) in mid.chunks_exact_mut(2).zip(&l[..n]).zip(&r[..n]) {
        s.copy_from_slice(&[a, b]);
    }
    for (j, s) in right.chunks_exact_mut(2).enumerate() {
        s.copy_from_slice(&[l[n - 2 - j], r[n - 2 - j]]);
    }
    let x0 = if fb { [scratch[0], scratch[1]] } else { [0.0; 2] };
    pass(scratch, 0, total, false, &mut sections(sos, x0));
    if fb {
        let x1 = [scratch[2 * total - 2], scratch[2 * total - 1]];
        pass(scratch, pad, total, true, &mut sections(sos, x1));
    }
    for (i, s) in scratch[2 * pad..2 * (pad + n)].chunks_exact(2).enumerate() {
        l[i] = s[0];
        r[i] = s[1];
    }
}
