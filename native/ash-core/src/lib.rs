//! ASH synthesis WASM core (ABI 2) — see session.rs for the task model.
//!
//! Plain extern "C" surface over linear memory (no wasm-bindgen).
//! All FFI entrypoints borrow linear-memory slices directly without
//! intermediate `.to_vec()` clones to minimize peak WASM heap growth.

mod analyzer;
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod dfsoa;
mod cells;
mod cexp;
mod chain;
mod dsp;

// talc dynamic WASM allocator (replaces dlmalloc in the shipped build;
// host tests keep the system allocator via the cfg).
#[cfg(all(not(target_feature = "atomics"), target_family = "wasm"))]
#[global_allocator]
static TALC: talc::wasm::WasmDynamicTalc = talc::wasm::new_wasm_dynamic_allocator();
mod fft;
mod grid;
mod minphase;
mod parametric;
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod room;
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod rfft64k;
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod engine;
mod session;
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod sos_pair;
mod spectrum;
mod sub;

use dsp::*;
use dsp::resample_poly as dsp_resample_poly;
use dsp::sos_filter_inplace as dsp_sos_filter_inplace;
use dsp::sos_filter_pair_inplace as dsp_sos_filter_pair_inplace;
use dsp::sos_filtfilt_inplace as dsp_sos_filtfilt_inplace;
use fft::*;
use session::*;

static mut SESS: Option<Session> = None;

#[inline]
fn sess() -> &'static mut Session {
    unsafe {
        let ptr = core::ptr::addr_of_mut!(SESS);
        match (*ptr).as_mut() {
            Some(s) => s,
            None => {
                *ptr = Some(Session::new());
                (*ptr).as_mut().unwrap()
            }
        }
    }
}

unsafe fn sl_f32(ptr: usize, len: usize) -> &'static mut [f32] {
    if len == 0 || ptr == 0 {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(ptr as *mut f32, len)
    }
}
unsafe fn sl_f32_c(ptr: usize, len: usize) -> &'static [f32] {
    if len == 0 || ptr == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f32, len)
    }
}
unsafe fn sl_f64(ptr: usize, len: usize) -> &'static mut [f64] {
    if len == 0 || ptr == 0 {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(ptr as *mut f64, len)
    }
}
unsafe fn sl_f64_c(ptr: usize, len: usize) -> &'static [f64] {
    if len == 0 || ptr == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f64, len)
    }
}
unsafe fn sl_i32_c(ptr: usize, len: usize) -> &'static [i32] {
    if len == 0 || ptr == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const i32, len)
    }
}
#[inline]
fn n32(v: i32) -> usize {
    v.max(0) as usize
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    2
}

#[no_mangle]
pub extern "C" fn init() {
    unsafe {
        let ptr = core::ptr::addr_of_mut!(SESS);
        match (*ptr).as_mut() {
            Some(s) => s.reset_data(),
            None => *ptr = Some(Session::new()),
        }
    }
}

/// Zeroed byte allocation (8-byte aligned). Pair with `free_bytes`.
#[no_mangle]
pub extern "C" fn alloc_bytes(n: i32) -> usize {
    let words = (n.max(0) as usize).div_ceil(8);
    let mut v = vec![0u64; words.max(1)];
    let ptr = v.as_mut_ptr() as usize;
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub extern "C" fn free_bytes(ptr: usize, n: i32) {
    if ptr == 0 {
        return;
    }
    let words = (n.max(0) as usize).div_ceil(8).max(1);
    let v: Vec<u64> = unsafe { Vec::from_raw_parts(ptr as *mut u64, words, words) };
    drop(v);
}

// ---------------- session tasks ----------------

// ---------------- main-thread chain (chain.rs) ----------------

unsafe fn eq_params(ptr: usize) -> chain::EqParams {
    let v = sl_f64_c(ptr, 7);
    chain::EqParams {
        low_hz: v[0],
        high_hz: v[1],
        fs: v[2],
        smooth_n: v[3],
        factor: v[4],
        fir_len: v[5] as usize,
        simple: v[6] == 1.0,
    }
}

unsafe fn half_or_empty<'a>(ptr: usize) -> &'a [f64] {
    if ptr == 0 { &[] } else { sl_f64_c(ptr, DF_HALF) }
}

/// EQ FIR from the DF average (dB). `params`: low Hz, high Hz, fs, smoothing
/// N, factor, FIR length, mode (0 enhanced, 1 simple, 2 = only write the
/// inverse magnitude to `inv_ptr` for the parametric fit). Returns the length
/// of the FIR at `eq_ptr()`.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn eq_design(
    avg_ptr: usize,
    params_ptr: usize,
    adj_ptr: usize,
    ctf_ptr: usize,
    fir_ptr: usize,
    fir_len: i32,
    inv_ptr: usize,
) -> i32 {
    unsafe {
        let p = eq_params(params_ptr);
        let s = sess();
        let curve = s.eq_curve(sl_f64_c(avg_ptr, DF_HALF), &p, half_or_empty(adj_ptr), half_or_empty(ctf_ptr));
        if *(params_ptr as *const f64).add(6) == 2.0 {
            for (o, &db) in sl_f64(inv_ptr, DF_HALF).iter_mut().zip(&curve) {
                *o = 10f64.powf(db as f64 / 20.0);
            }
            return 0;
        }
        s.eq_design(&curve, &p, sl_f32_c(fir_ptr, n32(fir_len)));
        s.chain.eq.len() as i32
    }
}

/// Prepare `eq_factor`: same inputs as `eq_design`, whose factor is ignored.
#[no_mangle]
pub extern "C" fn eq_basis(avg_ptr: usize, params_ptr: usize, adj_ptr: usize, ctf_ptr: usize) {
    unsafe {
        let p = eq_params(params_ptr);
        sess().eq_basis(sl_f64_c(avg_ptr, DF_HALF), &p, half_or_empty(adj_ptr), half_or_empty(ctf_ptr));
    }
}

/// A basis designed on the GPU (js/ash-webgpu.js), `[remainder][partial length]`
/// complex, `len` floats.
#[no_mangle]
pub extern "C" fn eq_basis_load(ptr: usize, len: i32, fir_len: i32, simple: i32) {
    let a = unsafe { std::slice::from_raw_parts(ptr as *const Complex<f32>, n32(len) / 2) };
    sess().chain.basis = Some(minphase::FactorBasis::from_split(a, n32(fir_len), simple != 0));
}

/// Calibration FIR for a factor, as part 0 of the EQ.
#[no_mangle]
pub extern "C" fn eq_factor(factor: f64) {
    sess().eq_factor(factor);
}

/// Set one of the FIRs the EQ is the product of (0 = calibration); length 0 = none.
#[no_mangle]
pub extern "C" fn eq_part(part: i32, ptr: usize, len: i32) {
    let fir = if len > 0 { unsafe { sl_f32_c(ptr, n32(len)) } } else { &[] };
    sess().chain.set_part(n32(part), fir.to_vec());
}

/// Convolve the parts into the EQ at `eq_ptr()`; returns its length.
#[no_mangle]
pub extern "C" fn eq_combine() -> i32 {
    let s = sess();
    s.eq_combine();
    s.chain.eq.len() as i32
}

#[no_mangle]
pub extern "C" fn eq_ptr() -> usize {
    sess().chain.eq.as_ptr() as usize
}

/// Length of the FIR at `eq_ptr()`.
#[no_mangle]
pub extern "C" fn eq_len() -> i32 {
    sess().chain.eq.len() as i32
}

// ---------------- HRIR grid (grid.rs) ----------------

/// `[25][72]` nearest measurement indices for positions `[n][3]`.
#[no_mangle]
pub extern "C" fn nearest_grid(pos_ptr: usize, n: i32, fix_kind: i32, fix_az: f32, fix_el: f32, out_ptr: usize) {
    let (pos, out) = unsafe { (sl_f32_c(pos_ptr, n32(n) * 3), std::slice::from_raw_parts_mut(out_ptr as *mut i32, ELEVS * AZIMS)) };
    grid::nearest_grid(pos, fix_kind, fix_az, fix_el, out);
}

/// See `Session::pairs_load`; `up` 0 = no resampling. Returns the resident
/// cells, `[n][ear][256]`.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn pairs_load(
    ir_ptr: usize,
    ir_elems: i32,
    n_recv: i32,
    ir_len: i32,
    keep: i32,
    lp_ptr: usize,
    lp_nsec: i32,
    taps_ptr: usize,
    n_taps: i32,
    up: i32,
    down: i32,
    half: i32,
) -> usize {
    unsafe {
        let rs = (up > 0).then(|| grid::Resampler { taps: sl_f32_c(taps_ptr, n32(n_taps)), up: up as i64, down: down as i64, half: half as i64 });
        sess().pairs_load(sl_f32_c(ir_ptr, n32(ir_elems)), n32(n_recv), n32(ir_len), n32(keep), sl_f64_c(lp_ptr, n32(lp_nsec) * 5), rs);
    }
    sess().pairs.as_ptr() as usize
}

/// Peak-align 44.1 kHz measurements into `out_ptr`, `[n][2][256]`, without
/// touching the resident ones.
#[no_mangle]
pub extern "C" fn align_pairs(ir_ptr: usize, n: i32, n_recv: i32, ir_len: i32, keep: i32, lp_ptr: usize, lp_nsec: i32, out_ptr: usize) {
    let (n, nr, len) = (n32(n), n32(n_recv), n32(ir_len));
    unsafe {
        sess().align_pairs(sl_f32_c(ir_ptr, n * nr * len), nr, len, n32(keep), sl_f64_c(lp_ptr, n32(lp_nsec) * 5), None, sl_f32(out_ptr, n * 2 * HRIR));
    }
}

/// Weighted dB sum over the resident cells, `[32769]`.
#[no_mangle]
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub extern "C" fn pairs_db_sum(weight_ptr: usize, n: i32, out_ptr: usize) {
    unsafe { sess().pairs_db_sum(sl_i32_c(weight_ptr, n32(n)), sl_f32(out_ptr, 32769)) }
}

/// Diffuse-field EQ and LF suppression (`nsec` 0 = none) of the resident
/// cells; returns them.
#[no_mangle]
pub extern "C" fn pairs_finish(fir_ptr: usize, fir_len: i32, sos_ptr: usize, nsec: i32, zero_phase: i32) -> usize {
    unsafe { sess().pairs_finish(sl_f32_c(fir_ptr, n32(fir_len)), sl_f64_c(sos_ptr, n32(nsec) * 5), zero_phase != 0) }
    sess().pairs.as_ptr() as usize
}

/// Mean dB `[32769]` (and correction magnitudes, 0 = none) -> 256-tap EQ and
/// `[2][32769]` dB curves (plain, leveled).
#[no_mangle]
pub extern "C" fn grid_eq(avg_ptr: usize, adj_ptr: usize, fir_ptr: usize, curves_ptr: usize) {
    unsafe {
        let adj = if adj_ptr == 0 { &[] } else { sl_f64_c(adj_ptr, 32769) };
        sess().grid_eq(sl_f64_c(avg_ptr, 32769), adj, sl_f32(fir_ptr, HRIR), sl_f64(curves_ptr, 2 * 32769));
    }
}

#[no_mangle]
pub extern "C" fn min_phase_db(db_ptr: usize, fraction: f64, len: i32, out_ptr: usize) {
    unsafe { sess().min_phase_db(sl_f64_c(db_ptr, 32769), fraction, n32(len), sl_f64(out_ptr, 32769)) }
}

// ---------------- main-thread engine (engine.rs) ----------------

/// Allocate and return the dataset grid `[25][72][2][256]`.
#[no_mangle]
pub extern "C" fn engine_grid_ptr() -> usize {
    let e = &mut sess().engine;
    e.ready = 0;
    e.grid.resize(ELEVS * AZIMS * 2 * HRIR, 0.0);
    e.grid.as_mut_ptr() as usize
}

/// Buffer `[25][72][2][256 + modes]` for grid cells high-passed by
/// `filter_pairs`; call `engine_cells_ready` once it and `engine_stats_ptr()`
/// are filled. After `engine_grid_ptr`.
#[no_mangle]
pub extern "C" fn engine_cells_alloc(sos_ptr: usize, nsec: i32, fb: i32) -> usize {
    let e = &mut sess().engine;
    e.set_model(unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) }, fb != 0);
    e.alloc_cells();
    e.cells.as_ptr() as usize
}

/// `[25][72][2][3]`: see `engine::filter_with_stats`.
#[no_mangle]
pub extern "C" fn engine_stats_ptr() -> usize {
    sess().engine.stats_ptr()
}

#[no_mangle]
pub extern "C" fn engine_cells_ready() {
    sess().engine.ready = (1 << ELEVS) - 1;
}

/// High-pass `n` cells of 256 samples into `out_ptr`, `[n][256 + modes]`, and
/// their stats into `stats_ptr`, `[n][3]`.
#[no_mangle]
pub extern "C" fn filter_pairs(src_ptr: usize, n: i32, sos_ptr: usize, nsec: i32, fb: i32, out_ptr: usize, stats_ptr: usize) {
    let (s, n) = (sess(), n32(n));
    unsafe {
        let sos = sl_f64_c(sos_ptr, n32(nsec) * 5);
        if sos.is_empty() {
            s.cell_model = None;
        } else if s.cell_model.as_ref().is_none_or(|m| m.key != cells::HpModel::key(sos, fb != 0)) {
            s.cell_model = Some(cells::HpModel::new(sos, fb != 0));
        }
        let stride = HRIR + s.cell_model.as_ref().map_or(0, |m| m.nb);
        let stats = std::slice::from_raw_parts_mut(stats_ptr as *mut [f32; 3], n);
        engine::filter_with_stats(s.cell_model.as_ref(), sl_f32_c(src_ptr, n * HRIR), sl_f32(out_ptr, n * stride), stats);
    }
}

/// Set the FFT length, azimuth groups (72 bytes) and room normalization; returns the filtered
/// room buffer `[groups][2][nfft]` to fill.
#[no_mangle]
pub extern "C" fn engine_room_ptr(groups: i32, nfft: i32, group_ptr: usize, gain: f64) -> usize {
    let e = &mut sess().engine;
    e.room_gain = gain;
    e.nfft = n32(nfft);
    e.group = unsafe { std::slice::from_raw_parts(group_ptr as *const u8, AZIMS) }.to_vec();
    e.room.clear();
    e.room.resize(n32(groups) * 2 * e.nfft, 0.0);
    e.sample_band.clear();
    e.sample.clear();
    e.sample.resize(e.nfft, 0.0);
    e.room.as_mut_ptr() as usize
}

/// Like `engine_room_ptr`, but the room and `engine_sample_ptr()` keep old
/// contents: the caller writes every sample, then calls `engine_room_gain`.
#[no_mangle]
pub extern "C" fn engine_room_alloc(groups: i32, nfft: i32, group_ptr: usize) -> usize {
    let e = &mut sess().engine;
    e.nfft = n32(nfft);
    e.group = unsafe { std::slice::from_raw_parts(group_ptr as *const u8, AZIMS) }.to_vec();
    e.room.resize(n32(groups) * 2 * e.nfft, 0.0);
    e.sample_band.clear();
    e.sample.resize(e.nfft, 0.0);
    e.room.as_mut_ptr() as usize
}

/// Set the room normalization and apply it to the sample.
#[no_mangle]
pub extern "C" fn engine_room_gain(gain: f64) {
    let e = &mut sess().engine;
    e.room_gain = gain;
    e.sample.iter_mut().for_each(|v| *v = (*v as f64 * gain) as f32);
}

/// `[nfft]`: normalized left-ear room at azimuth 30 before the high-pass; fill it after
/// `engine_room_ptr` (zero without a room).
#[no_mangle]
pub extern "C" fn engine_sample_ptr() -> usize {
    sess().engine.sample.as_mut_ptr() as usize
}

/// `sos`: align-LP, sub-LP, HP sections back to back (`sub_ptr` 0 = no sub).
/// `elevs`: bit per elevation index to filter now. Writes `[band level, crop
/// index]`. With `defer_base`, call `engine_finish_base` for the crop index.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_prepare(
    gain: f64,
    mirror: i32,
    sub_ptr: usize,
    fade_ptr: usize,
    sos_ptr: usize,
    n_align: i32,
    n_lp: i32,
    n_hp: i32,
    fb: i32,
    fc: f64,
    crop_db: f64,
    elevs: i32,
    out_ptr: usize,
    defer_base: i32,
) {
    let n = sess().engine.nfft;
    let (a, l, h) = (n32(n_align) * 5, n32(n_lp) * 5, n32(n_hp) * 5);
    unsafe {
        let sos = sl_f64_c(sos_ptr, a + l + h);
        let lf = (sub_ptr != 0).then(|| engine::LfParams {
            sub: sl_f32_c(sub_ptr, 2 * n),
            align_lp: &sos[..a],
            lp: &sos[a..a + l],
            hp: &sos[a + l..],
            fb: fb != 0,
            fc,
        });
        let (level, crop) = sess().engine_prepare(gain, mirror as u32, lf, sl_f64_c(fade_ptr, n), crop_db, elevs as u32, defer_base != 0);
        sl_f64(out_ptr, 2).copy_from_slice(&[level, crop as f64]);
    }
}

#[no_mangle]
pub extern "C" fn engine_finish_base(level: f64, crop_db: f64) -> usize {
    sess().finish_base(level, crop_db)
}

/// Buffers for the calibration: 0 = cells, 1 = bases, 2 = sub.
#[no_mangle]
pub extern "C" fn engine_ptr(what: i32) -> usize {
    let e = &sess().engine;
    match what {
        0 => e.cells.as_ptr() as usize,
        1 => e.base.as_ptr() as usize,
        _ => e.sub().as_ptr() as usize,
    }
}

/// Bytes at `engine_ptr(what)`.
#[no_mangle]
pub extern "C" fn engine_len(what: i32) -> i32 {
    let e = &sess().engine;
    (4 * match what {
        0 => e.cells.len(),
        1 => e.base.len(),
        _ => e.sub().len(),
    }) as i32
}

/// Factor still to be applied to the cells.
#[no_mangle]
pub extern "C" fn engine_scale() -> f64 {
    sess().engine.scale
}

/// Number that changes whenever the sub does.
#[no_mangle]
pub extern "C" fn engine_sub_revision() -> u32 {
    sess().engine.sub_revision()
}

/// Complete the CPU cells for peak search, render and WASM calibration.
#[no_mangle]
pub extern "C" fn engine_filter_cells(elevs: i32) {
    sess().engine.filter_cells(elevs as u32);
}

/// Linear map from raw HRIR to filtered samples and tail coefficients.
/// Each input impulse gives one contiguous row for the GPU matrix product.
#[no_mangle]
pub extern "C" fn engine_cell_matrix(out_ptr: usize) {
    let Some(m) = &sess().engine.model else { return };
    let mut impulses = vec![0.0f32; HRIR * HRIR];
    for i in 0..HRIR {
        impulses[i * (HRIR + 1)] = 1.0;
    }
    let out = unsafe { sl_f32(out_ptr, HRIR * (HRIR + m.nb)) };
    m.filter(&impulses, out);
}

/// Mode table for js/ash-webgpu.js: number of modes, then spectra
/// `[nb][32769]` (complex) of each mode from sample 256 on, if `out_ptr`.
#[no_mangle]
pub extern "C" fn engine_modes(out_ptr: usize) -> i32 {
    let s = sess();
    let Some(m) = &s.engine.model else { return 0 };
    if out_ptr != 0 {
        let out = unsafe { std::slice::from_raw_parts_mut(out_ptr as *mut Complex<f32>, m.nb * 32769) };
        for (t, out) in m.tail.iter().zip(out.chunks_exact_mut(32769)) {
            let mut x = vec![0.0f32; HRIR + t.len()];
            x[HRIR..].copy_from_slice(t);
            s.fft_cache.rfft_c(&x, 65536, out);
        }
    }
    m.nb as i32
}

#[no_mangle]
pub extern "C" fn engine_peak(dirs_ptr: usize, n_dirs: i32, crop: i32, legacy_ptr: usize, legacy_elems: i32, floor: f32) -> f32 {
    let dirs = unsafe { sl_i32_c(dirs_ptr, n32(n_dirs) * 2) };
    let legacy = unsafe { sl_f64_c(legacy_ptr, n32(legacy_elems)) };
    sess().engine_peak(dirs, n32(crop), legacy, floor)
}

/// One non-silent input for worker convolution at engine_out_ptr().
/// Returns the length of the common FIR at eq_ptr().
#[no_mangle]
pub extern "C" fn engine_render_input(elev: i32, az: i32, ear: i32, crop: i32) -> i32 {
    let s = sess();
    let (ei, ai, ch) = (n32(elev), n32(az), n32(ear));
    s.engine.filter_cells(1 << ei);
    s.chain.out = s.engine.channel(ei, ai, ch, n32(crop));
    s.chain.eq.len() as i32
}

/// Render directions to `out_ptr` (0 = `engine_out_ptr()`), `[dir][ear][crop]`; returns the peak.
#[no_mangle]
pub extern "C" fn engine_render(dirs_ptr: usize, n_dirs: i32, crop: i32, legacy_ptr: usize, legacy_elems: i32, out_ptr: usize) -> f32 {
    let dirs = unsafe { sl_i32_c(dirs_ptr, n32(n_dirs) * 2) };
    let legacy = unsafe { sl_f64_c(legacy_ptr, n32(legacy_elems)) };
    let out = (out_ptr != 0).then(|| unsafe { sl_f32(out_ptr, dirs.len() * n32(crop)) });
    sess().engine_render(dirs, n32(crop), legacy, out)
}

/// One output channel of `engine_render` from an `engine_render_input`;
/// returns its peak.
#[no_mangle]
pub extern "C" fn render_channel(input_ptr: usize, len: i32, eq_ptr: usize, eq_len: i32, out_ptr: usize) -> f32 {
    let n = n32(len);
    unsafe { sess().render_channel(sl_f32_c(input_ptr, n), sl_f32_c(eq_ptr, n32(eq_len)), sl_f32(out_ptr, n)) }
}

/// See `Engine::parts` for two directions: `[cell, room, sub at each of `places`][dir][ear][crop]`.
#[no_mangle]
pub extern "C" fn engine_parts(dirs_ptr: usize, crop: i32, places: i32, out_ptr: usize) {
    let crop = n32(crop);
    unsafe { sess().engine.parts(sl_i32_c(dirs_ptr, 4), crop, sl_f32(out_ptr, 4 * (2 + n32(places)) * crop)) }
}

/// See `Engine::early_parts`: `[n + 72 + places][2][512]` samples and
/// `[..][2][4]` bounds.
#[no_mangle]
pub extern "C" fn engine_early_parts(dirs_ptr: usize, n: i32, crop: i32, taps: i32, places: i32, out_ptr: usize, bounds_ptr: usize) {
    let (n, all) = (n32(n), n32(n) + AZIMS + n32(places));
    unsafe { sess().engine.early_parts(sl_i32_c(dirs_ptr, 2 * n), n32(crop), n32(taps), sl_f32(out_ptr, all * 1024), sl_f32(bounds_ptr, all * 8)) }
}

/// See `Session::engine_gains`, `[n][4]`.
#[no_mangle]
pub extern "C" fn engine_gains(gains_ptr: usize, n: i32, crop_db: f64, out_ptr: usize) {
    unsafe { sess().engine_gains(sl_f64_c(gains_ptr, n32(n)), crop_db, sl_f64(out_ptr, 4 * n32(n))) }
}

/// See `Session::sub_places`.
#[no_mangle]
pub extern "C" fn engine_sub_places(ptr: usize, n: i32) {
    sess().sub_places(unsafe { sl_f64_c(ptr, 2 * n32(n)) });
}

#[no_mangle]
pub extern "C" fn engine_place_ptr(p: i32) -> usize {
    sess().engine.place_ptr(n32(p))
}

/// Stage the inputs of two directions for an EQ of `taps`, to be transformed by
/// `transform_block`. Writes `[transform length, samples per block, blocks per
/// channel, samples per channel, input address, spectrum address]`.
#[no_mangle]
pub extern "C" fn engine_inputs_begin(dirs_ptr: usize, crop: i32, taps: i32, out_ptr: usize) {
    let v = sess().engine.inputs_begin(unsafe { sl_i32_c(dirs_ptr, 4) }, n32(crop), n32(taps));
    unsafe { std::slice::from_raw_parts_mut(out_ptr as *mut i32, 6) }.copy_from_slice(&v.map(|v| v as i32));
}

/// Every staged block has been transformed (`ok` 0: drop them).
#[no_mangle]
pub extern "C" fn engine_inputs_end(ok: i32) {
    sess().engine.inputs_end(ok != 0);
}

/// Half spectrum of `len` samples, zero-padded to `n`.
#[no_mangle]
pub extern "C" fn transform_block(ptr: usize, len: i32, n: i32, out_ptr: usize) {
    let n = n32(n);
    let out = unsafe { std::slice::from_raw_parts_mut(out_ptr as *mut Complex<f32>, n / 2 + 1) };
    sess().fft_cache.rfft_c(unsafe { sl_f32_c(ptr, n32(len)) }, n, out);
}

/// Prepare rendering two directions with the current EQ through
/// `convolve_spectra`. Writes `[transform length, first output sample, samples
/// per block, blocks per channel]`.
#[no_mangle]
pub extern "C" fn engine_render_begin(dirs_ptr: usize, crop: i32, out_ptr: usize) {
    let b = sess().engine_render_begin(unsafe { sl_i32_c(dirs_ptr, 4) }, n32(crop));
    let out = unsafe { std::slice::from_raw_parts_mut(out_ptr as *mut i32, 4) };
    out.copy_from_slice(&[b.n, b.lead, b.hop, b.count].map(|v| v as i32));
}

/// Spectra of the inputs, `[channel][block]`.
#[no_mangle]
pub extern "C" fn engine_inputs_ptr() -> usize {
    sess().engine.spectra().0
}

#[no_mangle]
pub extern "C" fn engine_eq_spectrum_ptr() -> usize {
    sess().engine.spectra().1
}

/// Samples `from..from + len` of the inverse of two half spectra; returns their peak.
#[no_mangle]
pub extern "C" fn convolve_spectra(input_ptr: usize, eq_ptr: usize, n: i32, from: i32, out_ptr: usize, len: i32) -> f32 {
    let (s, n) = (sess(), n32(n));
    let half = |ptr: usize| unsafe { std::slice::from_raw_parts(ptr as *const Complex<f32>, n / 2 + 1) };
    let mut full = std::mem::take(&mut s.full_scratch);
    full.resize(n, 0.0);
    s.fft_cache.convolve_spectra(half(input_ptr), half(eq_ptr), n, &mut full);
    let out = unsafe { sl_f32(out_ptr, n32(len)) };
    out.copy_from_slice(&full[n32(from)..][..out.len()]);
    s.full_scratch = full;
    max_abs_f32(out)
}

#[no_mangle]
pub extern "C" fn engine_out_ptr() -> usize {
    sess().chain.out.as_ptr() as usize
}

#[no_mangle]
pub extern "C" fn engine_release_inputs() {
    let s = sess();
    s.engine.release_inputs();
    s.chain.release_curve();
}

#[no_mangle]
pub extern "C" fn engine_replay_floor() -> f64 {
    sess().engine.replay_floor
}

/// One room pair `[2][nfft]`, zero from `len` on, in place (see room.rs).
/// `spec_ptr` `[2][32769]` complex and `sample_ptr` `[nfft]` may be 0. Writes
/// `[dB sum, bin count, length of the result]`.
#[no_mangle]
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn room_pair(
    pair_ptr: usize,
    nfft: i32,
    len: i32,
    fade_ptr: usize,
    fade_len: i32,
    fade_start: i32,
    delay: i32,
    sos_ptr: usize,
    nsec: i32,
    fb: i32,
    spec_ptr: usize,
    sample_ptr: usize,
    out_ptr: usize,
) {
    let n = n32(nfft);
    unsafe {
        let p = room::RoomParams {
            fade: sl_f64_c(fade_ptr, n32(fade_len)),
            fade_start: n32(fade_start),
            delay: n32(delay),
            sos: sl_f64_c(sos_ptr, n32(nsec) * 5),
            fb: fb != 0,
        };
        let spec = if spec_ptr == 0 { &mut [][..] } else { std::slice::from_raw_parts_mut(spec_ptr as *mut Complex<f32>, 2 * DF_HALF) };
        let (sum, count, end) = sess().room_pair(sl_f32(pair_ptr, 2 * n), n32(len).min(n), &p, spec, sl_f32(sample_ptr, n));
        sl_f64(out_ptr, 3).copy_from_slice(&[sum, count as f64, end as f64]);
    }
}

/// Worker: high-pass one room pair in place (`nsec` 0 = none) and write both
/// ears' interleaved 65536-point half spectra to `spec_ptr` (0 = skip).
#[no_mangle]
pub extern "C" fn room_filter(pair_ptr: usize, nfft: i32, sos_ptr: usize, nsec: i32, fb: i32, spec_ptr: usize) {
    let n = n32(nfft);
    let pair = unsafe { sl_f32(pair_ptr, 2 * n) };
    if nsec > 0 {
        let sos = unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) };
        let (l, r) = pair.split_at_mut(n);
        dsp_sos_filter_pair_inplace(l, r, sos, fb != 0, &mut Vec::new());
    }
    if spec_ptr != 0 {
        let spec = unsafe { std::slice::from_raw_parts_mut(spec_ptr as *mut Complex<f32>, 2 * 32769) };
        for (x, s) in pair.chunks_exact(n).zip(spec.chunks_exact_mut(32769)) {
            sess().fft_cache.rfft_c(&x[..n.min(65536)], 65536, s);
        }
    }
}

/// Worker: calibration dB sum over cells (see `Session::df_sum`).
#[no_mangle]
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn df_sum(
    cells_ptr: usize,
    cells_len: i32,
    gain: f32,
    channel_ptr: usize,
    n_cells: i32,
    bases_ptr: usize,
    n_bases: i32,
    sos_ptr: usize,
    nsec: i32,
    fb: i32,
    out_ptr: usize,
) {
    unsafe {
        sess().df_sum(
            sl_f32_c(cells_ptr, n32(cells_len)),
            gain,
            sl_i32_c(channel_ptr, n32(n_cells)),
            sl_f32_c(bases_ptr, n32(n_bases) * 65536),
            sl_f64_c(sos_ptr, n32(nsec) * 5),
            fb != 0,
            sl_f32(out_ptr, 32769),
        )
    }
}

#[no_mangle]
pub extern "C" fn set_smooth(ptr: usize, n: i32) {
    let data = unsafe { sl_f32_c(ptr, n32(n)) };
    sess().set_smooth(data);
}

#[no_mangle]
pub extern "C" fn gaussian_chunk(kernel_ptr: usize, kernel_len: i32, start: i32, end: i32, out_ptr: usize) {
    let kernel = unsafe { sl_f32_c(kernel_ptr, n32(kernel_len)) };
    let out = unsafe { sl_f32(out_ptr, (n32(end)).saturating_sub(n32(start))) };
    sess().gaussian_chunk(kernel, n32(start), n32(end), out);
}

#[no_mangle]
pub extern "C" fn set_ctf_ref(ptr: usize, len: i32, nch: i32, nsamp: i32) {
    let data = unsafe { sl_f32_c(ptr, n32(len)) };
    sess().set_ctf_ref(data, n32(nch), n32(nsamp));
}

#[no_mangle]
pub extern "C" fn ctf_db_sum_dirs(dir_ptr: usize, n: i32, out_ptr: usize) {
    let dirs = unsafe { sl_i32_c(dir_ptr, n32(n)) };
    let out = unsafe { sl_f32(out_ptr, DF_HALF) };
    sess().ctf_db_sum_dirs(dirs, out);
}

// ---------------- stateless kernels ----------------

#[no_mangle]
pub extern "C" fn fft_forward(re_ptr: usize, im_ptr: usize, n: i32, inverse: i32) {
    let nn = n32(n);
    let re = unsafe { sl_f32(re_ptr, nn) };
    let im = unsafe { sl_f32(im_ptr, nn) };
    sess().fft_cache.fft(re, im, inverse != 0);
}

/// Packed real FFT (test/glue convenience): real x (len <= n) -> half
/// spectrum (len n/2+1).
#[no_mangle]
pub extern "C" fn rfft_forward(x_ptr: usize, n: i32, out_re_ptr: usize, out_im_ptr: usize) {
    let nn = n32(n);
    let x = unsafe { sl_f32_c(x_ptr, nn) };
    let m = (nn / 2).max(1);
    let ore = unsafe { sl_f32(out_re_ptr, m + 1) };
    let oim = unsafe { sl_f32(out_im_ptr, m + 1) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    rfft_forward_split(&mut cache, x, nn, ore, oim);
    sess().fft_cache = cache;
}

#[no_mangle]
pub extern "C" fn irfft_half(half_re_ptr: usize, half_im_ptr: usize, n: i32, out_ptr: usize) {
    let nn = n32(n);
    let m = (nn / 2).max(1);
    let hre = unsafe { sl_f32_c(half_re_ptr, m + 1) };
    let him = unsafe { sl_f32_c(half_im_ptr, m + 1) };
    let out = unsafe { sl_f32(out_ptr, nn) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    irfft_half_split(&mut cache, hre, him, nn, out);
    sess().fft_cache = cache;
}

/// Fast one-shot linear real convolution `a * b` -> `out[0..out_len]`.
#[no_mangle]
pub extern "C" fn convolve_f32(
    a_ptr: usize,
    a_len: i32,
    b_ptr: usize,
    b_len: i32,
    out_ptr: usize,
    out_len: i32,
) {
    let al = n32(a_len);
    let bl = n32(b_len);
    let ol = n32(out_len);
    if al == 0 || bl == 0 || ol == 0 {
        return;
    }
    let a = unsafe { sl_f32_c(a_ptr, al) };
    let b = unsafe { sl_f32_c(b_ptr, bl) };
    let out = unsafe { sl_f32(out_ptr, ol) };
    let full_len = al + bl - 1;
    let n = conv_len(full_len);
    let mut cache = std::mem::take(&mut sess().fft_cache);
    let plan = ConvPlan::build(&mut cache, b, n);
    let mut full = vec![0f32; n];
    cache.convolve_real_c(a, &plan, &mut full);
    sess().fft_cache = cache;
    let take = ol.min(full_len);
    out[..take].copy_from_slice(&full[..take]);
    if take < ol {
        out[take..ol].fill(0.0);
    }
}

#[no_mangle]
pub extern "C" fn sos_filter_inplace(ptr: usize, n: i32, sos_ptr: usize, nsec: i32) {
    let buf = unsafe { sl_f32(ptr, n32(n)) };
    let sos = unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) };
    dsp_sos_filter_inplace(buf, sos, None);
}

#[no_mangle]
pub extern "C" fn sos_filtfilt_inplace(ptr: usize, n: i32, sos_ptr: usize, nsec: i32) {
    let buf = unsafe { sl_f32(ptr, n32(n)) };
    let sos = unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) };
    let mut scratch: Vec<f32> = Vec::new();
    dsp_sos_filtfilt_inplace(buf, sos, &mut scratch);
}

/// Filter two equal-length channels with the same cascade (`fb` = zero-phase).
#[no_mangle]
pub extern "C" fn sos_filter_pair_inplace(l_ptr: usize, r_ptr: usize, n: i32, sos_ptr: usize, nsec: i32, fb: i32) {
    let l = unsafe { sl_f32(l_ptr, n32(n)) };
    let r = unsafe { sl_f32(r_ptr, n32(n)) };
    let sos = unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) };
    let mut scratch: Vec<f32> = Vec::new();
    dsp_sos_filter_pair_inplace(l, r, sos, fb != 0, &mut scratch);
}

#[no_mangle]
pub extern "C" fn gaussian_smooth_full(data_ptr: usize, n: i32, kernel_ptr: usize, kernel_len: i32, out_ptr: usize) {
    let nn = n32(n);
    let data = unsafe { sl_f32_c(data_ptr, nn) };
    let kernel = unsafe { sl_f32_c(kernel_ptr, n32(kernel_len)) };
    let out = unsafe { sl_f32(out_ptr, nn) };
    if nn <= 1 {
        out.copy_from_slice(data);
        return;
    }
    let radius = (kernel.len() - 1) / 2;
    if nn >= 4096 && kernel.len() > 63 {
        let mut cache = std::mem::take(&mut sess().fft_cache);
        gaussian_fft(&mut cache, data, kernel, radius, out);
        sess().fft_cache = cache;
    } else {
        let mut ext: Vec<f32> = Vec::new();
        gaussian_range(data, kernel, radius, 0, nn, out, &mut ext);
    }
}

#[no_mangle]
pub extern "C" fn resample_poly(
    in_ptr: usize,
    n_in: i32,
    taps_ptr: usize,
    taps_len: i32,
    up: i32,
    down: i32,
    half_len: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    let x = unsafe { sl_f32_c(in_ptr, n32(n_in)) };
    let taps = unsafe { sl_f32_c(taps_ptr, n32(taps_len)) };
    let out = unsafe { sl_f32(out_ptr, n32(out_cap)) };
    dsp_resample_poly(x, taps, up as i64, down as i64, half_len as i64, out) as i32
}

/// Scale and optionally resample both ears, with planar output.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[no_mangle]
pub extern "C" fn engine_export_pair(
    l: usize, r: usize, len: i32, gain: f64, taps: usize, up: i32, down: i32, out: usize, frames: i32,
) {
    let (up, down) = (n32(up), n32(down));
    unsafe {
        let coeff = if up == down { &[][..] } else { sl_f32_c(taps, 20 * up + 1) };
        export_pair(sl_f32_c(l, n32(len)), sl_f32_c(r, n32(len)), gain,
            coeff, up, down, sl_f32(out, 2 * n32(frames)), &mut sess().phases);
    }
}

/// 4-channel windowed spectra mapped to the log frequency grid (reuses session FFT cache).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn analyze_spectra(
    c0: usize,
    c1: usize,
    c2: usize,
    c3: usize,
    ch_len: i32,
    nfft: i32,
    fs: f64,
    grid_ptr: usize,
    grid_n: i32,
    out_ptr: usize,
) {
    let nn = n32(nfft);
    let cl = n32(ch_len);
    let gn = n32(grid_n);
    let grid = unsafe { sl_f64_c(grid_ptr, gn) };
    let out = unsafe { sl_f32(out_ptr, 4 * 3 * gn) };
    let chs = [c0, c1, c2, c3];
    let mut cache = std::mem::take(&mut sess().fft_cache);
    let slices: Vec<&[f32]> = chs.iter().map(|&p| unsafe { sl_f32_c(p, cl) }).collect();
    analyze_spectra_impl(&mut cache, &slices, nn, fs, grid, out);
    sess().fft_cache = cache;
}

fn analyze_spectra_impl(
    cache: &mut FftCache,
    chans: &[&[f32]],
    nn: usize,
    fs: f64,
    grid: &[f64],
    out: &mut [f32],
) {
    let gn = grid.len();
    let cl = chans.first().map_or(0, |c| c.len());
    let half_bins = (nn >> 1) as i64;
    let half1 = (nn >> 1) + 1;
    let mut spec = vec![Complex::new(0.0f32, 0.0f32); half1];
    let bin_hz = fs / nn as f64;
    let inv_bin_hz = 1.0 / bin_hz;
    let mut pref = vec![0.0f64; half1];
    for (ci, &ch) in chans.iter().enumerate() {
        let m = cl.min(nn).min(ch.len());
        cache.rfft_c(&ch[..m], nn, &mut spec);
        pref[0] = 0.0;
        for b in 1..=(half_bins as usize) {
            let s = spec[b];
            pref[b] = pref[b - 1] + (s.re as f64) * (s.re as f64) + (s.im as f64) * (s.im as f64);
        }
        let obase = ci * 3 * gn;
        for i in 0..gn {
            let fc = grid[i];
            let f_lo = if i == 0 { fc * 0.98 } else { (grid[i - 1] * fc).sqrt() };
            let f_hi = if i + 1 == gn { fc * 1.02 } else { (fc * grid[i + 1]).sqrt() };
            let exact_bin = fc * inv_bin_hz;
            let b0 = exact_bin.floor().clamp(0.0, half_bins as f64) as usize;
            let b1 = ((exact_bin.floor() as i64 + 1).min(half_bins)).max(0) as usize;
            let frac = exact_bin - exact_bin.floor();
            let c_re = spec[b0].re as f64 * (1.0 - frac) + spec[b1].re as f64 * frac;
            let c_im = spec[b0].im as f64 * (1.0 - frac) + spec[b1].im as f64 * frac;
            out[obase + i] = c_re as f32;
            out[obase + gn + i] = c_im as f32;
            let lo_bin = ((f_lo * inv_bin_hz).floor() as i64).max(1);
            let hi_bin = ((f_hi * inv_bin_hz).ceil() as i64).min(half_bins);
            let mag_sq = if hi_bin <= lo_bin {
                c_re * c_re + c_im * c_im
            } else {
                let lo = lo_bin as usize;
                let hi = hi_bin as usize;
                let sum = pref[hi] - pref[lo - 1];
                let count = (hi - lo + 1) as f64;
                if count > 0.0 { sum / count } else { c_re * c_re + c_im * c_im }
            };
            out[obase + 2 * gn + i] = mag_sq as f32;
        }
    }
}

/// Like `analyze_spectra`, but applies the js/brir-fft-and-parsers.js auditory window internally
/// (mode 0=full, 1=20 ms, 2=50 ms) instead of requiring pre-windowed input.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn analyze_spectra_windowed(
    c0: usize,
    c1: usize,
    c2: usize,
    c3: usize,
    ch_len: i32,
    nfft: i32,
    fs: f64,
    grid_ptr: usize,
    grid_n: i32,
    window_mode: i32,
    out_ptr: usize,
) {
    let nn = n32(nfft);
    let cl = n32(ch_len);
    let gn = n32(grid_n);
    let grid = unsafe { sl_f64_c(grid_ptr, gn) };
    let out = unsafe { sl_f32(out_ptr, 4 * 3 * gn) };
    let chs = [c0, c1, c2, c3];
    let mut windowed: Vec<Vec<f32>> = Vec::with_capacity(4);
    for &p in chs.iter() {
        let ch = unsafe { sl_f32_c(p, cl) };
        let mut w = vec![0.0f32; cl];
        analyzer::apply_auditory_window(ch, fs, window_mode, &mut w);
        windowed.push(w);
    }
    let slices: Vec<&[f32]> = windowed.iter().map(|v| v.as_slice()).collect();
    let mut cache = std::mem::take(&mut sess().fft_cache);
    analyze_spectra_impl(&mut cache, &slices, nn, fs, grid, out);
    sess().fft_cache = cache;
}

#[no_mangle]
pub extern "C" fn smooth_gaussian_octave(data_ptr: usize, n: i32, fraction: f64, out_ptr: usize) {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) };
    let out = unsafe { sl_f32(out_ptr, nn) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    spectrum::smooth_gaussian_octave(&mut cache, data, fraction, out);
    sess().fft_cache = cache;
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn level_spectrum_ends(
    data_ptr: usize,
    n: i32,
    low_hz: f64,
    high_hz: f64,
    nfft: f64,
    fs: f64,
    smooth_win: f64,
    out_ptr: usize,
) {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) };
    let out = unsafe { sl_f32(out_ptr, nn) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    spectrum::level_spectrum_ends(&mut cache, data, low_hz, high_hz, nfft, fs, smooth_win, out);
    sess().fft_cache = cache;
}

#[no_mangle]
pub extern "C" fn build_min_phase_filter(
    data_ptr: usize,
    n: i32,
    nfft: i32,
    truncate_len: i32,
    simple: i32,
    out_ptr: usize,
    out_len: i32,
) {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) };
    let out = unsafe { sl_f32(out_ptr, n32(out_len)) };
    let mut cache = std::mem::take(&mut sess().fft64_cache);
    spectrum::build_min_phase_filter(&mut cache, data, n32(nfft), n32(truncate_len), simple != 0, out);
    sess().fft64_cache = cache;
}

#[no_mangle]
pub extern "C" fn rfft_magnitude(x_ptr: usize, len: i32, nfft: i32, out_ptr: usize) {
    let nn = n32(nfft);
    let x = unsafe { sl_f32_c(x_ptr, n32(len)) };
    let half1 = nn / 2 + 1;
    let out = unsafe { sl_f32(out_ptr, half1) };
    let mut spec = vec![Complex::new(0.0f32, 0.0f32); half1];
    let mut cache = std::mem::take(&mut sess().fft_cache);
    cache.rfft_c(x, nn, &mut spec);
    sess().fft_cache = cache;
    let lim = half1.min(out.len());
    for b in 0..lim {
        let s = spec[b];
        out[b] = (s.re * s.re + s.im * s.im).sqrt();
    }
}

#[no_mangle]
pub extern "C" fn build_parametric_eq(
    data_ptr: usize,
    n: i32,
    low_hz: f64,
    high_hz: f64,
    out_ptr: usize,
    out_len: i32,
) -> f64 {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) };
    let out = unsafe { sl_f32(out_ptr, n32(out_len)) };
    parametric::build_parametric_eq(data, low_hz, high_hz, out)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn normalize_band_db_sum(
    packed_ptr: usize,
    n_channels: i32,
    channel_len: i32,
    segment_len: i32,
    nfft: i32,
    fs: f64,
    f0: f64,
    f1: f64,
    out_ptr: usize,
) {
    let nc = n32(n_channels);
    let cl = n32(channel_len);
    let packed = unsafe { sl_f32_c(packed_ptr, nc * cl) };
    let out = unsafe { sl_f64(out_ptr, 2) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    let (sum_db, count) = spectrum::normalize_band_db_sum(
        &mut cache,
        packed,
        nc,
        cl,
        n32(segment_len),
        n32(nfft),
        fs,
        f0,
        f1,
    );
    sess().fft_cache = cache;
    if out.len() >= 2 {
        out[0] = sum_db;
        out[1] = count as f64;
    }
}

#[no_mangle]
pub extern "C" fn align_sub_brir(
    sub_ptr: usize,
    brir_ptr: usize,
    lp_ptr: usize,
    lp_nsec: i32,
    f_crossover: f64,
    nfft: i32,
    out_ptr: usize,
) {
    let nn = n32(nfft);
    let sub = unsafe { sl_f32_c(sub_ptr, 2 * nn) };
    let brir = unsafe { sl_f32_c(brir_ptr, nn) };
    let lp = unsafe { sl_f64_c(lp_ptr, n32(lp_nsec) * 5) };
    let out = unsafe { sl_f32(out_ptr, 2 * nn) };
    sess().align_sub_brir(sub, brir, lp, f_crossover, nn, out);
}

#[no_mangle]
pub extern "C" fn octave_smoothing(
    in_ptr: usize,
    len: i32,
    step_oct: f64,
    octaves: f64,
    power: i32,
    out_ptr: usize,
) {
    let nn = n32(len);
    let input = unsafe { sl_f64_c(in_ptr, nn) };
    let out = unsafe { sl_f64(out_ptr, nn) };
    spectrum::octave_smoothing(input, step_oct, octaves, power != 0, out);
}

#[no_mangle]
pub extern "C" fn lufs(c0: usize, c1: usize, len: i32, fs: i32, coeff_ptr: usize) -> f64 {
    let n = n32(len);
    if n == 0 {
        return f64::NEG_INFINITY;
    }
    let ch0 = unsafe { sl_f32_c(c0, n) };
    let ch1 = unsafe { sl_f32_c(c1, n) };
    let cf = unsafe { sl_f64_c(coeff_ptr, 10) };
    let block = ((0.400 * fs as f64).round() as usize).max(1);
    let hop = ((0.100 * fs as f64).round() as usize).max(1);
    let mut positions: Vec<usize> = Vec::new();
    if n >= block {
        let mut s = 0usize;
        while s + block <= n {
            positions.push(s);
            positions.push(s + block);
            s += hop;
        }
    }
    positions.push(n);
    positions.sort_unstable();
    positions.dedup();
    let biquad = |x: f32, st: &mut (f64, f64), c: &[f64]| -> f32 {
        let y = c[0] * x as f64 + st.0;
        st.0 = c[1] * x as f64 - c[3] * y + st.1;
        st.1 = c[2] * x as f64 - c[4] * y;
        y as f32
    };
    let (s1, s2) = (&cf[0..5], &cf[5..10]);
    let (mut l1, mut l2, mut r1, mut r2) = ((0.0, 0.0), (0.0, 0.0), (0.0, 0.0), (0.0, 0.0));
    let (mut cum_l, mut cum_r) = (0.0f64, 0.0f64);
    let mut bp_idx = 0usize;
    let mut bounds: Vec<(f64, f64)> = Vec::with_capacity(positions.len());
    if positions.first() == Some(&0) {
        bounds.push((0.0, 0.0));
        bp_idx = 1;
    }
    for i in 0..n {
        let yl = biquad(biquad(ch0[i], &mut l1, s1), &mut l2, s2);
        let yr = biquad(biquad(ch1[i], &mut r1, s1), &mut r2, s2);
        cum_l += yl as f64 * yl as f64;
        cum_r += yr as f64 * yr as f64;
        if bp_idx < positions.len() && i + 1 == positions[bp_idx] {
            bounds.push((cum_l, cum_r));
            bp_idx += 1;
        }
    }
    let total = |pos: usize| -> (f64, f64) {
        if pos == 0 {
            return (0.0, 0.0);
        }
        match positions.binary_search(&pos) {
            Ok(idx) => bounds[idx],
            Err(_) => (cum_l, cum_r),
        }
    };
    if n < block {
        let zl = cum_l / n as f64;
        let zr = cum_r / n as f64;
        return -0.691 + 10.0 * (zl + zr).max(1e-20).log10();
    }
    let mut abs_blocks: Vec<(f64, f64, f64)> = Vec::new();
    let (mut sum_zl, mut sum_zr) = (0.0f64, 0.0f64);
    let mut s = 0usize;
    while s + block <= n {
        let (el, er) = total(s + block);
        let (sl_, sr_) = total(s);
        let zl = (el - sl_) / block as f64;
        let zr = (er - sr_) / block as f64;
        let l = -0.691 + 10.0 * (zl + zr).max(1e-20).log10();
        if l > -70.0 {
            abs_blocks.push((zl, zr, l));
            sum_zl += zl;
            sum_zr += zr;
        }
        s += hop;
    }
    if abs_blocks.is_empty() {
        return f64::NEG_INFINITY;
    }
    let mean_zl = sum_zl / abs_blocks.len() as f64;
    let mean_zr = sum_zr / abs_blocks.len() as f64;
    let rel_gate = -0.691 + 10.0 * (mean_zl + mean_zr).max(1e-20).log10() - 10.0;
    let (mut srl, mut srr, mut cnt) = (0.0f64, 0.0f64, 0usize);
    for &(zl, zr, l) in &abs_blocks {
        if l > rel_gate {
            srl += zl;
            srr += zr;
            cnt += 1;
        }
    }
    if cnt == 0 {
        return f64::NEG_INFINITY;
    }
    let mzl = srl / cnt as f64;
    let mzr = srr / cnt as f64;
    -0.691 + 10.0 * (mzl + mzr).max(1e-20).log10()
}

// ---------------- analyzer exports (additive ABI-2, js/dsp-utilities.js + js/brir-fft-and-parsers.js ports) ----------------

/// Biquad magnitude dB over a grid with caller trig tables.
/// coeffs: f64 [b0,b1,b2,a1,a2]; out: f64[n] (accumulate if `accumulate != 0`).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn eval_biquad_grid_db(
    coeff_ptr: usize,
    cos_ptr: usize,
    sin_ptr: usize,
    cos2_ptr: usize,
    sin2_ptr: usize,
    n: i32,
    out_ptr: usize,
    accumulate: i32,
) {
    let nn = n32(n);
    let c = unsafe { sl_f64_c(coeff_ptr, 5) };
    let cos_w = unsafe { sl_f64_c(cos_ptr, nn) };
    let sin_w = unsafe { sl_f64_c(sin_ptr, nn) };
    let cos2_w = unsafe { sl_f64_c(cos2_ptr, nn) };
    let sin2_w = unsafe { sl_f64_c(sin2_ptr, nn) };
    let out = unsafe { sl_f64(out_ptr, nn) };
    analyzer::eval_biquad_grid_db_trig(c, cos_w, sin_w, cos2_w, sin2_w, out, accumulate != 0);
}

/// Biquad magnitude dB over a grid, trig computed from frequencies.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn eval_biquad_grid_db_freqs(
    coeff_ptr: usize,
    freq_ptr: usize,
    fs: f64,
    n: i32,
    out_ptr: usize,
    accumulate: i32,
) {
    let nn = n32(n);
    let c = unsafe { sl_f64_c(coeff_ptr, 5) };
    let freqs = unsafe { sl_f64_c(freq_ptr, nn) };
    let out = unsafe { sl_f64(out_ptr, nn) };
    analyzer::eval_biquad_grid_db_freqs(c, freqs, fs, out, accumulate != 0);
}

/// Main-corrections optimizer evaluation over the sub-grid (one call per
/// candidate; replaces the JS band loop + per-band WASM evals).
/// locked/target/weights/freqs: f64[n]; bands: f64[4*n_bands] laid out
/// [freq, gain, q, type_code]; is1k: i32[n] 0/1 mask (ignored unless
/// use_anchor != 0); out: f64[4] = [loss, outCount, maxErrIdx, maxErrSigned].
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fit_eval_bands(
    locked_ptr: usize,
    target_ptr: usize,
    weight_ptr: usize,
    freq_ptr: usize,
    fs: f64,
    n: i32,
    band_ptr: usize,
    n_bands: i32,
    is1k_ptr: usize,
    use_anchor: i32,
    n1k: f64,
    out_ptr: usize,
) -> i32 {
    let nn = n32(n);
    let nb = n32(n_bands);
    if nn == 0 || locked_ptr == 0 || target_ptr == 0 || weight_ptr == 0 || freq_ptr == 0 || band_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let locked = unsafe { sl_f64_c(locked_ptr, nn) };
    let target = unsafe { sl_f64_c(target_ptr, nn) };
    let weights = unsafe { sl_f64_c(weight_ptr, nn) };
    let freqs = unsafe { sl_f64_c(freq_ptr, nn) };
    let bands = unsafe { sl_f64_c(band_ptr, nb * 4) };
    let is1k: &[i32] = if is1k_ptr == 0 { &[] } else { unsafe { sl_i32_c(is1k_ptr, nn) } };
    let out = unsafe { sl_f64(out_ptr, 4) };
    let res = analyzer::fit_eval_bands(locked, target, weights, freqs, fs, bands, is1k, use_anchor != 0, n1k);
    out.copy_from_slice(&res);
    1
}

/// Full RBJ design (js/dsp-utilities.js computeBiquadCoeffs):
/// type_code 0=pk 1=ls 2=hs 3=lp 4=hp 5=bp 6=notch 7=ap (else identity).
/// out: f64[5] = [b0,b1,b2,a1,a2].
#[no_mangle]
pub extern "C" fn design_biquad(type_code: i32, f0: f64, gain_db: f64, q: f64, fs: f64, out_ptr: usize) -> i32 {
    if out_ptr == 0 {
        return 0;
    }
    let out = unsafe { sl_f64(out_ptr, 5) };
    out.copy_from_slice(&analyzer::design_biquad_rbj(type_code, f0, gain_db, q, fs));
    1
}

/// First-order bilinear shelf design: out f64[3] = [b0, b1, a1].
#[no_mangle]
pub extern "C" fn first_order_shelf(fc: f64, gain_db: f64, fs: f64, out_ptr: usize) -> i32 {
    if out_ptr == 0 {
        return 0;
    }
    let out = unsafe { sl_f64(out_ptr, 3) };
    out.copy_from_slice(&analyzer::first_order_shelf(fc, gain_db, fs));
    1
}

/// PCHIP batch eval (js/dsp-utilities.js createLogPchipInterpolator):
/// freqs/dbs are the raw point arrays (filter/sort/dedup inside),
/// queries are linear frequencies, out f64[nq].
#[no_mangle]
pub extern "C" fn pchip_eval_batch(
    freq_ptr: usize,
    db_ptr: usize,
    n_pts: i32,
    query_ptr: usize,
    n_q: i32,
    out_ptr: usize,
) -> i32 {
    let np = n32(n_pts);
    let nq = n32(n_q);
    if freq_ptr == 0 || db_ptr == 0 || query_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let freqs = unsafe { sl_f64_c(freq_ptr, np) };
    let dbs = unsafe { sl_f64_c(db_ptr, np) };
    let queries = unsafe { sl_f64_c(query_ptr, nq) };
    let out = unsafe { sl_f64(out_ptr, nq) };
    analyzer::pchip_eval_batch(freqs, dbs, queries, out);
    1
}

/// Coordinate-descent optimizer (js/main-corrections.js
/// optimizeCoordinateDescent): bands f64[4*n] mutated in place,
/// out f64[4] = best [loss, outCount, maxErrIdx, maxErrSigned].
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fit_optimize(
    locked_ptr: usize,
    target_ptr: usize,
    weight_ptr: usize,
    freq_ptr: usize,
    fs: f64,
    n: i32,
    band_ptr: usize,
    n_bands: i32,
    is1k_ptr: usize,
    use_anchor: i32,
    n1k: f64,
    passes: i32,
    out_ptr: usize,
) -> i32 {
    let nn = n32(n);
    let nb = n32(n_bands);
    if nn == 0 || locked_ptr == 0 || target_ptr == 0 || weight_ptr == 0 || freq_ptr == 0 || band_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let locked = unsafe { sl_f64_c(locked_ptr, nn) };
    let target = unsafe { sl_f64_c(target_ptr, nn) };
    let weights = unsafe { sl_f64_c(weight_ptr, nn) };
    let freqs = unsafe { sl_f64_c(freq_ptr, nn) };
    let bands = unsafe { sl_f64(band_ptr, nb * 4) };
    let is1k: &[i32] = if is1k_ptr == 0 { &[] } else { unsafe { sl_i32_c(is1k_ptr, nn) } };
    let out = unsafe { sl_f64(out_ptr, 4) };
    let mut ev = analyzer::FitEval::new(locked, target, weights, freqs, fs, is1k, use_anchor != 0, n1k);
    let res = analyzer::fit_optimize(&mut ev, bands, n32(passes));
    out.copy_from_slice(&res);
    1
}

/// WAV header probe (js/brir-fft-and-parsers.js `parseWavBuffer` header
/// semantics). meta_out: f64[8] = [sampleRate, numChannels, numFrames,
/// audioFormat, bitsPerSample, dataOffset, frameBytes, bytesPerSample].
/// Returns analyzer::WAV_OK (0) or a WAV_ERR_* code.
#[no_mangle]
pub extern "C" fn wav_info(data_ptr: usize, data_len: i32, meta_out: usize) -> i32 {
    let n = n32(data_len);
    if data_ptr == 0 || meta_out == 0 {
        return analyzer::WAV_ERR_TOO_SMALL;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr as *const u8, n) };
    let meta = unsafe { sl_f64(meta_out, 8) };
    analyzer::wav_info(data, meta)
}

/// WAV planar decode into out f32[channels*frames]
/// (see analyzer::wav_decode; format_code from analyzer::format_code).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn wav_decode(
    data_ptr: usize,
    data_len: i32,
    out_ptr: usize,
    frames: i32,
    channels: i32,
    data_offset: i32,
    frame_bytes: i32,
    bytes_per_sample: i32,
    format_code: i32,
) -> i32 {
    let n = n32(data_len);
    let fr = n32(frames);
    let ch = n32(channels);
    if data_ptr == 0 || out_ptr == 0 || ch == 0 {
        return 0;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr as *const u8, n) };
    let out = unsafe { sl_f32(out_ptr, ch * fr) };
    analyzer::wav_decode(
        data,
        out,
        fr,
        ch,
        n32(data_offset),
        n32(frame_bytes),
        n32(bytes_per_sample),
        format_code,
    );
    1
}

/// Maps (audioFormat, bitsPerSample) to a wav_decode format code, or -1
/// when unsupported (mirrors the JS decode-branch set).
#[no_mangle]
pub extern "C" fn wav_format_code(audio_format: i32, bits: i32) -> i32 {
    analyzer::format_code(audio_format.max(0) as u32, bits.max(0) as u32).unwrap_or(-1)
}

/// 4-channel WAV encode (js/ash-synthesis.js `encode4chWavBuffer` bytes).
/// in_ptr: f32[4*frames] channel-major; out_ptr: u8[capacity].
/// Returns total bytes written, 0 on invalid arguments/short buffer.
#[no_mangle]
pub extern "C" fn wav_encode_4ch(
    in_ptr: usize,
    frames: i32,
    sample_rate: i32,
    is_float: i32,
    clamp_unit: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    let fr = n32(frames);
    if in_ptr == 0 || out_ptr == 0 || fr == 0 {
        return 0;
    }
    let input = unsafe { sl_f32_c(in_ptr, 4 * fr) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_ptr as *mut u8, n32(out_cap)) };
    analyzer::wav_encode_4ch(input, fr, sample_rate.max(0) as u32, is_float != 0, clamp_unit != 0, out) as i32
}

/// Single-point first-order shelf magnitude dB
/// (js/dsp-utilities.js evalFirstOrderIirMagDb).
#[no_mangle]
pub extern "C" fn eval_first_order_db(b0: f64, b1: f64, a1: f64, f: f64, fs: f64) -> f64 {
    analyzer::eval_first_order_db(b0, b1, a1, f, fs)
}

/// Complex biquad response on a grid (js/upmix71.js LFE complex loop):
/// out_re/out_im/out_mag_sq f64[n], coeffs f64[5].
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn eval_biquad_complex_freqs(
    coeff_ptr: usize,
    freq_ptr: usize,
    fs: f64,
    n: i32,
    re_ptr: usize,
    im_ptr: usize,
    magsq_ptr: usize,
) -> i32 {
    let nn = n32(n);
    if coeff_ptr == 0 || freq_ptr == 0 || re_ptr == 0 || im_ptr == 0 || magsq_ptr == 0 {
        return 0;
    }
    let c = unsafe { sl_f64_c(coeff_ptr, 5) };
    let freqs = unsafe { sl_f64_c(freq_ptr, nn) };
    let out_re = unsafe { sl_f64(re_ptr, nn) };
    let out_im = unsafe { sl_f64(im_ptr, nn) };
    let out_ms = unsafe { sl_f64(magsq_ptr, nn) };
    analyzer::eval_biquad_complex_freqs(c, freqs, fs, out_re, out_im, out_ms);
    1
}

/// Cached-curve refit descent (js/main-corrections.js refitBands):
/// curves f64[n_bands*n_pts] and bands f64[4*n_bands] mutated in place;
/// indices i32[] (empty = all); out f64[2] = [rmse, maxAbs].
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn fit_refit(
    curves_ptr: usize,
    target_ptr: usize,
    band_ptr: usize,
    n_bands: i32,
    n_pts: i32,
    idx_ptr: usize,
    n_idx: i32,
    passes: i32,
    fs: f64,
    cos_ptr: usize,
    sin_ptr: usize,
    cos2_ptr: usize,
    sin2_ptr: usize,
    out_ptr: usize,
) -> i32 {
    let nb = n32(n_bands);
    let np = n32(n_pts);
    if curves_ptr == 0 || target_ptr == 0 || band_ptr == 0 || cos_ptr == 0 || sin_ptr == 0 || cos2_ptr == 0 || sin2_ptr == 0 || out_ptr == 0 || np == 0 {
        return 0;
    }
    let curves = unsafe { sl_f64(curves_ptr, nb * np) };
    let target = unsafe { sl_f64_c(target_ptr, np) };
    let bands = unsafe { sl_f64(band_ptr, nb * 4) };
    let indices: &[i32] = if idx_ptr == 0 || n_idx <= 0 { &[] } else { unsafe { sl_i32_c(idx_ptr, n32(n_idx)) } };
    let cos_w = unsafe { sl_f64_c(cos_ptr, np) };
    let sin_w = unsafe { sl_f64_c(sin_ptr, np) };
    let cos2_w = unsafe { sl_f64_c(cos2_ptr, np) };
    let sin2_w = unsafe { sl_f64_c(sin2_ptr, np) };
    let out = unsafe { sl_f64(out_ptr, 2) };
    let res = analyzer::fit_refit(curves, target, bands, indices, n32(passes), fs, cos_w, sin_w, cos2_w, sin2_w);
    out.copy_from_slice(&res);
    1
}

/// DF-average stage 1 (js/ash-synthesis.js): results f64[n_res*half],
/// out_avg_mag f64[half]. Returns used count (0 on bad args via out len).
#[no_mangle]
pub extern "C" fn df_average(results_ptr: usize, n_res: i32, half: i32, out_ptr: usize) -> i32 {
    let nr = n32(n_res);
    let h = n32(half);
    if results_ptr == 0 || out_ptr == 0 || h == 0 {
        return 0;
    }
    let results = unsafe { sl_f64_c(results_ptr, nr * h) };
    let out = unsafe { sl_f64(out_ptr, h) };
    analyzer::df_average(results, nr, h, out) as i32
}

/// DF-average stage 2 (invert): sm_df f64[half]; ctf_adj/retain_db f64[half]
/// or null; out_inv f64[half].
#[no_mangle]
pub extern "C" fn df_invert(
    sm_ptr: usize,
    ctf_adj_ptr: usize,
    retain_ptr: usize,
    half: i32,
    calib_factor_up: f64,
    out_ptr: usize,
) -> i32 {
    let h = n32(half);
    if sm_ptr == 0 || out_ptr == 0 || h == 0 {
        return 0;
    }
    let sm = unsafe { sl_f64_c(sm_ptr, h) };
    let adj: &[f64] = if ctf_adj_ptr == 0 { &[] } else { unsafe { sl_f64_c(ctf_adj_ptr, h) } };
    let ret: &[f64] = if retain_ptr == 0 { &[] } else { unsafe { sl_f64_c(retain_ptr, h) } };
    let out = unsafe { sl_f64(out_ptr, h) };
    analyzer::df_invert(sm, adj, ret, calib_factor_up, out);
    1
}

/// Crop abs-normalize: sig f64[n] -> out_abs f64[n]; returns peak (f64 boxed
/// via out_peak[0]).
#[no_mangle]
pub extern "C" fn crop_abs_normalize(sig_ptr: usize, n: i32, out_ptr: usize, peak_out: usize) -> i32 {
    let nn = n32(n);
    if sig_ptr == 0 || out_ptr == 0 || peak_out == 0 {
        return 0;
    }
    let sig = unsafe { sl_f64_c(sig_ptr, nn) };
    let out = unsafe { sl_f64(out_ptr, nn) };
    let pk = analyzer::crop_abs_normalize(sig, out);
    let po = unsafe { sl_f64(peak_out, 1) };
    po[0] = pk;
    1
}

/// In-place f64 scaling over WASM-staged buffers (LF division loops).
#[no_mangle]
pub extern "C" fn scale_f64_inplace(ptr: usize, n: i32, scale: f64) -> i32 {
    if ptr == 0 {
        return 0;
    }
    let data = unsafe { sl_f64(ptr, n32(n)) };
    analyzer::scale_f64_inplace(data, scale);
    1
}

/// In-place f64 division (LF-division loops; division rounding kept).
#[no_mangle]
pub extern "C" fn div_f64_inplace(ptr: usize, n: i32, divisor: f64) -> i32 {
    if ptr == 0 {
        return 0;
    }
    let data = unsafe { sl_f64(ptr, n32(n)) };
    for v in data.iter_mut() {
        *v /= divisor;
    }
    1
}

/// Export scaling f64 -> f32.
#[no_mangle]
pub extern "C" fn scale_to_f32(src_ptr: usize, n: i32, scale: f64, out_ptr: usize) -> i32 {
    let nn = n32(n);
    if src_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let src = unsafe { sl_f64_c(src_ptr, nn) };
    let out = unsafe { sl_f32(out_ptr, nn) };
    analyzer::scale_to_f32(src, scale, out);
    1
}

/// Room fade/delay in place on an f32 channel (fade win f64[nFft]).
#[no_mangle]
pub extern "C" fn fade_delay_inplace(ch_ptr: usize, n: i32, fade_ptr: usize, fade_len: i32, delay: i32) -> i32 {
    let nn = n32(n);
    if ch_ptr == 0 || fade_ptr == 0 {
        return 0;
    }
    let ch = unsafe { sl_f32(ch_ptr, nn) };
    let fade = unsafe { sl_f64_c(fade_ptr, n32(fade_len)) };
    analyzer::fade_delay_inplace(ch, fade, n32(delay));
    1
}

/// NPY header probe (js/ash-toolset.js parseNpyArrayBuffer): meta f64[16]
/// = [major, dataOffset, dtypeCode, nElems, nDims, descrLen, shape...],
/// descr_out receives the descr bytes. Returns analyzer::NPY_* codes.
#[no_mangle]
pub extern "C" fn npy_info(data_ptr: usize, data_len: i32, meta_out: usize, descr_out: usize, descr_cap: i32) -> i32 {
    let n = n32(data_len);
    if data_ptr == 0 || meta_out == 0 {
        return analyzer::NPY_ERR_MAGIC;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr as *const u8, n) };
    let meta = unsafe { sl_f64(meta_out, 16) };
    let descr = if descr_out == 0 {
        &mut []
    } else {
        unsafe { core::slice::from_raw_parts_mut(descr_out as *mut u8, n32(descr_cap)) }
    };
    analyzer::npy_info(data, meta, descr)
}

/// NPY payload decode: kind 4 -> out f32[n], kind 8 -> out f64[n].
#[no_mangle]
pub extern "C" fn npy_decode(data_ptr: usize, data_len: i32, data_offset: i32, kind: i32, out_ptr: usize, n_out: i32) -> i32 {
    let n = n32(data_len);
    let no = n32(n_out);
    if data_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr as *const u8, n) };
    if kind == 8 {
        let out = unsafe { sl_f64(out_ptr, no) };
        analyzer::npy_decode_f64(data, n32(data_offset), out);
    } else {
        let out = unsafe { sl_f32(out_ptr, no) };
        analyzer::npy_decode_f32(data, n32(data_offset), out);
    }
    1
}

/// Tilt cascade: coeffs f64[7*3] = [b0,b1,a1] per shelf, plus scalar trim dB.
/// Writes (not accumulates) the full cascade dB curve into out f64[n].
#[no_mangle]
pub extern "C" fn eval_tilt_grid_db(
    coeff_ptr: usize,
    nsec: i32,
    freq_ptr: usize,
    fs: f64,
    trim_db: f64,
    n: i32,
    out_ptr: usize,
) {
    let nn = n32(n);
    let c = unsafe { sl_f64_c(coeff_ptr, (n32(nsec) * 3).max(0)) };
    let freqs = unsafe { sl_f64_c(freq_ptr, nn) };
    let out = unsafe { sl_f64(out_ptr, nn) };
    analyzer::eval_first_order_cascade_grid_db(c, freqs, fs, trim_db, out);
}

/// Crossfeed grid contribution. Writes out f64[n].
#[no_mangle]
pub extern "C" fn eval_crossfeed_grid_db(
    x_gain_sq: f64,
    b0: f64,
    a1: f64,
    freq_ptr: usize,
    fs: f64,
    n: i32,
    out_ptr: usize,
) {
    let nn = n32(n);
    let freqs = unsafe { sl_f64_c(freq_ptr, nn) };
    let out = unsafe { sl_f64(out_ptr, nn) };
    analyzer::eval_crossfeed_grid_db(x_gain_sq, b0, a1, freqs, fs, out);
}

/// BRIR telemetry. chans: 4 f32 channel ptrs in ORIGINAL order;
/// idx_ll/idx_rr select the telemetry ears; mag_sq: f32[4*gn] mapped
/// [LL,LR,RL,RR]; grid: f64[gn]; out: f64[10] (see analyzer::brir_telemetry;
/// energies written in the order the channels were passed).
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn brir_telemetry(
    c0: usize,
    c1: usize,
    c2: usize,
    c3: usize,
    len: i32,
    fs: f64,
    idx_ll: i32,
    idx_rr: i32,
    magsq_ptr: usize,
    grid_ptr: usize,
    grid_n: i32,
    out_ptr: usize,
) {
    let nn = n32(len);
    let gn = n32(grid_n);
    let chans = [
        unsafe { sl_f32_c(c0, nn) },
        unsafe { sl_f32_c(c1, nn) },
        unsafe { sl_f32_c(c2, nn) },
        unsafe { sl_f32_c(c3, nn) },
    ];
    let mag_sq = unsafe { sl_f32_c(magsq_ptr, 4 * gn) };
    let grid = unsafe { sl_f64_c(grid_ptr, gn) };
    let out = unsafe { sl_f64(out_ptr, 10) };
    let il = (idx_ll.max(0) as usize).min(3);
    let ir = (idx_rr.max(0) as usize).min(3);
    analyzer::brir_telemetry(chans, il, ir, fs, mag_sq, grid, out);
}

/// EffeTune IR preparation (js/brir-fft-and-parsers.js). Input/output: channel-major f32
/// [nch][len] (out capacity nch*len, filled [nch][out_frames]);
/// meta: f64[2+2*nch] = [leading, startFrame, initialGains, finalGains].
/// Returns out_frames.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn prepare_ir(
    in_ptr: usize,
    nch: i32,
    len: i32,
    fs: f64,
    dc: i32,
    co_ms: f64,
    dt_pct: f64,
    tr_pct: f64,
    out_ptr: usize,
    meta_ptr: usize,
) -> i32 {
    let nc = n32(nch);
    let ln = n32(len);
    if nc == 0 || ln == 0 {
        return 0;
    }
    let input = unsafe { sl_f32_c(in_ptr, nc * ln) };
    let out = unsafe { sl_f32(out_ptr, nc * ln) };
    let meta = unsafe { sl_f64(meta_ptr, 2 + 2 * nc) };
    analyzer::prepare_ir(input, nc, ln, fs, dc != 0, co_ms, dt_pct, tr_pct, out, meta) as i32
}

/// Kaiser-windowed sinc lowpass design (js/ash-toolset firwin). Returns n.
#[no_mangle]
pub extern "C" fn kaiser_lowpass(n: i32, cutoff: f64, beta: f64, out_ptr: usize) -> i32 {
    let nn = n32(n);
    if nn == 0 {
        return 0;
    }
    let out = unsafe { sl_f64(out_ptr, nn) };
    analyzer::kaiser_lowpass(nn, cutoff, beta, out);
    nn as i32
}

/// Butterworth SOS design (js/ash-toolset). Returns section count.
#[no_mangle]
pub extern "C" fn butterworth_sos(cutoff: f64, fs: f64, order: i32, hp: i32, out_ptr: usize) -> i32 {
    let max_sec = (((order.max(1) as usize) + 1) / 2).max(1);
    let out = unsafe { sl_f64(out_ptr, max_sec * 5) };
    analyzer::butterworth_sos(cutoff, fs, order, hp != 0, out) as i32
}

/// ITU-R BS.1770 K-weighting coefficients, flattened [s1, s2] (5 each).
#[no_mangle]
pub extern "C" fn bs1770_coeffs(fs: f64, out_ptr: usize) {
    let out = unsafe { sl_f64(out_ptr, 10) };
    analyzer::bs1770_coeffs(fs, out);
}
