//! One room pair of the engine: level, fade, delay, LF high-pass, spectra.

use crate::cells::decay_len;
use crate::fft::*;
use crate::session::{Session, DF_HALF, DF_NF};
use crate::dsp::fast_pow_to_db_f32;
use crate::spectrum::normalize_band_db_sum;

/// Samples normalize_brir_band looks at, and its band in Hz.
const LEVEL_LEN: usize = 10000;
const BAND: [f64; 2] = [600.0, 1400.0];
/// 200 dB: the high-pass is not run on input further away than this.
const DECAY: f64 = 23.0;

pub struct RoomParams<'a> {
    /// The fade window is 1 before `fade_start`, `fade`, then 0.
    pub fade: &'a [f64],
    pub fade_start: usize,
    pub delay: usize,
    pub sos: &'a [f64],
    pub fb: bool,
}

impl Session {
    /// `pair` is `[2][n]`, zero from `len` on in each ear. Writes the left ear
    /// before the high-pass to `sample` and both 65536-point half spectra to
    /// `spec` unless they are empty. Returns the dB sum and bin count of
    /// normalize_brir_band, and the length of the result.
    pub fn room_pair(&mut self, pair: &mut [f32], len: usize, p: &RoomParams, spec: &mut [Complex<f32>], sample: &mut [f32]) -> (f64, usize, usize) {
        let n = pair.len() / 2;
        let (sum, count) = if n == DF_NF {
            let [from, to] = BAND.map(|f| (f * n as f64 / 44100.0) as usize);
            let fft = self.fft_cache.rfft64k();
            let sum = pair
                .chunks_exact(n)
                .map(|x| fft.rfft_bins(&x[..len.min(LEVEL_LEN)], from, to).map(|c| fast_pow_to_db_f32(c.re * c.re + c.im * c.im) as f64).sum::<f64>())
                .sum();
            (sum, 2 * (to - from))
        } else {
            normalize_band_db_sum(&mut self.fft_cache, pair, 2, n, LEVEL_LEN, n, 44100.0, BAND[0], BAND[1])
        };

        let kept = len.min(p.fade_start + p.fade.len()).min(n.saturating_sub(p.delay));
        let mut end = kept + p.delay;
        let (l, r) = pair.split_at_mut(n);
        for x in [&mut *l, &mut *r] {
            if p.fade_start < kept {
                x[p.fade_start..kept].iter_mut().zip(p.fade).for_each(|(x, f)| *x = (*x as f64 * f) as f32);
            }
            x.copy_within(..kept, p.delay.min(n - kept));
            x[..p.delay.min(n)].fill(0.0);
            x[end.min(n)..len.max(end).min(n)].fill(0.0);
        }
        if !sample.is_empty() {
            sample.copy_from_slice(l);
        }
        if !p.sos.is_empty() {
            let ring = decay_len(p.sos, DECAY);
            end = (end + ring).min(n);
            crate::sos_pair::filter_pair_span(l, r, p.sos, p.fb, ring.min(20000), end, &mut self.sos_scratch);
        }
        for (x, s) in pair.chunks_exact(n).zip(spec.chunks_exact_mut(DF_HALF)) {
            self.fft_cache.rfft_c(&x[..end.min(DF_NF)], DF_NF, s);
        }
        (sum, count, end)
    }
}
