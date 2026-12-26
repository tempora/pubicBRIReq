/-
  lean tests/ash-warm.lean     (Lean 4, no Mathlib)

  Model of engine_render for a fixed prepared engine and FFT length.
  A sample or bin may be a bit pattern. Kernels are deterministic functions,
  with no assumption that floating-point addition is associative. Theorems
  marked (exact) hold for exact arithmetic only: tests/ash-core.mjs measures
  their rounding. Nothing here is a lower bound on the time of an edit.
-/
import Std

namespace AshWarm

-- Every input/tap product lands in its linear convolution slot. This
-- justifies zero-padding to next_pow2(crop + taps - 1), including crop=1.
theorem noWrap {crop taps n i j : Nat} (hi : i < crop) (hj : j < taps)
    (pad : crop + taps - 1 ≤ n) : (i + j) % n = i + j :=
  Nat.mod_eq_of_lt (by omega)

-- Conversely a smaller transform wraps the last product for nonempty
-- inputs. This is a support bound for one circular convolution, not a
-- lower bound for block algorithms.
theorem lastWraps {crop taps n : Nat} (hc : 0 < crop) (ht : 0 < taps)
    (hn : 0 < n) (short : n < crop + taps - 1) :
    (crop - 1 + (taps - 1)) % n ≠ crop - 1 + (taps - 1) := by
  have := Nat.mod_lt (crop - 1 + (taps - 1)) hn
  omega

-- Overlap-save. Output `lead + t` of a transform of length n receives a
-- product of input i and tap j <= lead exactly when they belong together:
-- wrapped products only reach the first `lead` outputs, which are dropped.
theorem blockSample {n lead t i j : Nat} (hi : i < n) (hj : j ≤ lead)
    (ht : lead + t < n) : (i + j) % n = lead + t ↔ i + j = lead + t := by
  by_cases h : i + j < n
  · rw [Nat.mod_eq_of_lt h]
  · have : (i + j) % n = i + j - n := by
      rw [Nat.mod_eq_sub_mod (by omega), Nat.mod_eq_of_lt (by omega)]
    omega

-- Every output sample lies in one block below the block count.
theorem blockCover {crop hop o : Nat} (hh : 0 < hop) (ho : o < crop) :
    o / hop < (crop + hop - 1) / hop ∧ o % hop < hop ∧ o / hop * hop + o % hop = o := by
  refine ⟨?_, Nat.mod_lt _ hh, Nat.div_add_mod' o hop⟩
  have : o / hop + 1 = (o + hop) / hop := (Nat.add_div_right o hh).symm
  have : (o + hop) / hop ≤ (crop + hop - 1) / hop := Nat.div_le_div_right (by omega)
  omega

abbrev Lane := Fin 4

-- Independent output slots (channels or blocks). Any permutation of the
-- jobs, so any assignment to the page and the workers, is equivalent.
def write {ι α : Type} [DecidableEq ι] (job buf : ι → α) (i : ι) : ι → α :=
  fun k => if k = i then job i else buf k

theorem schedule {ι α : Type} [DecidableEq ι] (job buf : ι → α) (xs ys : List ι)
    (perm : xs.Perm ys) :
    xs.foldl (write job) buf = ys.foldl (write job) buf := by
  induction perm generalizing buf with
  | nil => rfl
  | cons _ _ ih => exact ih _
  | swap i j rest =>
    have commute : write job (write job buf j) i = write job (write job buf i) j := by
      funext k
      by_cases h : k = i <;> by_cases g : k = j <;> simp_all [write]
    simp only [List.foldl_cons, commute]
  | trans _ _ ih₁ ih₂ => exact (ih₁ buf).trans (ih₂ buf)

-- For any new filter, one cached input spectrum per active lane suffices.
-- finish includes the unchanged prescaled filter multiply, destructive
-- inverse on a PRIVATE copy, crop and optional legacy EQ.
theorem reuseFFT {Input Spectrum Filter Output : Type}
    (forward : Input → Spectrum) (finish : Spectrum → Filter → Output)
    (input : Lane → Input) (cached : Lane → Spectrum)
    (valid : ∀ c, cached c = forward (input c)) (filter : Filter) :
    (fun c => finish (cached c) filter) =
    (fun c => finish (forward (input c)) filter) := by
  funext c
  rw [valid c]

-- Real transforms of an edit, `blocks` per channel: the changed EQ part and
-- the product's inverse, the EQ at the block length, the output blocks. A new
-- input would add another 4 * blocks.
theorem transformCount (blocks : Nat) :
    (1 + 1 + 1 + 4 * blocks) + 4 * blocks = 3 + 8 * blocks := by omega

-- EQ parts: calibration, room target, driver ear, roll-off, loudness. After
-- replacing part i, the cached spectra of the others are still valid, so a
-- target edit and a factor edit each transform one part.
theorem editPart {ι Fir Spectrum : Type} [DecidableEq ι] (forward : Fir → Spectrum)
    (part : ι → Fir) (cached : ι → Spectrum) (valid : ∀ i, cached i = forward (part i))
    (i : ι) (fir : Fir) :
    (fun k => if k = i then forward fir else cached k) =
      fun k => forward (if k = i then fir else part k) := by
  funext k
  by_cases h : k = i <;> simp [h, valid]

-- (exact) Calibration factor. `fold` maps a log magnitude to the log spectrum
-- of its minimum-phase filter: inverse transform, causal window, transform.
-- All three are linear, so folding `a` and `c` once serves every factor.
theorem factorEdit {K V : Type} (add : V → V → V) (scale : K → V → V) (fold : V → V)
    (additive : ∀ x y, fold (add x y) = add (fold x) (fold y))
    (homogeneous : ∀ k x, fold (scale k x) = scale k (fold x)) (k : K) (a c : V) :
    fold (add (scale k a) c) = add (scale k (fold a)) (fold c) := by
  rw [additive, homogeneous]

-- (exact) The level floor of the design is not linear. It has no effect for a
-- factor p/q in 0..1 if it has none for 0 and 1.
theorem floorCertificate {a c low p q : Int} (hp : 0 ≤ p) (hq : p ≤ q)
    (zero : low ≤ c) (one : low ≤ a + c) : q * low ≤ p * a + q * c := by
  have h₁ := Int.mul_le_mul_of_nonneg_left one hp
  have h₀ := Int.mul_le_mul_of_nonneg_left zero (show 0 ≤ q - p by omega)
  rw [Int.mul_add] at h₁
  rw [Int.sub_mul, Int.sub_mul] at h₀
  omega

-- Phases of the partial inverse: bin R*q + r of a length R*M transform turns
-- output n by those of a length M transform at (n, q) and a twiddle at n*r.
theorem partialInverse (R M n q r : Nat) :
    (n * (R * q + r)) % (R * M) = (R * ((n * q) % M) + n * r) % (R * M) := by
  rw [← Nat.mul_mod_mul_left, Nat.mod_add_mod, Nat.mul_add, Nat.mul_left_comm]

-- Speaker gain. The peak and the unscaled channels do not depend on it, so
-- only the edited speaker's pair is exported again.
theorem gainEdit {Speaker Gain Channels Pair : Type} [DecidableEq Speaker]
    (exportPair : Channels → Gain → Pair) (channels : Speaker → Channels)
    (gain : Speaker → Gain) (s : Speaker) (g : Gain) :
    (fun k => exportPair (channels k) (if k = s then g else gain k)) =
      fun k => if k = s then exportPair (channels s) g else exportPair (channels k) (gain k) := by
  funext k
  by_cases h : k = s <;> simp [h]

-- A zero-seeded engine_peak can run concurrently with four convolutions.
-- Model nonnegative comparison values by their order ranks. The guards
-- are the top-ear bound followed by the successive partial FIR bounds.
-- No claim about the tightness of a floating-point error bound is needed.
def firstEar (early seed : Nat) : List Nat → Option Nat
  | [] => some (max seed early)
  | b :: bs => if b < seed then none else firstEar early seed bs

theorem passes (early seed : Nat) (bounds : List Nat)
    (cert : seed ≤ bounds.foldr min early) :
    firstEar early seed bounds = some early := by
  induction bounds with
  | nil =>
    simp only [List.foldr_nil] at cert
    exact congrArg some (Nat.max_eq_right cert)
  | cons b bs ih =>
    simp only [List.foldr_cons] at cert
    have h : ¬ b < seed := by omega
    simp only [firstEar, ite_eq_right h]
    apply ih
    omega

-- The late check, sorting/pruning and remaining ears all receive the
-- same peak. Above this certificate the caller must redo the seeded scan.
theorem replay {α : Type} (rest : Option Nat → α) (early seed : Nat) (bounds : List Nat)
    (cert : seed ≤ bounds.foldr min early) :
    rest (firstEar early seed bounds) = rest (firstEar early 0 bounds) := by
  rw [passes early seed bounds cert, passes early 0 bounds (Nat.zero_le _)]

-- Phase accumulator for 44.1 -> 48 and 96 kHz. Invariant at the start
-- of frame j. Starting from (0,0), a single carry suffices.
theorem phaseStep {up center phase j : Nat} (rate : up = 160 ∨ up = 320)
    (range : phase < up) (clock : center * up + phase = j * 147) :
    let c := if phase + 147 ≥ up then center + 1 else center
    let p := if phase + 147 ≥ up then phase + 147 - up else phase + 147
    p < up ∧ c * up + p = (j + 1) * 147 := by
  rcases rate with rfl | rfl <;> dsimp <;> split <;> omega

-- Exact same summation indices as resample_poly: a sample i contributes
-- iff the tap at (center+10)*up + phase - i*up lies in [0,20*up].
theorem tapWindow {up center phase i len : Nat} (rate : up = 160 ∨ up = 320)
    (range : phase < up) :
    let t := (center + 10) * up + phase
    (i < len ∧ i * up ≤ t ∧ t ≤ i * up + 20 * up) ↔
      (center + (if phase = 0 then 0 else 1) - 10 ≤ i ∧ i < min (center + 11) len) := by
  rcases rate with rfl | rfl <;> dsimp <;> split <;> omega

-- Pairing independent accumulators may share the index stream, including
-- boundary truncation. No horizontal reduction or reassociation is valid
-- merely because this theorem holds.
theorem pairedFold {α β ι : Type} (left : α → ι → α) (right : β → ι → β)
    (indices : List ι) (a : α) (b : β) :
    indices.foldl (fun acc i => (left acc.1 i, right acc.2 i)) (a, b) =
    (indices.foldl left a, indices.foldl right b) := by
  induction indices generalizing a b with
  | nil => rfl
  | cons _ _ ih => exact ih _ _

end AshWarm
