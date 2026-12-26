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

/-
  GPU transforms (js/ash-webgpu.js). An invocation holds 4 values, a workgroup
  runs one 256-point transform in rounds separated by barriers.
-/

-- Length R*M as two passes: input R*a + b, output c + M*d. The phase splits
-- into a length M transform over a, a twiddle, and a length R transform over b.
-- R = M = 256 is the filter design; R = 4 is one radix-4 step.
theorem twoPass (R M a b c d : Nat) :
    ((R * a + b) * (c + M * d)) % (R * M) =
      (R * ((a * c) % M) + b * c + M * ((b * d) % R)) % (R * M) := by
  have expand : (R * a + b) * (c + M * d) =
      R * (a * c) + b * c + M * (b * d) + R * M * (a * d) := by
    simp only [Nat.add_mul, Nat.mul_add, Nat.mul_assoc, Nat.mul_left_comm, Nat.add_assoc,
      Nat.add_left_comm, Nat.add_comm]
  rw [expand, Nat.add_mul_mod_self_left]
  rw [← Nat.mul_mod_mul_left R (a * c) M, ← Nat.mul_mod_mul_left M (b * d) R, Nat.mul_comm M R]
  rw [Nat.add_mod_mod, Nat.add_assoc (_ % _), Nat.mod_add_mod, ← Nat.add_assoc]

-- Workgroups of a pass write disjoint outputs, so all of them may run at once
-- (`schedule` covers any order). The second pass writes c + M*d from group c.
theorem groupsDisjoint {M c c' d d' : Nat} (hc : c < M) (hc' : c' < M)
    (same : c + M * d = c' + M * d') : c = c' ∧ d = d' := by
  have h := congrArg (· % M) same
  simp only [Nat.add_mul_mod_self_left, Nat.mod_eq_of_lt hc, Nat.mod_eq_of_lt hc'] at h
  subst h
  exact ⟨rfl, Nat.eq_of_mul_eq_mul_left (by omega) (Nat.add_left_cancel same)⟩

-- Rows of the calibration spectra: bin k is stored at (k % 256) * 129 + k / 256.
-- No two of the 32769 bins share a place.
theorem rowsInjective {k l : Nat} (hk : k ≤ 32768) (hl : l ≤ 32768)
    (same : k % 256 * 129 + k / 256 = l % 256 * 129 + l / 256) : k = l := by
  omega

-- A zero-padded 256-sample input: bin 256*q + r needs one 256-point transform
-- of the input twiddled by n*r. Rows r are independent of each other.
theorem prunedRow (n q r : Nat) :
    (n * (256 * q + r)) % 65536 = (256 * ((n * q) % 256) + n * r) % 65536 :=
  partialInverse 256 256 n q r

-- Lower bound on rounds, for ANY algorithm in which an invocation reads at
-- most w values between two barriers. `reads s x` are the values that value x
-- of round s + 1 is computed from.
def inputs {α : Type} (first : α → Nat) (reads : Nat → α → List α) : Nat → α → List Nat
  | 0, x => [first x]
  | s + 1, x => (reads s x).flatMap (inputs first reads s)

theorem reach {α : Type} (first : α → Nat) (reads : Nat → α → List α) (w : Nat)
    (fan : ∀ s x, (reads s x).length ≤ w) (s : Nat) (x : α) :
    (inputs first reads s x).length ≤ w ^ s := by
  induction s generalizing x with
  | zero => simp [inputs]
  | succ s ih =>
    have sum : ∀ l : List α, (l.flatMap (inputs first reads s)).length ≤ l.length * w ^ s := by
      intro l
      induction l with
      | nil => simp
      | cons a l il =>
        have := ih a
        simp only [List.flatMap_cons, List.length_append, List.length_cons, Nat.add_mul, Nat.one_mul]
        omega
    calc (inputs first reads (s + 1) x).length
        ≤ (reads s x).length * w ^ s := sum _
      _ ≤ w * w ^ s := Nat.mul_le_mul_right _ (fan s x)
      _ = w ^ (s + 1) := by rw [Nat.pow_succ, Nat.mul_comm]

theorem distinct (n : Nat) (l : List Nat) (all : ∀ i, i < n → i ∈ l) : n ≤ l.length := by
  induction n generalizing l with
  | zero => omega
  | succ n ih =>
    have here := all n (by omega)
    have rest := ih (l.erase n) fun i hi =>
      (List.mem_erase_of_ne (by omega)).mpr (all i (by omega))
    rw [List.length_erase_of_mem here] at rest
    have := List.length_pos_of_mem here
    omega

-- Every output of a transform depends on all n inputs, since no DFT weight is
-- zero. So n <= w^s.
theorem roundsNeeded {α : Type} (first : α → Nat) (reads : Nat → α → List α) (w n s : Nat)
    (fan : ∀ s x, (reads s x).length ≤ w) (x : α)
    (all : ∀ i, i < n → i ∈ inputs first reads s x) : n ≤ w ^ s :=
  Nat.le_trans (distinct n _ all) (reach first reads w fan s x)

-- With 4 values per invocation the 256-point transforms cannot take fewer
-- than the 4 rounds they use, nor the 65536-point ones fewer than 8 (4 per
-- pass). Wider invocations need fewer rounds, but ran slower when measured:
-- this bounds rounds, not time.
theorem fourRounds {s : Nat} (h : 256 ≤ 4 ^ s) : 4 ≤ s := by
  have : 4 ^ 4 ≤ 4 ^ s := h
  exact (Nat.pow_le_pow_iff_right (by decide)).mp this

theorem eightRounds {s : Nat} (h : 65536 ≤ 4 ^ s) : 8 ≤ s := by
  have : 4 ^ 8 ≤ 4 ^ s := h
  exact (Nat.pow_le_pow_iff_right (by decide)).mp this

-- The render inputs do not depend on the filter being designed, only on its
-- length, so they are transformed while the GPU works.
theorem overlap {State Inputs Filter Output : Type} (transform : State → Nat → Inputs)
    (design : State → Filter) (length : Filter → Nat) (render : Inputs → Filter → Output)
    (st : State) (known : Nat) (h : length (design st) = known) :
    render (transform st known) (design st) =
      render (transform st (length (design st))) (design st) := by
  rw [h]

/-
  Rendering ahead (js/ash-webgpu-ahead.js). One submission renders every
  setting one change away from the current one, so an edit only looks it up.
-/

-- Convolution sample n of input x with taps e, over exact integers.
def conv (x e : Nat → Int) (n : Nat) : Int :=
  ((List.range (n + 1)).map fun j => x (n - j) * e j).sum

theorem sumAdd (f g : Nat → Int) (l : List Nat) :
    (l.map fun j => f j + g j).sum = (l.map f).sum + (l.map g).sum := by
  induction l with
  | nil => rfl
  | cons a l ih => simp only [List.map_cons, List.sum_cons, ih]; omega

-- (exact) Complex numbers as pairs. The filter is real, so both ears go
-- through ONE complex transform as left + i right and come back separated:
-- half the transforms.
theorem earPacking (l r e : Nat → Int) (n : Nat) :
    (conv l e n, conv r e n) =
      (((List.range (n + 1)).map fun j => l (n - j) * e j - r (n - j) * 0).sum,
       ((List.range (n + 1)).map fun j => l (n - j) * 0 + r (n - j) * e j).sum) := by
  simp [conv]

-- (exact) A gain after resampling (or any other filter) is a gain before it, so
-- outputs are kept unscaled at the export rate and a gain edit only multiplies.
theorem gainLast (x taps : Nat → Int) (g : Int) (n : Nat) :
    conv (fun i => g * x i) taps n = g * conv x taps n := by
  unfold conv
  generalize List.range (n + 1) = l
  induction l with
  | nil => simp
  | cons a l ih =>
    simp only [List.map_cons, List.sum_cons, Int.mul_add, Int.mul_assoc] at ih ⊢
    rw [ih]

-- Output samples below m only depend on inputs and taps below m. The peak
-- candidates therefore come from short transforms (`noWrap`: length 2 m).
theorem earlyOnly {x x' e e' : Nat → Int} {m n : Nat} (hn : n < m)
    (hx : ∀ i, i < m → x i = x' i) (he : ∀ i, i < m → e i = e' i) :
    conv x e n = conv x' e' n := by
  unfold conv
  congr 1
  apply List.map_congr_left
  intro j hj
  have : j < n + 1 := List.mem_range.mp hj
  rw [hx _ (by omega), he _ (by omega)]

-- The peak over all samples is the peak over the early ones whenever a bound
-- on the late ones does not exceed it. Otherwise the caller must scan.
theorem latePeak (early late : List Nat) (bound : Nat)
    (small : ∀ v ∈ late, v ≤ bound) (cert : bound ≤ early.foldr max 0) :
    (early ++ late).foldr max 0 = early.foldr max 0 := by
  have tail : ∀ l : List Nat, (∀ v ∈ l, v ≤ bound) → l.foldr max 0 ≤ bound := by
    intro l
    induction l with
    | nil => intro _; exact Nat.zero_le _
    | cons a l ih =>
      intro h
      have h₁ := h a (List.mem_cons_self ..)
      have h₂ := ih fun v hv => h v (List.mem_cons_of_mem _ hv)
      simp only [List.foldr_cons]
      omega
  have split : ∀ l : List Nat, (l ++ late).foldr max 0 = max (l.foldr max 0) (late.foldr max 0) := by
    intro l
    induction l with
    | nil => simp
    | cons a l ih => simp only [List.cons_append, List.foldr_cons, ih]; omega
  have := tail late small
  rw [split]
  omega

-- A result rendered ahead equals the one rendered on demand if it is stored
-- under everything the render depends on.
theorem lookup {Setting Output : Type} [DecidableEq Setting] (render : Setting → Output)
    (ahead : List Setting) (s : Setting) (o : Output)
    (hit : (ahead.map fun k => (k, render k)).lookup s = some o) : o = render s := by
  induction ahead with
  | nil => simp at hit
  | cons a l ih =>
    simp only [List.map_cons, List.lookup_cons] at hit
    split at hit
    · next h => rw [eq_of_beq h]; exact (Option.some.inj hit).symm
    · exact ih hit

-- Why ahead: an answer the GPU is only asked for after the edit cannot arrive
-- before one round trip, however fast it computes. One asked for at least a
-- round trip plus its work earlier is already there.
theorem askedAfter {edit asked trip work done : Nat} (after : edit ≤ asked)
    (arrives : asked + trip + work ≤ done) : edit + trip ≤ done := by omega

theorem askedBefore {edit asked trip work : Nat} (before : asked + trip + work ≤ edit) :
    max edit (asked + trip + work) = edit := by omega

/-
  Direct gain ahead. For a gain with level L the input is
  (gain / L) * cell + (1 / L) * room + sub. The three parts do not change.
-/

-- (exact) One transform of each part serves every gain, for any linear
-- transform (the calibration's, the render's and the peak search's).
theorem gainMix {K V W : Type} (add : V → V → V) (scale : K → V → V)
    (add' : W → W → W) (scale' : K → W → W) (transform : V → W)
    (additive : ∀ x y, transform (add x y) = add' (transform x) (transform y))
    (homogeneous : ∀ k x, transform (scale k x) = scale' k (transform x))
    (a b : K) (cell room sub : V) :
    transform (add (add (scale a cell) (scale b room)) sub) =
      add' (add' (scale' a (transform cell)) (scale' b (transform room))) (transform sub) := by
  rw [additive, additive, homogeneous, homogeneous]

-- Work for g gains when a transform costs t and mixing plus level m per gain.
theorem sharedWork (g t m : Nat) : t + g * m + (g - 1) * t = g * (t + m) ∨ g = 0 := by
  cases g with
  | zero => exact Or.inr rfl
  | succ g => left; simp only [Nat.add_sub_cancel, Nat.succ_mul, Nat.mul_add]; omega

-- The bound on late samples of a mix from the bounds of its parts.
theorem mixBound {a b x y z X Y Z : Int} (ha : 0 ≤ a) (hb : 0 ≤ b)
    (hx : -X ≤ x ∧ x ≤ X) (hy : -Y ≤ y ∧ y ≤ Y) (hz : -Z ≤ z ∧ z ≤ Z) :
    -(a * X + b * Y + Z) ≤ a * x + b * y + z ∧ a * x + b * y + z ≤ a * X + b * Y + Z := by
  have h₁ := Int.mul_le_mul_of_nonneg_left hx.1 ha
  have h₂ := Int.mul_le_mul_of_nonneg_left hx.2 ha
  have h₃ := Int.mul_le_mul_of_nonneg_left hy.1 hb
  have h₄ := Int.mul_le_mul_of_nonneg_left hy.2 hb
  rw [Int.mul_neg] at h₁ h₃
  omega

-- Taps against input that never exceeds `top`: at most top times their L1, so an
-- EQ that is one spike and a small rest is bounded far below its energy times
-- the input's. `rest` bounds the remaining taps (Cauchy-Schwarz).
theorem splitBound (pairs : List (Int × Int)) (top rest tail : Int)
    (small : ∀ p ∈ pairs, (p.1.natAbs : Int) ≤ top) (hr : (tail.natAbs : Int) ≤ rest) :
    (((pairs.map fun p => p.1 * p.2).sum + tail).natAbs : Int) ≤
      top * (pairs.map fun p => (p.2.natAbs : Int)).sum + rest := by
  induction pairs with
  | nil => simp; omega
  | cons p l ih =>
    have here := small p (List.mem_cons_self ..)
    have less := ih fun q hq => small q (List.mem_cons_of_mem _ hq)
    have one : ((p.1 * p.2).natAbs : Int) ≤ top * (p.2.natAbs : Int) := by
      rw [Int.natAbs_mul, Int.natCast_mul]
      exact Int.mul_le_mul_of_nonneg_right here (Int.natCast_nonneg _)
    simp only [List.map_cons, List.sum_cons, Int.mul_add]
    omega

end AshWarm
