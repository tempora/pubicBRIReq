/-
  lean tests/ash-warm.lean     (Lean 4, no Mathlib)

  Model of engine_render for a fixed prepared engine and FFT length.
  A sample or bin may be a bit pattern. Kernels are deterministic functions,
  with no assumption that floating-point addition is associative. The
  implementation must use the SAME realfft plan and operation order on hits.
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

abbrev Lane := Fin 4

-- Independent output slots. Any permutation of lane jobs is equivalent.
def write {α : Type} (job buf : Lane → α) (i : Lane) : Lane → α :=
  fun k => if k = i then job i else buf k

theorem schedule {α : Type} (job buf : Lane → α) (xs ys : List Lane)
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

-- One filter RFFT and four inverse transforms per edit. Four input
-- RFFTs once instead of once per edit, for four non-silent channels.
theorem transformCount (editsAfterFirst : Nat) :
    4 + 5 * (editsAfterFirst + 1) + 4 * editsAfterFirst =
      9 * (editsAfterFirst + 1) := by omega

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
