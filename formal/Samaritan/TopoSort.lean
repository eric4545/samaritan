import Samaritan.Needs

/-!
# Stable topological sort and cycle detection (`src/lib/step-deps.ts`)

Two functions run Kahn's algorithm over `graph.needsByIndex`:

* `sortStepsByDependencies` keeps a ready set sorted ascending and takes its
  smallest index each time (a stable topological order), then appends the
  cyclic remainder in document order. `buildEffectiveRollback` reverses it.
* `detectCycleIndices` (behind `validate`'s `cycle` error) returns the nodes
  Kahn never removes.

A node enters the ready set once every one of its dependencies is placed, so
"the smallest ready index" is "the smallest unplaced index whose
dependencies are all placed". That is the model: `loop` places one such node
per round, `remainder` is what is never placed. The set Kahn removes does not
depend on the queue discipline, so `detectCycleIndices` (FIFO) reports the
same `remainder`; the vector test checks both against the TypeScript.

What is proved:

| Theorem | Graph | Statement |
|---|---|---|
| `sortSteps_perm` | well-formed | The sort returns every step exactly once. |
| `placed_topological` | any | In the placed part, every dependency comes before its dependent. |
| `cycle_reported` | any | Every step of a cycle (any set where each step needs another of the set) is reported: no false negative. |
| `reported_needs_reported` | well-formed | Every reported step needs another reported step: it is on a cycle or downstream of one. |
| `backward_no_cycle` | backward | A graph `validate` accepts (no forward/self ref) reports no cycle: no false positive. |
| `backward_identity` | backward | On such a graph the sort is document order, so `buildEffectiveRollback`'s sort is a no-op there, as its comment claims. |
-/

namespace Samaritan.TopoSort

open Samaritan.Needs (Graph Topo topo_snoc Backward)

/-- `graph.needsByIndex` resolved to step indices. -/
abbrev Deps := Graph

/-- Dependencies only name steps of the runbook (`buildStepDepGraph` only
produces indices of `steps`). -/
def WellFormed (deps : Deps) (n : Nat) : Prop := ∀ x d, x < n → d ∈ deps x → d < n

/-- Unplaced, and every dependency already placed. -/
def isReady (deps : Deps) (placed : List Nat) (m : Nat) : Bool :=
  !(placed.contains m) && (deps m).all (fun d => placed.contains d)

/-- The first `m ≥ start` (scanning `count` indices) with `p m`. -/
def findFrom (p : Nat → Bool) : Nat → Nat → Option Nat
  | _, 0 => none
  | m, c + 1 => if p m then some m else findFrom p (m + 1) c

/-- Place the smallest ready index, round after round. -/
def loop (deps : Deps) (n : Nat) : Nat → List Nat → List Nat
  | 0, placed => placed
  | f + 1, placed =>
    match findFrom (isReady deps placed) 0 n with
    | none => placed
    | some m => loop deps n f (placed ++ [m])

def placed (deps : Deps) (n : Nat) : List Nat := loop deps n n []

/-- The nodes never placed: `detectCycleIndices`. -/
def remainder (deps : Deps) (n : Nat) : List Nat :=
  (List.range n).filter (fun m => !(placed deps n).contains m)

/-- `sortStepsByDependencies`, as step indices. -/
def sortSteps (deps : Deps) (n : Nat) : List Nat := placed deps n ++ remainder deps n

/-- No `needs` dependency is ever on the "all satisfied" side: `Topo` with
nothing satisfied means every dependency comes first. -/
abbrev none : Nat → Bool := fun _ => false

/-! ## `findFrom` -/

theorem findFrom_some {p : Nat → Bool} :
    ∀ {m c k : Nat}, findFrom p m c = some k → p k = true ∧ m ≤ k ∧ k < m + c
  | _, 0, _, h => by simp [findFrom] at h
  | m, c + 1, k, h => by
    unfold findFrom at h
    by_cases hp : p m = true
    · simp [hp] at h; subst h; exact ⟨hp, Nat.le_refl _, by omega⟩
    · simp [hp] at h
      obtain ⟨h1, h2, h3⟩ := findFrom_some h
      exact ⟨h1, by omega, by omega⟩

theorem findFrom_none {p : Nat → Bool} :
    ∀ {m c : Nat}, findFrom p m c = Option.none → ∀ j, m ≤ j → j < m + c → p j = false
  | _, 0, _, j, h1, h2 => by omega
  | m, c + 1, h, j, h1, h2 => by
    unfold findFrom at h
    by_cases hp : p m = true
    · simp [hp] at h
    · simp [hp] at h
      by_cases hj : j = m
      · subst hj; simpa using hp
      · exact findFrom_none h j (by omega) (by omega)

theorem findFrom_none_of {p : Nat → Bool} :
    ∀ {m c : Nat}, (∀ j, m ≤ j → j < m + c → p j = false) → findFrom p m c = Option.none
  | _, 0, _ => rfl
  | m, c + 1, h => by
    unfold findFrom
    rw [h m (Nat.le_refl _) (by omega)]
    simp only [Bool.false_eq_true, if_false]
    exact findFrom_none_of (fun j h1 h2 => h j (by omega) (by omega))

theorem findFrom_first {p : Nat → Bool} {k : Nat} (hk : p k = true) :
    ∀ {m c : Nat}, (∀ j, m ≤ j → j < k → p j = false) → m ≤ k → k < m + c →
      findFrom p m c = some k
  | _, 0, _, h1, h2 => by omega
  | m, c + 1, hlt, h1, h2 => by
    unfold findFrom
    by_cases hm : m = k
    · subst hm; simp [hk]
    · rw [hlt m (Nat.le_refl _) (by omega)]
      simp only [Bool.false_eq_true, if_false]
      exact findFrom_first hk (fun j a b => hlt j (by omega) b) (by omega) (by omega)

theorem isReady_iff {deps : Deps} {placed : List Nat} {m : Nat} :
    isReady deps placed m = true ↔ m ∉ placed ∧ ∀ d, d ∈ deps m → d ∈ placed := by
  simp [isReady]

/-! ## The placed part: no duplicates, in range, topological (any graph) -/

def Good (deps : Deps) (n : Nat) (placed : List Nat) : Prop :=
  placed.Nodup ∧ (∀ x, x ∈ placed → x < n) ∧ Topo deps none placed

theorem good_snoc {deps : Deps} {n : Nat} {placed : List Nat} {m : Nat}
    (hg : Good deps n placed) (h : findFrom (isReady deps placed) 0 n = some m) :
    Good deps n (placed ++ [m]) := by
  obtain ⟨hr, _, hlt⟩ := findFrom_some h
  obtain ⟨hnot, hdeps⟩ := isReady_iff.mp hr
  obtain ⟨hnd, hin, ht⟩ := hg
  refine ⟨List.nodup_append.mpr ⟨hnd, by simp, ?_⟩, ?_, topo_snoc.mpr ⟨ht, fun y hy _ => hdeps y hy⟩⟩
  · intro a ha b hb hab; simp at hb; subst hb; subst hab; exact hnot ha
  · intro x hx
    rcases List.mem_append.mp hx with h | h
    · exact hin x h
    · simp at h; subst h; omega

theorem loop_good (deps : Deps) (n : Nat) :
    ∀ (f : Nat) (placed : List Nat), Good deps n placed → Good deps n (loop deps n f placed)
  | 0, _, h => h
  | f + 1, placed, h => by
    unfold loop
    split
    · exact h
    · next m hm => exact loop_good deps n f _ (good_snoc h hm)

theorem placed_good (deps : Deps) (n : Nat) : Good deps n (placed deps n) :=
  loop_good deps n n [] ⟨List.nodup_nil, by simp, trivial⟩

/-- Every dependency of a placed step is placed before it. -/
theorem placed_topological (deps : Deps) (n : Nat) (pre suf : List Nat) (x : Nat)
    (h : placed deps n = pre ++ x :: suf) (d : Nat) (hd : d ∈ deps x) : d ∈ pre :=
  (placed_good deps n).2.2.before pre x suf h d hd rfl

theorem mem_remainder {deps : Deps} {n x : Nat} :
    x ∈ remainder deps n ↔ x < n ∧ x ∉ placed deps n := by
  simp [remainder]

/-- The sort is a permutation of the steps. -/
theorem sortSteps_perm (deps : Deps) (n : Nat) :
    (sortSteps deps n).Nodup ∧ ∀ x, x ∈ sortSteps deps n ↔ x < n := by
  obtain ⟨hnd, hin, _⟩ := placed_good deps n
  refine ⟨List.nodup_append.mpr ⟨hnd, ?_, ?_⟩, ?_⟩
  · exact List.nodup_range.sublist (List.filter_sublist)
  · intro a ha b hb hab; subst hab; exact (mem_remainder.mp hb).2 ha
  · intro x
    simp only [sortSteps, List.mem_append, mem_remainder]
    constructor
    · rintro (h | ⟨h, _⟩)
      · exact hin x h
      · exact h
    · intro h
      by_cases hp : x ∈ placed deps n
      · exact Or.inl hp
      · exact Or.inr ⟨h, hp⟩

/-! ## Cycles are always reported (any graph) -/

/-- A set where every step needs another step of the set: a cycle, or several. -/
def SelfSupporting (deps : Deps) (S : Nat → Prop) : Prop :=
  ∀ x, S x → ∃ d, d ∈ deps x ∧ S d

theorem loop_avoids (deps : Deps) (n : Nat) (S : Nat → Prop) (hS : SelfSupporting deps S) :
    ∀ (f : Nat) (placed : List Nat), (∀ x, x ∈ placed → ¬ S x) →
      ∀ x, x ∈ loop deps n f placed → ¬ S x
  | 0, _, h => h
  | f + 1, placed, h => by
    unfold loop
    split
    · exact h
    · next m hm =>
      apply loop_avoids deps n S hS f
      intro x hx
      rcases List.mem_append.mp hx with hx | hx
      · exact h x hx
      · simp at hx; subst hx
        intro hSx
        obtain ⟨d, hd, hSd⟩ := hS x hSx
        obtain ⟨hr, _⟩ := findFrom_some hm
        exact h d ((isReady_iff.mp hr).2 d hd) hSd

/-- Every step of a cycle is reported by `detectCycleIndices`. -/
theorem cycle_reported (deps : Deps) (n : Nat) (S : Nat → Prop) (hS : SelfSupporting deps S)
    (x : Nat) (hx : S x) (hn : x < n) : x ∈ remainder deps n :=
  mem_remainder.mpr ⟨hn, fun hp => loop_avoids deps n S hS n [] (by simp) x hp hx⟩

/-! ## The loop runs to the end: when it stops, nothing is ready -/

theorem unplaced_shrinks {n m : Nat} {placed : List Nat}
    (hm : m < n) (hnot : m ∉ placed) :
    ((List.range n).filter (fun x => !(placed ++ [m]).contains x)).length <
      ((List.range n).filter (fun x => !placed.contains x)).length := by
  have heq : (List.range n).filter (fun x => !(placed ++ [m]).contains x) =
      ((List.range n).filter (fun x => !placed.contains x)).filter (fun x => x != m) := by
    rw [List.filter_filter]
    congr 1; funext x
    simp only [List.contains_append, Bool.not_or]
    rw [Bool.and_comm]
    cases hx : (x == m) <;> simp_all
  rw [heq, List.length_filter_lt_length_iff_exists]
  exact ⟨m, by simp [hm, hnot], by simp⟩

theorem loop_settles (deps : Deps) (n : Nat) :
    ∀ (f : Nat) (placed : List Nat), Good deps n placed →
      ((List.range n).filter (fun x => !placed.contains x)).length ≤ f →
      findFrom (isReady deps (loop deps n f placed)) 0 n = Option.none
  | 0, placed, _, hc => by
    simp only [loop]
    apply findFrom_none_of
    intro j _ hj
    have : j ∈ placed := by
      have h0 : (List.range n).filter (fun x => !placed.contains x) = [] :=
        List.eq_nil_of_length_eq_zero (Nat.le_zero.mp hc)
      apply Classical.byContradiction
      intro hnp
      have hmem : j ∈ (List.range n).filter (fun x => !placed.contains x) := by
        simp only [List.mem_filter, List.mem_range]
        exact ⟨by omega, by simpa using hnp⟩
      rw [h0] at hmem; simp at hmem
    simp [isReady, this]
  | f + 1, placed, hg, hc => by
    unfold loop
    split
    · next h => exact h
    · next m hm =>
      obtain ⟨hr, _, hlt⟩ := findFrom_some hm
      have hnot := (isReady_iff.mp hr).1
      exact loop_settles deps n f _ (good_snoc hg hm)
        (by have := unplaced_shrinks (by omega : m < n) hnot; omega)

/-- Every reported step needs a reported step: following its needs never
leaves the reported set, so (finitely many steps) the walk meets a cycle.
A step merely downstream of a cycle is reported too. -/
theorem reported_needs_reported (deps : Deps) (n : Nat) (hw : WellFormed deps n)
    (x : Nat) (hx : x ∈ remainder deps n) : ∃ d, d ∈ deps x ∧ d ∈ remainder deps n := by
  obtain ⟨hn, hnot⟩ := mem_remainder.mp hx
  have hset := loop_settles deps n n [] ⟨List.nodup_nil, by simp, trivial⟩
    (Nat.le_trans (List.length_filter_le _ _) (by simp))
  have hfalse := findFrom_none hset x (Nat.zero_le _) (by omega)
  have : ¬ ∀ d, d ∈ deps x → d ∈ placed deps n := by
    intro hall
    have := isReady_iff.mpr ⟨hnot, hall⟩
    simp [placed] at hfalse this
    rw [hfalse] at this; exact absurd this (by decide)
  have ⟨d, hd, hdn⟩ : ∃ d, d ∈ deps x ∧ d ∉ placed deps n := by
    apply Classical.byContradiction
    intro hne
    exact this (fun d hd => Classical.byContradiction (fun hp => hne ⟨d, hd, hp⟩))
  exact ⟨d, hd, mem_remainder.mpr ⟨hw x d hn hd, hdn⟩⟩

/-! ## Backward graphs: no cycle, document order -/

theorem loop_backward (deps : Deps) (n : Nat) (hb : Backward deps) :
    ∀ (f k : Nat), k ≤ n → n ≤ k + f → loop deps n f (List.range k) = List.range n
  | 0, k, h1, h2 => by
    have : k = n := by omega
    subst this; rfl
  | f + 1, k, h1, h2 => by
    unfold loop
    by_cases hk : k = n
    · subst hk
      rw [findFrom_none_of]
      intro j _ hj
      have hj' : j < k := by omega
      simp [isReady, hj']
    · have hready : findFrom (isReady deps (List.range k)) 0 n = some k := by
        apply findFrom_first
        · exact isReady_iff.mpr ⟨by simp, fun d hd => by simpa using hb k d hd⟩
        · intro j _ hj; simp [isReady, hj]
        · omega
        · omega
      rw [hready]
      simp only
      rw [← List.range_succ]
      exact loop_backward deps n hb f (k + 1) (by omega) (by omega)

theorem placed_backward (deps : Deps) (n : Nat) (hb : Backward deps) :
    placed deps n = List.range n :=
  loop_backward deps n hb n 0 (Nat.zero_le _) (by omega)

/-- A graph `validate` accepts has no reported cycle. -/
theorem backward_no_cycle (deps : Deps) (n : Nat) (hb : Backward deps) :
    remainder deps n = [] := by
  simp [remainder, placed_backward deps n hb]

/-- On a graph `validate` accepts, the stable sort keeps document order. -/
theorem backward_identity (deps : Deps) (n : Nat) (hb : Backward deps) :
    sortSteps deps n = List.range n := by
  simp [sortSteps, placed_backward deps n hb, backward_no_cycle deps n hb]

end Samaritan.TopoSort
