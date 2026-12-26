//! EQ FIR design. It stays in the log domain throughout instead of
//! converting dB <-> magnitude between its smoothing steps.

use std::collections::HashMap;

use crate::dsp::*;
use crate::fft::*;
use crate::minphase::{FactorBasis, Twiddles};
use crate::session::{Session, DF_HALF};
use crate::spectrum::min_phase_from_ln;

pub const DB_TO_LN: f64 = std::f64::consts::LN_10 / 20.0;

/// Linear <-> log bin mapping for the 32769-bin octave smoothing.
struct LogGrid {
    /// log point -> (bin, fraction)
    fwd: Vec<(u32, f32)>,
    /// bin -> (log point, fraction)
    inv: Vec<(u32, f32)>,
    /// Gaussian per smoothing fraction: (radius, plan).
    kernels: HashMap<u64, (usize, ConvPlan)>,
}

impl LogGrid {
    fn new() -> LogGrid {
        let n = DF_HALF;
        let last = (n - 1) as f64;
        let xs: Vec<f64> = (0..n).map(|j| (last.ln() / last * j as f64).exp()).collect();
        let fwd = xs
            .iter()
            .map(|&x| {
                let j = (x as usize).min(n - 2);
                (j as u32, (x - j as f64) as f32)
            })
            .collect();
        let mut j = 0;
        let inv = (0..n)
            .map(|i| {
                let x = i as f64;
                while j < n - 2 && xs[j + 1] < x {
                    j += 1;
                }
                (j as u32, ((x - xs[j]) / (xs[j + 1] - xs[j])) as f32)
            })
            .collect();
        LogGrid { fwd, inv, kernels: HashMap::new() }
    }

    fn lerp(map: &[(u32, f32)], y: &[f32], out: &mut Vec<f32>) {
        out.clear();
        out.extend(map.iter().map(|&(j, t)| {
            let (a, b) = (y[j as usize], y[j as usize + 1]);
            a + t * (b - a)
        }));
    }

    /// js/ash-toolset.js `smoothGaussianOctaveAsh` on a dB curve.
    fn smooth(&mut self, cache: &mut FftCache, db: &mut Vec<f32>, fraction: f64) {
        let n = DF_HALF;
        let sigma = n as f64 / ((n - 1) as f64).log2() / fraction.max(1e-9) / 2.5;
        let (radius, plan) = self.kernels.entry(fraction.to_bits()).or_insert_with(|| {
            let radius = (4.0 * sigma + 0.5).floor().max(1.0) as usize;
            let k: Vec<f64> = (0..=2 * radius)
                .map(|i| (-0.5 * ((i as f64 - radius as f64) / sigma).powi(2)).exp())
                .collect();
            let sum: f64 = k.iter().sum();
            let k: Vec<f32> = k.iter().map(|v| (v / sum) as f32).collect();
            let len = next_pow2(8 * radius).max(4096);
            (radius, ConvPlan::build(cache, &k, len))
        });
        let mut log = Vec::with_capacity(n);
        Self::lerp(&self.fwd, db, &mut log);
        let mut ext = Vec::new();
        gaussian_ext(&log, *radius, &mut ext);
        // Overlap-save: `lead` samples per block repeat the previous one.
        let lead = 2 * *radius;
        let mut block = vec![0f32; plan.n];
        for (i, out) in log.chunks_mut(plan.n - lead).enumerate() {
            let from = i * (plan.n - lead);
            cache.convolve_real_c(&ext[from..(from + plan.n).min(ext.len())], plan, &mut block);
            out.copy_from_slice(&block[lead..lead + out.len()]);
        }
        let dc = db[0];
        Self::lerp(&self.inv, &log, db);
        db[0] = dc;
    }
}

struct SmoothedDf {
    settings: [u64; 4],
    input: Vec<u64>,
    curve: Vec<f32>,
}

#[derive(Default)]
pub struct Chain {
    pub eq: Vec<f32>,
    /// Rendered channels (engine.rs).
    pub out: Vec<f32>,
    grid: Option<LogGrid>,
    smoothed: Option<SmoothedDf>,
    pub basis: Option<FactorBasis>,
    twiddles: Option<Twiddles>,
    /// The EQ is the product of these: calibration, room target, driver ear,
    /// headphone roll-off, loudness.
    parts: [EqPart; 5],
}

#[derive(Default)]
struct EqPart {
    fir: Vec<f32>,
    /// Its spectrum at length `n`; 0 = not transformed yet.
    n: usize,
    spec: Vec<Complex<f32>>,
}

impl Chain {
    pub fn release_curve(&mut self) {
        self.smoothed = None;
        self.basis = None;
        self.twiddles = None;
        self.parts = Default::default();
    }

    pub fn set_part(&mut self, part: usize, fir: Vec<f32>) {
        self.parts[part] = EqPart { fir, ..Default::default() };
    }
}

pub struct EqParams {
    pub low_hz: f64,
    pub high_hz: f64,
    pub fs: f64,
    pub smooth_n: f64,
    pub factor: f64,
    pub fir_len: usize,
    pub simple: bool,
}

/// Hold a half spectrum's values at `low_hz` and `high_hz` out to its ends.
pub fn level_ends(db: &mut [f32], low_hz: f64, high_hz: f64, fs: f64) {
    let res = fs / crate::session::DF_NF as f64;
    let high = ((high_hz / res).floor() as usize).min(db.len() - 1);
    let low = ((low_hz / res).floor() as usize).min(high);
    let (vl, vh) = (db[low], db[high.max(1) - 1]);
    db[..low].fill(vl);
    if high > 0 {
        db[high..].fill(vh);
    }
}

impl Session {
    /// 1/`fraction`-octave Gaussian smoothing of a dB half spectrum.
    pub fn smooth_db(&mut self, db: &mut Vec<f32>, fraction: f64) {
        let grid = self.chain.grid.get_or_insert_with(LogGrid::new);
        grid.smooth(&mut self.fft_cache, db, fraction);
    }

    /// DF average (dB) -> smoothed curve (dB), js/ash-synthesis.js stage order.
    fn smoothed_df(&mut self, avg_db: &[f64], p: &EqParams) -> Vec<f32> {
        // Factor, CTF and FIR settings all apply after both smoothing
        // passes. Compare the input bits, since the ABI reuses pointers.
        let settings = [p.low_hz, p.high_hz, p.fs, p.smooth_n].map(f64::to_bits);
        let bits = || avg_db.iter().map(|x| x.to_bits());
        let saved = self.chain.smoothed.as_ref().filter(|s| s.settings == settings && bits().eq(s.input.iter().copied()));
        if let Some(s) = saved {
            return s.curve.clone();
        }
        let mut sorted = avg_db.to_vec();
        let median = *sorted.select_nth_unstable_by(DF_HALF / 2, f64::total_cmp).1;
        let mut db: Vec<f32> = avg_db.iter().map(|v| v.clamp(median - 20.0, median + 40.0) as f32).collect();
        level_ends(&mut db, p.low_hz, p.high_hz, p.fs);
        self.smooth_db(&mut db, 12.0);
        self.smooth_db(&mut db, p.smooth_n);
        self.chain.smoothed = Some(SmoothedDf { settings, input: bits().collect(), curve: db.clone() });
        db
    }

    /// Inverse calibration curve (dB).
    pub fn eq_curve(&mut self, avg_db: &[f64], p: &EqParams, adj: &[f64], ctf: &[f64]) -> Vec<f32> {
        let mut db = self.smoothed_df(avg_db, p);
        for (i, v) in db.iter_mut().enumerate() {
            let a = adj.get(i).map_or(0.0, |a| a * 0.8);
            let c = ctf.get(i).copied().unwrap_or(0.0);
            *v = (-(*v as f64 + a) * p.factor + c) as f32;
        }
        db
    }

    /// Minimum-phase FIR for an inverse curve (dB), then the target FIR.
    pub fn eq_design(&mut self, curve: &[f32], p: &EqParams, target: &[f32]) {
        let ln: Vec<f64> = curve.iter().map(|&v| v as f64 * DB_TO_LN).collect();
        let mut fir = vec![0f32; p.fir_len];
        min_phase_from_ln(&mut self.fft64_cache, &ln, crate::session::DF_NF, p.fir_len, p.simple, &mut fir);
        self.chain.eq = fir;
        if !target.is_empty() {
            let len = p.fir_len + target.len() - 1;
            let plan = ConvPlan::build(&mut self.fft_cache, target, conv_len(len));
            let mut full = vec![0f32; plan.n];
            self.fft_cache.convolve_real_c(&self.chain.eq, &plan, &mut full);
            full.truncate(len);
            self.chain.eq = full;
        }
    }

    pub fn eq_basis(&mut self, avg_db: &[f64], p: &EqParams, adj: &[f64], ctf: &[f64]) {
        let db = self.smoothed_df(avg_db, p);
        let a = db.iter().enumerate().map(|(i, &v)| -(v as f64 + adj.get(i).map_or(0.0, |a| a * 0.8)) * DB_TO_LN).collect();
        let c = ctf.iter().map(|v| v * DB_TO_LN).collect();
        self.chain.basis = Some(FactorBasis::new(&mut self.fft64_cache, a, c, p.fir_len, p.simple));
    }

    pub fn eq_factor(&mut self, factor: f64) {
        let basis = self.chain.basis.as_ref().expect("eq_basis first");
        let fir = basis.fir(&mut self.fft_cache, &mut self.fft64_cache, &mut self.chain.twiddles, factor);
        self.chain.set_part(0, fir);
    }

    /// Product of the parts. Only parts changed since the last call are
    /// transformed again while the length keeps its transform size.
    pub fn eq_combine(&mut self) {
        let used = || self.chain.parts.iter().filter(|p| !p.fir.is_empty());
        let len = 1 + used().map(|p| p.fir.len() - 1).sum::<usize>();
        if used().count() == 1 {
            self.chain.eq = used().next().unwrap().fir.clone();
            return;
        }
        let n = conv_len(len);
        let mut prod: Vec<Complex<f32>> = Vec::new();
        for part in self.chain.parts.iter_mut().filter(|p| !p.fir.is_empty()) {
            if part.n != n {
                part.spec.resize(n / 2 + 1, Complex::default());
                self.fft_cache.rfft_c(&part.fir, n, &mut part.spec);
                part.n = n;
            }
            if prod.is_empty() {
                prod = part.spec.clone();
            } else {
                mul_complex_inplace(&mut prod, &part.spec);
            }
        }
        self.chain.eq.resize(n, 0.0);
        self.fft_cache.irfft_c(&mut prod, n, &mut self.chain.eq);
        self.chain.eq.truncate(len);
    }
}
