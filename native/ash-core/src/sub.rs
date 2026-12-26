//! LF-extension (sub) BRIR: level, shift and polarity against the BRIR sample
//! (js/ash-synthesis.js Stage 4), then low-pass and fade.

use crate::cells::{decay_len, DECAY};
use crate::dsp::*;
use crate::fft::*;
use crate::session::Session;

/// Whether two buffers hold the same bits; float `==` is not vectorized.
fn same<T>(a: &[T], b: &[T]) -> bool {
    let words = |x: &[T]| unsafe { std::slice::from_raw_parts(x.as_ptr().cast::<u32>(), std::mem::size_of_val(x) / 4) };
    a.len() == b.len() && words(a).chunks(1024).zip(words(b).chunks(1024)).all(|(a, b)| a.iter().zip(b).fold(0, |d, (a, b)| d | (a ^ b)) == 0)
}

/// A leveled sub and its alignment band, reusable for any BRIR sample.
pub struct SubAlign {
    /// Raw sub, `[2][nfft]`, and the filters it was prepared with.
    sub: Vec<f32>,
    filters: Vec<f64>,
    align_len: usize,
    fade: Vec<f64>,
    nfft: usize,
    fc: f64,
    fb: bool,
    work: Vec<f32>,
    lp: Vec<f32>,
    /// Shift and polarity `out` was made for.
    placed: Option<(i64, f32)>,
    out: Vec<f32>,
    /// Changes whenever `out` does.
    pub revision: u32,
}

impl SubAlign {
    pub fn new(s: &mut Session, sub: &[f32], lp_sos: &[f64], fc: f64, nfft: usize) -> SubAlign {
        let mut work: Vec<f32> = sub[..2 * nfft].to_vec();
        // Band level from sub ch0.
        let mut spec = vec![Complex::new(0.0f32, 0.0f32); nfft / 2 + 1];
        s.fft_cache.rfft_c(&work[..nfft], nfft, &mut spec);
        let bin = |hz: f64| ((hz * nfft as f64 / 44100.0) as usize).min(nfft / 2 + 1);
        let band = &spec[bin(20.0)..bin(170.0)];
        let level = band.iter().map(|c| (c.re * c.re + c.im * c.im).sqrt() as f64).sum::<f64>() / band.len().max(1) as f64;
        if level != 0.0 {
            scale_f32_inplace(&mut work, (1.0 / level) as f32);
        }
        let mut lp = work[..nfft].to_vec();
        sos_filtfilt_inplace(&mut lp, lp_sos, &mut s.sos_scratch);
        SubAlign {
            sub: sub.to_vec(),
            filters: Vec::new(),
            align_len: lp_sos.len(),
            fade: Vec::new(),
            nfft,
            fc,
            fb: false,
            work,
            lp,
            placed: None,
            out: vec![0.0; 2 * nfft],
            revision: 0,
        }
    }

    pub fn out(&self) -> &[f32] {
        &self.out
    }

    /// Samples of the BRIR that the search looks at.
    fn span(&self) -> usize {
        (47 * 25 + ((44100.0 / self.fc) * 0.95) as usize).min(self.nfft)
    }

    /// Shift and polarity with the largest swing of `brir_lp + sub`.
    fn search(&self, brir_lp: &[f32]) -> (i64, f32) {
        let (nfft, fs) = (self.nfft, 44100.0f64);
        let shift_quota = ((1.05 * fs) / self.fc / 2.0) as i64;
        let min_shift = (-(shift_quota as f64) / 2.0 / 10.0).floor() as i64 * 10;
        let max_shift = ((shift_quota as f64) / 2.0 / 10.0).ceil() as i64 * 10;
        let peak_window = ((fs / self.fc) * 0.95) as usize;

        // Evaluate both polarities (+1, -1) simultaneously without inner rem_euclid
        // and pre-aggregating into 25-sample chunks so overlapping hops don't
        // rescan the same samples 16x.
        let n = nfft as i64;
        let max_end = (47 * 25 + peak_window).min(nfft);
        let full_chunks = max_end / 25;
        let mut cmin_p = vec![0.0f32; full_chunks + 1];
        let mut cmax_p = vec![0.0f32; full_chunks + 1];
        let mut cmin_n = vec![0.0f32; full_chunks + 1];
        let mut cmax_n = vec![0.0f32; full_chunks + 1];
        let mut sum_p = vec![0.0f32; max_end];
        let mut sum_n = vec![0.0f32; max_end];

        let (mut best_p, mut shift_p) = (f64::NEG_INFINITY, min_shift);
        let (mut best_n, mut shift_n) = (f64::NEG_INFINITY, min_shift);
        let mut sh = min_shift;
        while sh < max_shift {
            // Fill sum_p[0..max_end] and sum_n[0..max_end] with wrapped index split
            let mut si = (-sh).rem_euclid(n) as usize;
            let mut i = 0usize;
            while i < max_end {
                let run = (max_end - i).min(nfft - si);
                for k in 0..run {
                    let b = brir_lp[i + k];
                    let s = self.lp[si + k];
                    sum_p[i + k] = b + s;
                    sum_n[i + k] = b - s;
                }
                i += run;
                si = (si + run) % nfft;
            }
            // Precompute 25-sample chunk min/max
            for ch in 0..full_chunks {
                let base = ch * 25;
                let (mut mnp, mut mxp) = (sum_p[base], sum_p[base]);
                let (mut mnn, mut mxn) = (sum_n[base], sum_n[base]);
                for k in 1..25 {
                    let vp = sum_p[base + k];
                    let vn = sum_n[base + k];
                    if vp < mnp { mnp = vp; }
                    if vp > mxp { mxp = vp; }
                    if vn < mnn { mnn = vn; }
                    if vn > mxn { mxn = vn; }
                }
                cmin_p[ch] = mnp;
                cmax_p[ch] = mxp;
                cmin_n[ch] = mnn;
                cmax_n[ch] = mxn;
            }
            let (mut hp_best, mut hn_best) = (0.0f64, 0.0f64);
            for hop in 0..48usize {
                let start = hop * 25;
                let end = (start + peak_window).min(nfft);
                if end <= start {
                    continue;
                }
                let end_chunk = end / 25;
                let (mut mnp, mut mxp) = (f32::INFINITY, f32::NEG_INFINITY);
                let (mut mnn, mut mxn) = (f32::INFINITY, f32::NEG_INFINITY);
                for ch in hop..end_chunk {
                    if cmin_p[ch] < mnp { mnp = cmin_p[ch]; }
                    if cmax_p[ch] > mxp { mxp = cmax_p[ch]; }
                    if cmin_n[ch] < mnn { mnn = cmin_n[ch]; }
                    if cmax_n[ch] > mxn { mxn = cmax_n[ch]; }
                }
                for idx in (end_chunk * 25)..end {
                    let vp = sum_p[idx];
                    let vn = sum_n[idx];
                    if vp < mnp { mnp = vp; }
                    if vp > mxp { mxp = vp; }
                    if vn < mnn { mnn = vn; }
                    if vn > mxn { mxn = vn; }
                }
                let ppp = (mxp as f64) - (mnp as f64);
                let ppn = (mxn as f64) - (mnn as f64);
                if ppp > hp_best { hp_best = ppp; }
                if ppn > hn_best { hn_best = ppn; }
            }
            if hp_best > best_p {
                best_p = hp_best;
                shift_p = sh;
            }
            if hn_best > best_n {
                best_n = hn_best;
                shift_n = sh;
            }
            sh += 10;
        }

        if best_p > best_n {
            (shift_p, 1.0)
        } else {
            (shift_n, -1.0)
        }
    }

    /// Shift and polarity for `room` plus a gain times `cell`, as a function of
    /// that gain: the alignment band is linear in the sample.
    pub fn for_gains<'a>(&'a self, room: &[f32], cell: &[f32], scratch: &mut Vec<f32>) -> impl Fn(f64) -> (i64, f32) + 'a {
        let lp_sos = &self.filters[..self.align_len];
        let ring = decay_len(lp_sos, DECAY).min(20000);
        let len = (self.span() + ring).min(self.nfft);
        let mut band = |x: &[f32]| {
            let mut lp = vec![0.0f32; len];
            let n = x.len().min(len);
            lp[..n].copy_from_slice(&x[..n]);
            sos_filtfilt_padded(&mut lp, lp_sos, ring, scratch);
            lp.truncate(self.span());
            lp
        };
        let (room, cell) = (band(room), band(cell));
        move |gain| self.search(&room.iter().zip(&cell).map(|(r, c)| (*r as f64 + gain * *c as f64) as f32).collect::<Vec<_>>())
    }

    /// The output for a shift and polarity.
    pub fn at(&self, (shift, pol): (i64, f32), scratch: &mut Vec<f32>) -> Vec<f32> {
        let mut out = vec![0.0f32; 2 * self.nfft];
        self.fill(shift, pol, &mut out, scratch);
        out
    }

    fn fill(&self, shift: i64, pol: f32, out: &mut [f32], scratch: &mut Vec<f32>) {
        self.place(shift, pol, out);
        let (l, r) = out.split_at_mut(self.nfft);
        sos_filter_pair_inplace(l, r, &self.filters[self.align_len..], self.fb, scratch);
        for ch in [l, r] {
            ch.iter_mut().zip(&self.fade).for_each(|(s, f)| *s = (*s as f64 * f) as f32);
        }
    }

    fn place(&self, shift: i64, pol: f32, out: &mut [f32]) {
        let nfft = self.nfft;
        for c in 0..2 {
            let src_base = c * nfft;
            let dst = &mut out[src_base..src_base + nfft];
            let mut si = (-shift).rem_euclid(nfft as i64) as usize;
            let mut i = 0usize;
            while i < nfft {
                let run = (nfft - i).min(nfft - si);
                for k in 0..run {
                    dst[i + k] = self.work[src_base + si + k] * pol;
                }
                i += run;
                si = (si + run) % nfft;
            }
            if shift < 0 {
                let tail_start = (nfft as i64 + shift) as usize;
                dst[tail_start..].fill(0.0);
                for (i, slot) in dst.iter_mut().enumerate().take(30.min(nfft)) {
                    let hann = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / 59.0).cos();
                    *slot *= hann as f32;
                }
            }
        }
    }
}

impl Session {
    /// One-shot alignment of `[2][nfft]` `sub` to `brir_sample`.
    pub fn align_sub_brir(&mut self, sub: &[f32], brir_sample: &[f32], lp_sos: &[f64], fc: f64, nfft: usize, out: &mut [f32]) {
        let a = SubAlign::new(self, sub, lp_sos, fc, nfft);
        let mut lp = brir_sample[..nfft].to_vec();
        sos_filtfilt_inplace(&mut lp, lp_sos, &mut self.sos_scratch);
        let (shift, pol) = a.search(&lp);
        a.place(shift, pol, out);
    }

    /// Aligned, low-passed and faded sub for an engine configuration; what
    /// does not depend on `sample` is kept in `cached`.
    pub fn sub_for(
        &mut self,
        cached: &mut Option<SubAlign>,
        lf: &crate::engine::LfParams,
        fade: &[f64],
        sample: &[f32],
    ) {
        let nfft = sample.len();
        let filters = [lf.align_lp, lf.lp].concat();
        if !cached.as_ref().is_some_and(|c| {
            c.nfft == nfft && c.fc == lf.fc && c.fb == lf.fb && c.filters == filters && same(&c.fade, fade) && same(&c.sub, lf.sub)
        }) {
            let mut c = SubAlign::new(self, lf.sub, lf.align_lp, lf.fc, nfft);
            c.revision = cached.as_ref().map_or(0, |old| old.revision);
            (c.filters, c.fade, c.fb) = (filters, fade.to_vec(), lf.fb);
            *cached = Some(c);
        }
        let c = cached.as_mut().unwrap();
        // The search only sees the start; later input matters no further than
        // the filter's memory reaches.
        let ring = decay_len(lf.align_lp, DECAY).min(20000);
        let mut lp = sample[..(c.span() + ring).min(nfft)].to_vec();
        sos_filtfilt_padded(&mut lp, lf.align_lp, ring, &mut self.sos_scratch);
        lp.resize(nfft, 0.0);
        let (shift, pol) = c.search(&lp);
        if c.placed != Some((shift, pol)) {
            let mut out = std::mem::take(&mut c.out);
            c.fill(shift, pol, &mut out, &mut self.sos_scratch);
            c.out = out;
            c.placed = Some((shift, pol));
            c.revision += 1;
        }
    }
}
