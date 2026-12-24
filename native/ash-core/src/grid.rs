//! HRIR grid from a SOFA dataset: nearest measurement per direction, peak
//! alignment, diffuse-field EQ. Workers hold the distinct measurements in
//! use (`pairs`), not the grid.

use crate::chain::{level_ends, DB_TO_LN};
use crate::dsp::*;
use crate::fft::*;
use crate::session::{Session, AZIMS, DF_HALF, DF_NF, ELEVS, HRIR};
use crate::spectrum::*;

/// Sample the earlier ear's peak is moved to.
const PEAK_AT: usize = 58;

/// Nearest measurement (first of equals) for every (elevation, azimuth) of
/// the grid after the direction fix `kind` (js/ash-worker-pool.js `ashFixKindOf`).
pub fn nearest_grid(positions: &[f32], kind: i32, d_az: f32, d_el: f32, out: &mut [i32]) {
    // (elevation, azimuth, index) by elevation: the search runs outwards from
    // the target's elevation and ends once that alone is too far away.
    let mut by_el: Vec<(f32, f32, i32)> = positions.chunks_exact(3).zip(0..).map(|(p, i)| (p[1], p[0], i)).collect();
    by_el.sort_by(|a, b| a.0.total_cmp(&b.0));
    for (i, out) in out[..ELEVS * AZIMS].iter_mut().enumerate() {
        let (mut t_az, mut t_el) = ((i % AZIMS) as f32 * 5.0, (i / AZIMS) as f32 * 5.0 - 60.0);
        match kind {
            1 => t_az = -t_az,
            2 | 6 => t_az += 180.0,
            3 => t_az += 90.0,
            4 => t_az -= 90.0,
            5 => t_el = -t_el,
            7 => t_az += d_az,
            8 => t_el += d_el,
            _ => {}
        }
        if kind != 0 {
            t_az = ((t_az % 360.0) + 360.0) % 360.0;
            t_el = t_el.clamp(-90.0, 90.0);
        }
        let (below, above) = by_el.split_at(by_el.partition_point(|p| p.0 < t_el));
        let mut best = (f32::INFINITY, 0);
        for side in [&mut above.iter() as &mut dyn Iterator<Item = &(f32, f32, i32)>, &mut below.iter().rev()] {
            for &(el, az, i) in side {
                let (a, e) = (az - t_az, el - t_el);
                if e * e > best.0 {
                    break;
                }
                let d = e * e + a * a;
                if d < best.0 || d == best.0 && i < best.1 {
                    best = (d, i);
                }
            }
        }
        *out = best.1;
    }
}

pub struct Resampler<'a> {
    pub taps: &'a [f32],
    pub up: i64,
    pub down: i64,
    pub half: i64,
}

impl Session {
    /// Load measurements `[n][n_recv][ir_len]` as peak-aligned 44.1 kHz cells.
    /// Peaks are searched after the low-pass `lp`; at most `keep` samples of
    /// each response are used.
    pub fn pairs_load(&mut self, ir: &[f32], n_recv: usize, ir_len: usize, keep: usize, lp: &[f64], rs: Option<Resampler>) {
        let n = ir.len() / (n_recv * ir_len).max(1);
        let mut pairs = std::mem::take(&mut self.pairs);
        pairs.resize(n * 2 * HRIR, 0.0);
        self.align_pairs(ir, n_recv, ir_len, keep, lp, rs, &mut pairs);
        self.pairs = pairs;
    }

    /// The same into `out`, `[n][2][256]`.
    #[allow(clippy::too_many_arguments)]
    pub fn align_pairs(&mut self, ir: &[f32], n_recv: usize, ir_len: usize, keep: usize, lp: &[f64], rs: Option<Resampler>, out: &mut [f32]) {
        out.fill(0.0);
        let mut scratch = std::mem::take(&mut self.sos_scratch);
        for (ir, cell) in ir.chunks_exact(n_recv * ir_len).zip(out.chunks_exact_mut(2 * HRIR)) {
            let ears: [Vec<f32>; 2] = [0, 1].map(|c| {
                let raw = &ir[c.min(n_recv - 1) * ir_len..][..ir_len];
                match &rs {
                    Some(r) => {
                        let mut out = vec![0.0f32; (ir_len as i64 * r.up).div_euclid(r.down) as usize + (ir_len as i64 * r.up % r.down != 0) as usize];
                        resample_poly(raw, r.taps, r.up, r.down, r.half, &mut out);
                        out
                    }
                    None => raw.to_vec(),
                }
            });
            let [mut l, mut r] = ears.clone();
            sos_filter_pair_inplace(&mut l, &mut r, lp, false, &mut scratch);
            let first_max = |x: &[f32]| (1..x.len()).fold(0, |m, i| if x[i] > x[m] { i } else { m });
            let shift = PEAK_AT.min(l.len().saturating_sub(1)) as i64 - first_max(&l).min(first_max(&r)) as i64;
            for (src, dst) in ears.iter().zip(cell.chunks_exact_mut(HRIR)) {
                let len = keep.min(src.len()).min(HRIR);
                let (from, to) = ((-shift).max(0) as usize, shift.max(0) as usize);
                if to < len && from < src.len() {
                    let n = (len - to).min(src.len() - from);
                    dst[to..to + n].copy_from_slice(&src[from..from + n]);
                }
            }
        }
        self.sos_scratch = scratch;
    }

    /// Sum over all cells of `weight[measurement] * dB spectrum`.
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    pub fn pairs_db_sum(&mut self, weight: &[i32], out: &mut [f32]) {
        let st = self.df_soa.get_or_insert_with(Default::default);
        let mut order: Vec<usize> = (0..weight.len()).collect();
        order.sort_by_key(|&i| weight[i]);
        let mut part = vec![0.0f32; DF_HALF];
        out.fill(0.0);
        for same in order.chunk_by(|&a, &b| weight[a] == weight[b]) {
            for batch in same.chunks(48) {
                let items: Vec<crate::dfsoa::Item> = batch
                    .iter()
                    .flat_map(|&i| self.pairs[i * 2 * HRIR..][..2 * HRIR].chunks_exact(HRIR))
                    .map(|x| crate::dfsoa::Item { x, room: None, coef: &[] })
                    .collect();
                st.fft.accumulate(&items, &[], &mut part);
                let w = weight[batch[0]] as f32;
                out.iter_mut().zip(&part).for_each(|(o, p)| *o += w * p);
            }
        }
    }

    /// Diffuse-field EQ `fir`, then the LF suppression high-pass, if any.
    pub fn pairs_finish(&mut self, fir: &[f32], sos: &[f64], zero_phase: bool) {
        let n = next_pow2(HRIR + fir.len() - 1);
        let plan = ConvPlan::build(&mut self.fft_cache, fir, n);
        let mut full = vec![0.0f32; n];
        for pair in self.pairs.chunks_exact_mut(2 * HRIR) {
            for cell in pair.chunks_exact_mut(HRIR) {
                self.fft_cache.convolve_real_c(cell, &plan, &mut full);
                cell.copy_from_slice(&full[..HRIR]);
            }
            if !sos.is_empty() {
                let (l, r) = pair.split_at_mut(HRIR);
                sos_filter_pair_inplace(l, r, sos, zero_phase, &mut self.sos_scratch);
            }
        }
    }

    /// Mean dB spectrum, corrected by the magnitudes `adj` for sparse datasets
    /// -> diffuse-field EQ. Also returns the corrected spectrum and its leveled,
    /// smoothed form, in dB, `[2][DF_HALF]`.
    pub fn grid_eq(&mut self, avg_db: &[f64], adj: &[f64], fir: &mut [f32], curves: &mut [f64]) {
        let (plain, leveled) = curves.split_at_mut(DF_HALF);
        plain.copy_from_slice(avg_db);
        plain.iter_mut().zip(adj).for_each(|(v, a)| *v += 20.0 * a.max(1e-12).log10());
        let mut db: Vec<f32> = plain.iter().map(|&v| v as f32).collect();
        level_ends(&mut db, 120.0, 18500.0, 44100.0);
        self.smooth_db(&mut db, 12.0);
        self.smooth_db(&mut db, 6.0);
        leveled.iter_mut().zip(&db).for_each(|(l, &v)| *l = v as f64);
        let ln: Vec<f64> = leveled.iter().map(|v| -v * DB_TO_LN).collect();
        let mut long = vec![0.0f32; 1024];
        min_phase_from_ln(&mut self.fft64_cache, &ln, DF_NF, 1024, false, &mut long);
        fir.copy_from_slice(&long[..fir.len()]);
    }

    /// dB spectrum of the `len`-tap minimum-phase filter for the dB curve `db`,
    /// smoothed to 1/`fraction` octave first unless that is 0.
    pub fn min_phase_db(&mut self, db: &[f64], fraction: f64, len: usize, out: &mut [f64]) {
        let mut db: Vec<f32> = db.iter().map(|&v| v as f32).collect();
        if fraction > 0.0 {
            self.smooth_db(&mut db, fraction);
        }
        let ln: Vec<f64> = db.iter().map(|&v| v as f64 * DB_TO_LN).collect();
        let mut fir = vec![0.0f32; len];
        min_phase_from_ln(&mut self.fft64_cache, &ln, DF_NF, len, false, &mut fir);
        let mut spec = vec![Complex::new(0.0f32, 0.0); DF_HALF];
        self.fft_cache.rfft_c(&fir, DF_NF, &mut spec);
        out.iter_mut().zip(&spec).for_each(|(o, c)| *o = 20.0 * (c.re.hypot(c.im) as f64).max(1e-12).log10());
    }
}
