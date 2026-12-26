//! Main-thread BRIR engine: every direction's BRIR is `eq * (cell + base)`,
//! with `cell` a closed-form filtered HRIR (cells.rs) and `base` the
//! filtered room of that azimuth plus the sub.

use crate::cells::HpModel;
use crate::dsp::*;
use crate::fft::*;
use crate::session::{Session, AZIMS, DF_NF, ELEVS, HRIR};
use crate::sub::SubAlign;

/// Samples convolved exactly by the peak scan; later ones are only bounded.
const EARLY: usize = 512;
const BLOCK: usize = 256;
/// Taps of the first test in the peak scan.
const FIRST: usize = 16;

/// A base channel for the peak scan.
struct Base {
    /// Its first samples after the EQ, their maximum and that from
    /// `HRIR + FIRST` on.
    out: [f32; EARLY],
    max: f64,
    after: f64,
    /// Bound on the later samples.
    late: f64,
}

// Four unscaled input spectra for the current preparation. The EQ may
// change freely as long as it still selects the same blocks.
struct StereoInputs {
    dirs: [i32; 4],
    crop: usize,
    blocks: Blocks,
    /// `[dir][ear][block][n / 2 + 1]`
    bins: Vec<Complex<f32>>,
}

/// Overlap-save blocks of one output channel: each is `hop` samples from
/// `lead` on of a transform of length `n`.
#[derive(Clone, Copy, PartialEq)]
pub struct Blocks {
    pub n: usize,
    pub lead: usize,
    pub hop: usize,
    pub count: usize,
}

impl Blocks {
    fn new(crop: usize, taps: usize) -> Blocks {
        let lead = taps.saturating_sub(1);
        let whole = conv_len(crop + lead);
        let n = conv_len(3 * taps).max(36864);
        if whole <= n {
            return Blocks { n: whole, lead: 0, hop: crop.max(1), count: 1 };
        }
        let hop = n - lead;
        Blocks { n, lead, hop, count: crop.div_ceil(hop) }
    }

    /// Spectra of the blocks of one input, `[block][n / 2 + 1]`.
    fn transform(&self, cache: &mut FftCache, input: &[f32], bins: &mut [Complex<f32>]) {
        let mut x = vec![0.0; self.lead];
        x.extend_from_slice(input);
        for (b, dst) in bins.chunks_exact_mut(self.n / 2 + 1).enumerate() {
            let x = &x[b * self.hop..];
            cache.rfft_c(&x[..self.n.min(x.len())], self.n, dst);
        }
    }

    /// The output for those spectra; `full` holds `n` samples.
    fn output(&self, cache: &mut FftCache, bins: &[Complex<f32>], eq: &ConvPlan, full: &mut [f32], out: &mut [f32]) {
        for (part, bins) in out.chunks_mut(self.hop).zip(bins.chunks_exact(self.n / 2 + 1)) {
            cache.convolve_spectra(bins, &eq.spec, self.n, full);
            part.copy_from_slice(&full[self.lead..][..part.len()]);
        }
    }
}

#[derive(Default)]
pub struct Engine {
    stereo: Option<StereoInputs>,
    eq_plan: Option<ConvPlan>,
    /// Inputs being transformed by others, and their samples.
    staged: Option<(StereoInputs, Vec<f32>)>,
    /// Largest certified initial floor for replaying a zero-seeded scan.
    pub replay_floor: f64,
    /// `[elev][azim][ear][256]`, as built from the dataset.
    pub grid: Vec<f32>,
    pub nfft: usize,
    /// Room group per 5-degree azimuth.
    pub group: Vec<u8>,
    /// `[group][ear][nfft]`: room after the high-pass, times `room_gain`
    /// still to be normalized and level-aligned.
    pub room: Vec<f32>,
    pub room_gain: f64,
    /// Room at the reference direction before the high-pass, `[nfft]`, and its
    /// 50-180 Hz bins (recomputed when empty).
    pub sample: Vec<f32>,
    pub sample_band: Vec<Complex<f32>>,
    /// `[group][ear][nfft]`: room and sub as heard (at least one group if a sub).
    pub base: Vec<f32>,
    /// Per base channel: largest L2 norm of 512 samples from `EARLY - 256` on.
    base_near: Vec<f64>,
    /// Per base channel: spectrum of its first `EARLY` samples, length `2 * EARLY`.
    base_heads: Vec<Vec<Complex<f32>>>,
    /// Per base channel: energy per 256-sample block.
    base_blocks: Vec<Vec<f64>>,
    sub: Option<SubAlign>,
    /// The sub at the placements that direct gains lead to (`sub_places`).
    places: Vec<((i64, f32), Vec<f32>)>,
    has_sub: bool,
    pub model: Option<HpModel>,
    /// `[elev][azim][ear][256 + nb]`, high-passed; `scale` is still to be applied.
    pub cells: Vec<f32>,
    /// Per cell: max |x|, L2 of samples < 256, L2 of the rest.
    stats: Vec<[f32; 3]>,
    /// Bit per elevation whose cells are filtered.
    pub ready: u32,
    /// Direct gain and level alignment.
    pub scale: f64,
    mirror: u32,
}

pub struct LfParams<'a> {
    pub sub: &'a [f32],
    pub align_lp: &'a [f64],
    pub lp: &'a [f64],
    pub hp: &'a [f64],
    pub fb: bool,
    pub fc: f64,
}

impl Engine {
    pub fn release_inputs(&mut self) {
        self.stereo = None;
        self.eq_plan = None;
    }

    /// What a direction's input is mixed from, unscaled: cells of `dirs`
    /// `[dir][ear][len]`, room of its azimuth and sub at each placement
    /// (js/ash-webgpu-ahead.js).
    pub fn parts(&mut self, dirs: &[i32], len: usize, out: &mut [f32]) {
        self.filter_cells(elev_mask(dirs));
        let (cells, rest) = out.split_at_mut(dirs.len() * len);
        let (room, subs) = rest.split_at_mut(dirs.len() * len);
        for i in 0..dirs.len() {
            let (elev, az, ear, at) = (dirs[i & !1] as usize, dirs[i | 1] as usize, i % 2, i * len..(i + 1) * len);
            self.cell_part((elev * AZIMS + az) * 2 + ear, &mut cells[at.clone()]);
            self.base_part(self.group.get(az).copied().unwrap_or(0) as usize * 2 + ear, &self.room, &mut room[at.clone()]);
            for (place, out) in self.places.iter().zip(subs.chunks_exact_mut(dirs.len() * len)) {
                self.base_part(ear, &place.1, &mut out[at.clone()]);
            }
        }
    }

    fn cell_part(&self, c: usize, out: &mut [f32]) {
        out.fill(0.0);
        self.add_cell_scaled(c, 1.0, out);
    }

    fn base_part(&self, ch: usize, from: &[f32], out: &mut [f32]) {
        out.fill(0.0);
        if let Some(x) = from.get(ch * self.nfft..(ch + 1) * self.nfft) {
            let len = out.len().min(x.len());
            out[..len].copy_from_slice(&x[..len]);
        }
    }

    /// The first `EARLY` samples of the parts and what bounds their later output
    /// for an EQ of `taps`: `[dir][ear]` cells, `[azimuth][ear]` room,
    /// `[placement][ear]` sub. Bounds are the L2 of a cell's samples and tail, or for a base its
    /// largest L2 over a short and over the EQ's length and its largest sample
    /// past the first 256.
    pub fn early_parts(&mut self, dirs: &[i32], crop: usize, taps: usize, out: &mut [f32], bounds: &mut [f32]) {
        self.filter_cells(elev_mask(dirs));
        let (len, span) = (EARLY.min(crop), taps.div_ceil(BLOCK) + 1);
        let window = |x: &[f32]| -> [f32; 3] {
            let b: Vec<f64> = x.chunks(BLOCK).map(energy).collect();
            let near = b[(EARLY - BLOCK) / BLOCK..].windows(2).map(|w| w[0] + w[1]).fold(0.0, f64::max);
            let mut run = 0.0;
            let sums = (0..b.len()).map(|i| {
                run += b[i] - if i >= span { b[i - span] } else { 0.0 };
                run
            });
            [near.sqrt() as f32, sums.fold(0.0, f64::max).sqrt() as f32, max_abs_f32(&x[EARLY - BLOCK..])]
        };
        let of = |x: &[f32]| x.chunks_exact(self.nfft.max(1)).map(window).collect::<Vec<_>>();
        let rooms = of(&self.room);
        let mut slots = out.chunks_exact_mut(EARLY).zip(bounds.chunks_exact_mut(4));
        for i in 0..dirs.len() {
            let c = (dirs[i & !1] as usize * AZIMS + dirs[i | 1] as usize) * 2 + i % 2;
            let (out, bound) = slots.next().unwrap();
            out.fill(0.0);
            self.cell_part(c, &mut out[..len]);
            bound[..2].copy_from_slice(&self.stats[c][1..]);
        }
        for i in 0..2 * AZIMS {
            let ch = self.group.get(i / 2).copied().unwrap_or(0) as usize * 2 + i % 2;
            let (out, bound) = slots.next().unwrap();
            out.fill(0.0);
            self.base_part(ch, &self.room, &mut out[..len]);
            bound[..3].copy_from_slice(&rooms.get(ch).copied().unwrap_or_default());
        }
        for (_, x) in &self.places {
            for (ear, b) in of(x).iter().enumerate() {
                let (out, bound) = slots.next().unwrap();
                out.fill(0.0);
                self.base_part(ear, x, &mut out[..len]);
                bound[..3].copy_from_slice(b);
            }
        }
    }

    pub fn inputs_begin(&mut self, dirs: &[i32], crop: usize, taps: usize) -> [usize; 6] {
        let blocks = Blocks::new(crop, taps);
        self.filter_cells(elev_mask(dirs));
        let len = blocks.lead + crop;
        let mut x = vec![0.0; 4 * len];
        for (i, x) in x.chunks_exact_mut(len).enumerate().filter(|(i, _)| dirs[i & !1] >= 0) {
            x[blocks.lead..].copy_from_slice(&self.channel(dirs[i & !1] as usize, dirs[i | 1] as usize, i % 2, crop));
        }
        let bins = vec![Complex::default(); 4 * blocks.count * (blocks.n / 2 + 1)];
        let at = [x.as_ptr() as usize, bins.as_ptr() as usize];
        self.staged = Some((StereoInputs { dirs: dirs.try_into().unwrap(), crop, blocks, bins }, x));
        [blocks.n, blocks.hop, blocks.count, len, at[0], at[1]]
    }

    pub fn inputs_end(&mut self, ok: bool) {
        self.stereo = self.staged.take().filter(|_| ok).map(|s| s.0);
    }

    /// Addresses of the spectra of the last `engine_render_begin`: inputs, EQ.
    pub fn spectra(&self) -> (usize, usize) {
        (self.stereo.as_ref().map_or(0, |s| s.bins.as_ptr() as usize), self.eq_plan.as_ref().map_or(0, |p| p.spec.as_ptr() as usize))
    }

    fn stride(&self) -> usize {
        HRIR + self.model.as_ref().map_or(0, |m| m.nb)
    }

    /// Dataset cell heard at (azimuth, ear) under hemisphere mirroring
    /// (0 = off, 1 = left from right, 2 = right from left).
    fn source(mirror: u32, az: usize, ear: usize) -> (usize, usize) {
        let mirrored = match mirror {
            1 => az <= AZIMS / 2,
            2 => az >= AZIMS / 2 || az == 0,
            _ => false,
        };
        match (mirrored, az) {
            (false, _) => (az, ear),
            (true, 0) | (true, 36) => (az, 1),
            (true, _) => (AZIMS - az, 1 - ear),
        }
    }

    /// Base channel for (azimuth, ear), if there is any room or sub.
    fn base_channel(&self, az: usize, ear: usize) -> Option<usize> {
        (!self.base.is_empty()).then(|| self.group.get(az).copied().unwrap_or(0) as usize * 2 + ear)
    }

    /// The first `out.len()` samples of cell `c`, added to `out`.
    fn add_cell(&self, c: usize, out: &mut [f32]) {
        self.add_cell_scaled(c, self.scale as f32, out);
    }

    fn add_cell_scaled(&self, c: usize, g: f32, out: &mut [f32]) {
        let y = &self.cells[c * self.stride()..][..self.stride()];
        out.iter_mut().zip(&y[..HRIR]).for_each(|(o, v)| *o += v * g);
        if out.len() > HRIR {
            for (&a, mode) in y[HRIR..].iter().zip(self.model.iter().flat_map(|m| &m.tail)) {
                out[HRIR..].iter_mut().zip(mode).for_each(|(o, &m)| *o += a * g * m);
            }
        }
    }

    /// Aligned sub, `[2][nfft]`, empty if unused.
    pub fn sub(&self) -> &[f32] {
        self.sub.as_ref().filter(|_| self.has_sub).map_or(&[], |s| s.out())
    }

    /// Address of placement `p` of `sub_places`, `[2][nfft]`.
    pub fn place_ptr(&self, p: usize) -> usize {
        self.places[p].1.as_ptr() as usize
    }

    pub fn sub_revision(&self) -> u32 {
        self.sub.as_ref().map_or(0, |s| s.revision)
    }

    /// Make the cells of the elevations in `elevs` available.
    pub fn filter_cells(&mut self, elevs: u32) {
        let stride = self.stride();
        self.cells.resize(ELEVS * AZIMS * 2 * stride, 0.0);
        self.stats.resize(ELEVS * AZIMS * 2, [0.0; 3]);
        let mut row = vec![0.0f32; AZIMS * 2 * HRIR];
        for elev in (0..ELEVS).filter(|e| (elevs & !self.ready) >> e & 1 == 1) {
            let src = &self.grid[elev * row.len()..][..row.len()];
            let dst = &mut self.cells[elev * AZIMS * 2 * stride..][..AZIMS * 2 * stride];
            let src = if self.mirror == 0 {
                src
            } else {
                for (c, out) in row.chunks_exact_mut(HRIR).enumerate() {
                    let (az, ear) = Engine::source(self.mirror, c / 2, c % 2);
                    out.copy_from_slice(&src[(az * 2 + ear) * HRIR..][..HRIR]);
                }
                &row[..]
            };
            filter_with_stats(self.model.as_ref(), src, dst, &mut self.stats[elev * AZIMS * 2..]);
        }
        self.ready |= elevs;
    }

    /// The model of the high-pass `hp` (empty = none).
    pub fn set_model(&mut self, hp: &[f64], fb: bool) {
        if hp.is_empty() {
            if self.model.take().is_some() {
                self.ready = 0;
            }
        } else if self.model.as_ref().is_none_or(|m| m.key != HpModel::key(hp, fb)) {
            self.model = Some(HpModel::new(hp, fb));
            self.ready = 0;
        }
    }

    /// Buffers for cells (and their stats) that are filtered elsewhere.
    pub fn alloc_cells(&mut self) {
        (self.mirror, self.ready) = (0, 0);
        self.cells.resize(ELEVS * AZIMS * 2 * self.stride(), 0.0);
        self.stats.resize(ELEVS * AZIMS * 2, [0.0; 3]);
    }

    pub fn stats_ptr(&self) -> usize {
        self.stats.as_ptr() as usize
    }

    /// EQ input of one direction and ear: base plus cell.
    pub fn channel(&self, elev: usize, az: usize, ear: usize, len: usize) -> Vec<f32> {
        let mut out = match self.base_channel(az, ear) {
            Some(ch) => self.base[ch * self.nfft..][..len.min(self.nfft)].to_vec(),
            None => Vec::new(),
        };
        out.resize(len, 0.0);
        self.add_cell((elev * AZIMS + az) * 2 + ear, &mut out);
        out
    }
}

impl Session {
    /// Level alignment, sub alignment, bases, cells and crop index for a new
    /// gain/filter.
    /// Returns (band level, crop index).
    pub fn engine_prepare(
        &mut self,
        gain: f64,
        mirror: u32,
        lf: Option<LfParams>,
        fade: &[f64],
        crop_db: f64,
        elevs: u32,
        defer_base: bool,
    ) -> (f64, usize) {
        let mut e = std::mem::take(&mut self.engine);
        e.release_inputs();
        let nfft = e.nfft;
        e.set_model(lf.as_ref().map_or(&[], |lf| lf.hp), lf.as_ref().is_some_and(|lf| lf.fb));

        // Reference: elevation 0, azimuth 30, left ear, unfiltered. Its level is
        // the mean magnitude over 50-180 Hz.
        let (src_az, src_ear) = Engine::source(mirror, 6, 0);
        let cell = &e.grid[((12 * AZIMS + src_az) * 2 + src_ear) * HRIR..][..HRIR];
        let bin = |hz: f64| (hz * nfft as f64 / 44100.0) as usize;
        let bins = bin(50.0)..bin(180.0);
        if e.sample_band.is_empty() {
            let sample = &e.sample[..e.sample.iter().rposition(|&v| v != 0.0).map_or(0, |i| i + 1)];
            e.sample_band = if nfft == DF_NF {
                self.fft_cache.rfft64k().rfft_bins(sample, bins.start, bins.end).collect()
            } else {
                let mut spec = vec![Complex::new(0.0f32, 0.0); nfft / 2 + 1];
                self.fft_cache.rfft_c(sample, nfft, &mut spec);
                spec[bins.clone()].to_vec()
            };
        }
        let level = band_level(&cell_band(cell, bins, nfft), &e.sample_band, gain);
        let inv = if level > 0.0 { 1.0 / level } else { 1.0 };

        let mut sub = std::mem::take(&mut e.sub);
        e.has_sub = lf.is_some();
        if let Some(lf) = &lf {
            let mut sample = e.sample.clone();
            sample.iter_mut().zip(cell).for_each(|(s, &v)| *s += (v as f64 * gain) as f32);
            self.sub_for(&mut sub, lf, fade, &sample);
        }
        e.sub = sub;

        e.scale = gain * inv;
        if e.mirror != mirror {
            (e.mirror, e.ready) = (mirror, 0);
        }
        e.filter_cells(elevs | 1 << 12);

        self.engine = e;
        let crop = if defer_base { 0 } else { self.finish_base(level, crop_db) };
        (level, crop)
    }

    /// Hold the sub at other placements, `[shift, polarity]` each (0, 0 = none).
    pub fn sub_places(&mut self, at: &[f64]) {
        let e = &mut self.engine;
        e.places = at
            .chunks_exact(2)
            .map(|p| {
                let key = (p[0] as i64, p[1] as f32);
                let sub = e.sub.as_ref().filter(|_| e.has_sub).map_or_else(|| vec![0.0; 2 * e.nfft], |s| s.at(key, &mut self.sos_scratch));
                (key, sub)
            })
            .collect();
    }

    /// `[level, sub shift, sub polarity, crop index]` that `engine_prepare` would
    /// find for other direct `gains` of the current engine. The crop index is -1
    /// where `sub_places` does not hold the placement.
    pub fn engine_gains(&mut self, gains: &[f64], crop_db: f64, out: &mut [f64]) {
        let e = std::mem::take(&mut self.engine);
        let nfft = e.nfft;
        let (src_az, src_ear) = Engine::source(e.mirror, 6, 0);
        let cell = &e.grid[((12 * AZIMS + src_az) * 2 + src_ear) * HRIR..][..HRIR];
        let bin = |hz: f64| (hz * nfft as f64 / 44100.0) as usize;
        let band = cell_band(cell, bin(50.0)..bin(180.0), nfft);
        let align = e.sub.as_ref().filter(|_| e.has_sub).map(|s| s.for_gains(&e.sample, cell, &mut self.sos_scratch));
        let mut parts = vec![0.0f32; 2 * nfft];
        let (c, r) = parts.split_at_mut(nfft);
        e.cell_part((12 * AZIMS + 6) * 2, c);
        e.base_part(e.group.get(6).copied().unwrap_or(0) as usize * 2, &e.room, r);
        let mut x = vec![0.0f32; nfft];
        for (&gain, out) in gains.iter().zip(out.chunks_exact_mut(4)) {
            let level = band_level(&band, &e.sample_band, gain);
            let inv = if level > 0.0 { 1.0 / level } else { 1.0 };
            let (a, b) = ((gain * inv) as f32, (inv * e.room_gain) as f32);
            let place = align.as_ref().map_or((0, 0.0), |f| f(gain));
            let crop = e.places.iter().find(|p| p.0 == place).map_or(-1.0, |(_, sub)| {
                for (i, x) in x.iter_mut().enumerate() {
                    *x = r[i] * b + sub[i] + c[i] * a;
                }
                crop_index(&x, crop_db) as f64
            });
            out.copy_from_slice(&[level, place.0 as f64, place.1 as f64, crop]);
        }
        drop(align);
        self.engine = e;
    }

    /// The GPU reads the separate room and sub spectra. Build the combined
    /// time-domain channels and peak bounds while calibration is in flight.
    pub fn finish_base(&mut self, level: f64, crop_db: f64) -> usize {
        let e = &mut self.engine;
        let nfft = e.nfft;
        let inv = if level > 0.0 { 1.0 / level } else { 1.0 };
        e.base.clear();
        e.base_near.clear();
        e.base_blocks.clear();
        e.base_heads.clear();
        if !e.room.is_empty() || e.has_sub {
            let channels = (e.room.len() / nfft).max(2);
            e.base.resize(channels * nfft, 0.0);
            let k = (inv * e.room_gain) as f32;
            let sub = if e.has_sub { e.sub.as_ref().map_or(&[][..], |s| s.out()) } else { &[] };
            for (c, base) in e.base.chunks_exact_mut(nfft).enumerate() {
                if let Some(room) = e.room.get(c * nfft..(c + 1) * nfft) {
                    base.iter_mut().zip(room).for_each(|(b, r)| *b = r * k);
                }
                if let Some(sub) = sub.get((c % 2) * nfft..(c % 2 + 1) * nfft) {
                    base.iter_mut().zip(sub).for_each(|(b, s)| *b += s);
                }
                let blocks: Vec<f64> = base.chunks(BLOCK).map(energy).collect();
                let from = (EARLY - BLOCK) / BLOCK;
                e.base_near.push(blocks[from..].windows(2).map(|w| w[0] + w[1]).fold(0.0, f64::max).sqrt());
                e.base_blocks.push(blocks);
                let mut head = vec![Complex::default(); EARLY + 1];
                self.fft_cache.rfft_c(&base[..EARLY.min(nfft)], 2 * EARLY, &mut head);
                e.base_heads.push(head);
            }
        }

        crop_index(&e.channel(12, 6, 0, nfft), crop_db)
    }

    /// Largest |sample| below `crop` over `dirs` (elevation, azimuth index
    /// pairs) after the EQ in `chain.eq`, starting from a known `floor`.
    pub fn engine_peak(&mut self, dirs: &[i32], crop: usize, legacy: &[f64], floor: f32) -> f32 {
        let mut e = std::mem::take(&mut self.engine);
        e.filter_cells(elev_mask(dirs));
        let mut eq = self.chain.eq.clone();
        if !legacy.is_empty() {
            eq.resize(eq.len() + 16384, 0.0);
            legacy_eq_inplace(&mut eq, legacy);
        }
        let gain = e.scale.abs();
        let early = EARLY.min(crop);
        let mut taps = [0.0f32; EARLY];
        let head = eq.len().min(EARLY);
        taps[..head].copy_from_slice(&eq[..head]);
        // L2 of the EQ from tap k on, for ascending k.
        let l2: Vec<(usize, f64)> = {
            let mut from = [0, 1, 2, 4, 8, FIRST, 32, BLOCK, EARLY - HRIR + 1].map(|k| (k, 0.0));
            let mut sum = 0.0;
            let mut end = eq.len();
            for (k, l2) in from.iter_mut().rev() {
                if *k < end {
                    sum += eq[*k..end].iter().map(|&v| v as f64 * v as f64).sum::<f64>();
                    end = *k;
                }
                *l2 = sum.sqrt();
            }
            from.to_vec()
        };
        let l2 = |k: usize| l2.iter().find(|v| v.0 == k).map_or(0.0, |v| v.1);
        let (all, far, rest) = (l2(0), l2(EARLY - HRIR + 1), l2(BLOCK));
        let near = l2_norm(&eq[..BLOCK.min(eq.len())]);
        // |x * eq| <= max|x| * |eq[..k]|_1 + |x|_2 * |eq[k..]|_2 for any k.
        let splits = [0usize, 1, 2, 4, 8, FIRST, 32].map(|k| (eq.iter().take(k).map(|v| v.abs() as f64).sum::<f64>(), l2(k)));

        // Base channels: exact early part, and a bound on the rest.
        let span = eq.len().div_ceil(BLOCK) + 1;
        let mut x = [0.0f32; 2 * EARLY]; // zeros, then the input
        let head = ConvPlan::build(&mut self.fft_cache, &taps, 2 * EARLY);
        let base: Vec<Base> = e
            .base_heads
            .iter()
            .zip(&e.base_near)
            .zip(&e.base_blocks)
            .map(|((b, &window), blocks)| {
                let mut full = [0.0f32; 2 * EARLY];
                self.fft_cache.convolve_spectra(b, &head.spec, 2 * EARLY, &mut full);
                let mut out = [0.0f32; EARLY];
                out[..early].copy_from_slice(&full[..early]);
                let mut run = 0.0;
                let long = (0..blocks.len())
                    .map(|i| {
                        run += blocks[i] - if i >= span { blocks[i - span] } else { 0.0 };
                        run
                    })
                    .fold(0.0, f64::max);
                Base {
                    max: max_abs_f32(&out) as f64,
                    after: max_abs_f32(&out[HRIR + FIRST..]) as f64,
                    late: near * window + rest * long.sqrt(),
                    out,
                }
            })
            .collect();
        let quiet = Base { out: [0.0; EARLY], max: 0.0, after: 0.0, late: 0.0 };
        let base_of = |ch: Option<usize>| ch.map_or(&quiet, |c| &base[c]);

        // Upper bound of every ear.
        let mut bounds: Vec<(f64, usize, Option<usize>)> = Vec::with_capacity(dirs.len());
        let mut top = 0;
        for d in dirs.chunks_exact(2) {
            for ear in 0..2 {
                let (elev, az) = (d[0] as usize, d[1] as usize);
                let c = (elev * AZIMS + az) * 2 + ear;
                let ch = e.base_channel(az, ear);
                let b = base_of(ch);
                let [max, l2, tail] = e.stats[c].map(|v| v as f64 * gain);
                let both = (l2 * l2 + tail * tail).sqrt();
                let cell = splits.iter().map(|(a, b)| (max + tail) * a + both * b).fold(f64::INFINITY, f64::min);
                let late = if crop > EARLY { l2 * far + tail * all + b.late } else { 0.0 };
                bounds.push(((cell + b.max).max(late) * 1.002, c, ch));
                if bounds[top].0 < bounds[bounds.len() - 1].0 {
                    top = bounds.len() - 1;
                }
            }
        }

        // The convolution runs in tap segments; an ear is dropped as soon
        // as the part done plus a bound on the remaining taps stays below the
        // running peak.
        const SEGMENTS: [usize; 6] = [0, 16, 48, 128, 256, EARLY];
        let left: Vec<f64> = SEGMENTS.iter().map(|&k| if k < EARLY { l2_norm(&taps[k..]) * 1.002 } else { 0.0 }).collect();
        let mut peak = floor;
        let mut y = vec![0.0f32; early];
        let mut search = |c: usize, ch: Option<usize>, peak: &mut f32| {
            let mut limit = f64::INFINITY;
            x[EARLY..].fill(0.0);
            e.add_cell(c, &mut x[EARLY..]);
            let b = base_of(ch);
            y.copy_from_slice(&b.out[..early]);
            let [_, l2, tail] = e.stats[c].map(|v| v as f64 * gain);
            let norm = l2.hypot(tail);
            for (k, left) in SEGMENTS.windows(2).zip(&left[1..]) {
                fir_add(&x, &taps, k[0], k[1], &mut y);
                let bound = max_abs_f32(&y) as f64 + norm * left;
                if bound < *peak as f64 {
                    return 0.0;
                }
                limit = limit.min(bound);
            }
            let early_peak = max_abs_f32(&y);
            *peak = peak.max(early_peak);
            if crop > EARLY && (l2 * far + tail * all + b.late) * 1.002 >= *peak as f64 {
                // Not provably early: convolve the whole channel.
                let full = e.channel(c / 2 / AZIMS, c / 2 % AZIMS, c % 2, crop);
                let n = next_pow2(crop + eq.len());
                let plan = ConvPlan::build(&mut self.fft_cache, &eq, n);
                let mut out = vec![0.0f32; n];
                self.fft_cache.convolve_real_c(&full, &plan, &mut out);
                *peak = peak.max(max_abs_f32(&out[..crop]));
            }
            limit.min(early_peak as f64)
        };
        // The most promising ear first: few others can still exceed it.
        let mut replay_floor = 0.0;
        if let Some(&(bound, c, ch)) = bounds.get(top).filter(|b| b.0 >= floor as f64) {
            // Any seed passing every first-ear guard and dominated by
            // early_peak reaches the same peak before the late test. The
            // remainder then sees identical state (tests/ash-warm.lean).
            replay_floor = bound.min(search(c, ch, &mut peak));
            bounds.swap_remove(top);
        }
        bounds.retain(|b| b.0 >= peak as f64);
        bounds.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
        let first_left = l2(FIRST);
        let mut xs = [0.0f32; 2 * EARLY];
        for (bound, c, ch) in bounds {
            if bound < peak as f64 {
                break;
            }
            // Cheap test: the cell's first 256 samples through the first
            // taps exactly, everything else as a bound.
            let b = base_of(ch);
            let [_, l2, tail] = e.stats[c].map(|v| v as f64 * gain);
            let mut ys = [0.0f32; HRIR + FIRST];
            ys.copy_from_slice(&b.out[..HRIR + FIRST]);
            e.add_cell(c, &mut xs[EARLY..EARLY + HRIR]);
            fir_add(&xs, &taps, 0, FIRST, &mut ys);
            xs[EARLY..EARLY + HRIR].fill(0.0);
            let early = (max_abs_f32(&ys) as f64).max(b.after) + l2 * first_left + tail * all;
            let late = if crop > EARLY { l2 * far + tail * all + b.late } else { 0.0 };
            if early.max(late) * 1.002 >= peak as f64 {
                search(c, ch, &mut peak);
            }
        }
        e.replay_floor = replay_floor;
        self.engine = e;
        peak
    }

    /// Equalized, cropped channels of `dirs` (elevation, azimuth index pairs;
    /// elevation < 0 = silent) into `to`, else `chain.out`, `[dir][ear][crop]`.
    /// Returns their peak.
    pub fn engine_render(&mut self, dirs: &[i32], crop: usize, legacy: &[f64], to: Option<&mut [f32]>) -> f32 {
        let mut own = std::mem::take(&mut self.chain.out);
        let out = to.unwrap_or_else(|| {
            own.resize(dirs.len() * crop, 0.0);
            &mut own
        });
        out.fill(0.0);
        let blocks = if dirs.len() == 4 {
            self.engine_render_begin(dirs, crop)
        } else {
            // Surround captures are transformed one by one.
            self.engine.filter_cells(elev_mask(dirs));
            let n = conv_len(crop + self.chain.eq.len().saturating_sub(1));
            self.engine.eq_plan = Some(ConvPlan::build(&mut self.fft_cache, &self.chain.eq, n));
            Blocks { n, lead: 0, hop: crop, count: 1 }
        };
        let e = std::mem::take(&mut self.engine);
        let plan = e.eq_plan.as_ref().unwrap();
        let mut full = std::mem::take(&mut self.full_scratch);
        full.resize(blocks.n, 0.0);
        let mut peak = 0.0f32;
        for (i, out) in out.chunks_exact_mut(crop.max(1)).enumerate().filter(|(i, _)| dirs[i & !1] >= 0) {
            if dirs.len() == 4 {
                let bins = &e.stereo.as_ref().unwrap().bins[i * blocks.count * (blocks.n / 2 + 1)..];
                blocks.output(&mut self.fft_cache, bins, plan, &mut full, out);
            } else {
                let x = e.channel(dirs[i & !1] as usize, dirs[i | 1] as usize, i % 2, crop);
                self.fft_cache.convolve_real_c(&x, plan, &mut full);
                out.copy_from_slice(&full[..crop]);
            }
            legacy_eq_inplace(out, legacy);
            peak = peak.max(max_abs_f32(out));
        }
        self.engine = e;
        self.chain.out = own;
        self.full_scratch = full;
        peak
    }

    /// Transform the EQ, and the inputs of two directions unless they are held
    /// from the last call.
    pub fn engine_render_begin(&mut self, dirs: &[i32], crop: usize) -> Blocks {
        let blocks = Blocks::new(crop, self.chain.eq.len());
        let mut e = std::mem::take(&mut self.engine);
        e.eq_plan = Some(ConvPlan::build(&mut self.fft_cache, &self.chain.eq, blocks.n));
        if !e.stereo.as_ref().is_some_and(|s| s.dirs == dirs && s.crop == crop && s.blocks == blocks) {
            e.filter_cells(elev_mask(dirs));
            let len = blocks.count * (blocks.n / 2 + 1);
            let mut bins = vec![Complex::default(); 4 * len];
            for (i, bins) in bins.chunks_exact_mut(len).enumerate().filter(|(i, _)| dirs[i & !1] >= 0) {
                let x = e.channel(dirs[i & !1] as usize, dirs[i | 1] as usize, i % 2, crop);
                blocks.transform(&mut self.fft_cache, &x, bins);
            }
            e.stereo = Some(StereoInputs { dirs: dirs.try_into().unwrap(), crop, blocks, bins });
        }
        self.engine = e;
        blocks
    }

    /// One channel of `engine_render` from its input; returns its peak.
    pub fn render_channel(&mut self, input: &[f32], eq: &[f32], out: &mut [f32]) -> f32 {
        let blocks = Blocks::new(input.len(), eq.len());
        let mut bins = vec![Complex::default(); blocks.count * (blocks.n / 2 + 1)];
        blocks.transform(&mut self.fft_cache, input, &mut bins);
        let plan = ConvPlan::build(&mut self.fft_cache, eq, blocks.n);
        blocks.output(&mut self.fft_cache, &bins, &plan, &mut vec![0.0; blocks.n], out);
        max_abs_f32(out)
    }

    /// dB sum over engine cells times `gain` plus their base channels, for the
    /// WASM calibration in the workers. `bases`: `[channel][65536]`,
    /// `channel[i]` < 0 = none.
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    #[allow(clippy::too_many_arguments)]
    pub fn df_sum(&mut self, cells: &[f32], gain: f32, channel: &[i32], bases: &[f32], hp: &[f64], fb: bool, out: &mut [f32]) {
        use crate::cells::BODY;
        use crate::dfsoa::{DfSoa, Item};
        let filtered = !hp.is_empty();
        let mut st = self.df_soa.take().unwrap_or_default();
        if filtered && st.model.as_ref().is_none_or(|m| m.key != HpModel::key(hp, fb)) {
            let model = HpModel::new(hp, fb);
            st.lf = model.lf_spectra(&mut self.fft_cache).iter().map(|s| DfSoa::lf_basis(s)).collect();
            st.model = Some(model);
        }
        let model = st.model.as_ref().filter(|_| filtered);
        let nb = model.map_or(0, |m| m.nb);
        let len = if filtered { BODY } else { HRIR };
        let mut spec = vec![Complex::new(0.0f32, 0.0); 32769];
        let rooms: Vec<_> = bases
            .chunks_exact(65536)
            .map(|b| {
                self.fft_cache.rfft_c(b, 65536, &mut spec);
                DfSoa::transpose(&spec)
            })
            .collect();
        let cells: Vec<f32> = cells.iter().map(|v| v * gain).collect();
        out.fill(0.0);
        let mut part = vec![0.0f32; out.len()];
        // Batches small enough for their bodies to stay in L2.
        for (cells, channel) in cells.chunks(96 * (HRIR + nb)).zip(channel.chunks(96)) {
            let mut bodies = vec![0.0f32; channel.len() * len];
            for (y, b) in cells.chunks_exact(HRIR + nb).zip(bodies.chunks_exact_mut(len)) {
                match model {
                    Some(m) => m.body(y, b),
                    None => b.copy_from_slice(y),
                }
            }
            let items: Vec<Item> = channel
                .iter()
                .enumerate()
                .map(|(i, &ch)| Item {
                    x: &bodies[i * len..(i + 1) * len],
                    room: (ch >= 0).then(|| &rooms[ch as usize][..]),
                    coef: &cells[i * (HRIR + nb) + HRIR..(i + 1) * (HRIR + nb)],
                })
                .collect();
            st.fft.accumulate(&items, &st.lf, &mut part);
            out.iter_mut().zip(&part).for_each(|(o, p)| *o += p);
        }
        self.df_soa = Some(st);
    }
}

/// A cell's spectrum at `bins` of a length `nfft` transform.
fn cell_band(cell: &[f32], bins: std::ops::Range<usize>, nfft: usize) -> Vec<(f64, f64)> {
    bins.map(|k| {
        let (s, c) = (-2.0 * std::f64::consts::PI * k as f64 / nfft as f64).sin_cos();
        cell.iter().rev().fold((0.0f64, 0.0f64), |(re, im), &x| (re * c - im * s + x as f64, re * s + im * c))
    })
    .collect()
}

/// Mean magnitude of room plus `gain` times cell.
fn band_level(cell: &[(f64, f64)], room: &[Complex<f32>], gain: f64) -> f64 {
    let sum: f64 = cell.iter().zip(room).map(|((re, im), room)| (room.re as f64 + gain * re).hypot(room.im as f64 + gain * im)).sum();
    sum / cell.len().max(1) as f64
}

/// Cells `[n][256]` -> `[n][256 + nb]` and, per cell, max |x|, L2 of samples
/// < 256 and L2 of the rest.
pub fn filter_with_stats(model: Option<&HpModel>, src: &[f32], dst: &mut [f32], stats: &mut [[f32; 3]]) {
    match model {
        Some(m) => m.filter(src, dst),
        None => dst.copy_from_slice(src),
    }
    for (y, st) in dst.chunks_exact(HRIR + model.map_or(0, |m| m.nb)).zip(stats) {
        *st = [max_abs_f32(&y[..HRIR]), energy(&y[..HRIR]).sqrt() as f32, l2_norm(&y[HRIR..]) as f32];
    }
}

/// Elevations of (elevation, azimuth) pairs, one bit each.
fn elev_mask(dirs: &[i32]) -> u32 {
    dirs.chunks_exact(2).filter(|d| d[0] >= 0).fold(0, |m, d| m | 1 << d[0])
}

fn energy(b: &[f32]) -> f64 {
    let mut sum = [0.0f32; 8];
    for b in b.chunks_exact(8) {
        sum.iter_mut().zip(b).for_each(|(s, v)| *s += v * v);
    }
    sum.iter().map(|&v| v as f64).sum()
}

/// `y += x * h[from..to]` with `x` starting at `x[EARLY]`; four taps per pass.
fn fir_add(x: &[f32; 2 * EARLY], h: &[f32; EARLY], from: usize, to: usize, y: &mut [f32]) {
    for k in (from..to).step_by(4) {
        if k >= y.len() {
            return;
        }
        let y = &mut y[k..];
        let n = y.len();
        let (x0, x1, x2, x3) = (&x[EARLY..][..n], &x[EARLY - 1..][..n], &x[EARLY - 2..][..n], &x[EARLY - 3..][..n]);
        for i in 0..n {
            y[i] += h[k] * x0[i] + h[k + 1] * x1[i] + h[k + 2] * x2[i] + h[k + 3] * x3[i];
        }
    }
}

/// js/ash-toolset.js crop search on `|x| / (2 max|x|)`, 8000-sample tail and
/// 100-sample head ignored.
fn crop_index(x: &[f32], threshold_db: f64) -> usize {
    let n = x.len();
    let tail = 8000.min(n >> 1);
    let valid = n - tail;
    if valid <= 100 {
        return 0;
    }
    let peak = max_abs_f32(&x[100..valid]);
    if peak <= 0.0 {
        return 0;
    }
    let thr = peak as f64 * 10f64.powf(threshold_db.max(-140.0) / 20.0);
    match x[..valid].iter().rposition(|v| v.abs() as f64 > thr) {
        None => 0,
        Some(i) if tail > 0 && i == valid - 1 => n - 1,
        Some(i) => i,
    }
}
