import Samaritan.TopoSort

/-!
# Operation-level rollback order (`src/lib/global-rollback.ts`)

`buildGlobalRollback(globalSteps, steps, {aggregate})` returns the explicit
`rollback.steps` followed, under `aggregate_step_rollbacks`, by every step's
own `rollback` entries: one group per (sub-)step in document order (a step,
then its sub-steps, recursively), then the GROUPS reversed and flattened.
`buildEffectiveRollback` first passes the steps through
`sortStepsByDependencies`.

The model tags every entry with where it came from, so the order can be
stated exactly:

* `top`: the top-level step it belongs to (its index),
* `pos`: the (sub-)step's position in that step's tree, in document order
  (`0` = the top-level step itself, its sub-steps after it),
* `k`: its index in that (sub-)step's own `rollback` list.

| Theorem | Statement |
|---|---|
| `explicit_first` | The explicit `rollback.steps` come first, as authored; without `aggregate` they are the whole plan. |
| `aggregate_order` | Later top-level steps are undone first; inside one step's tree a sub-step is undone before the step that contains it; one (sub-)step's own entries keep their authored order (restore, then verify the restore). |
| `mem_aggregate` | Nothing is dropped or invented: every entry of every (sub-)step appears. |
| `needs_undone_first` | On a graph `validate` accepts, if step `b` needs step `a`, every rollback entry of `b`'s tree runs before every entry of `a`'s tree. |
-/

namespace Samaritan.Rollback

/-- Where a rollback entry came from. -/
structure Tag where
  top : Nat
  pos : Nat
  k : Nat
  deriving DecidableEq, Repr

/-- A step: how many rollback entries it has, and its sub-steps. -/
inductive Tree where
  | node (count : Nat) (subs : List Tree)

mutual
  /-- Entry counts of a step and its sub-steps, in document order. -/
  def Tree.counts : Tree → List Nat
    | .node c subs => c :: Tree.countsList subs
  def Tree.countsList : List Tree → List Nat
    | [] => []
    | t :: ts => t.counts ++ Tree.countsList ts
end

/-- The entries of the (sub-)step at position `pos` of step `top`. -/
def groupAt (top pos c : Nat) : List Tag := (List.range c).map (fun k => ⟨top, pos, k⟩)

/-- The groups of one top-level step's tree, in document order. -/
def blockGroups (top : Nat) (cs : List Nat) : List (List Tag) :=
  (List.range cs.length).map (fun pos => groupAt top pos (cs.getD pos 0))

/-- The walk's groups over the steps in `order` (`walk(stepsToAggregate)`). -/
def groups (order : List Nat) (tree : Nat → Tree) : List (List Tag) :=
  order.flatMap (fun top => blockGroups top (tree top).counts)

/-- `groups.reverse()` flattened: the aggregated per-step rollbacks. -/
def aggregate (order : List Nat) (tree : Nat → Tree) : List Tag :=
  (groups order tree).reverse.flatten

def buildGlobalRollback (global : List Tag) (order : List Nat) (tree : Nat → Tree)
    (agg : Bool) : List Tag :=
  if agg then global ++ aggregate order tree else global

/-- `buildEffectiveRollback`: the steps sorted by `needs` first. -/
def buildEffectiveRollback (global : List Tag) (deps : TopoSort.Deps) (n : Nat)
    (tree : Nat → Tree) (agg : Bool) : List Tag :=
  buildGlobalRollback global (TopoSort.sortSteps deps n) tree agg

/-- "`x` is undone before `y`": a later step first, then a later sub-step of
the same step first, then one (sub-)step's entries in authored order. -/
def Before (x y : Tag) : Prop :=
  x.top > y.top ∨ (x.top = y.top ∧ (x.pos > y.pos ∨ (x.pos = y.pos ∧ x.k < y.k)))

theorem explicit_first (global : List Tag) (order : List Nat) (tree : Nat → Tree) (agg : Bool) :
    (∃ rest, buildGlobalRollback global order tree agg = global ++ rest) ∧
      buildGlobalRollback global order tree false = global := by
  refine ⟨?_, rfl⟩
  cases agg
  · exact ⟨[], by simp [buildGlobalRollback]⟩
  · exact ⟨aggregate order tree, rfl⟩

theorem mem_groupAt {top pos c : Nat} {x : Tag} :
    x ∈ groupAt top pos c ↔ x.top = top ∧ x.pos = pos ∧ x.k < c := by
  simp only [groupAt, List.mem_map, List.mem_range]
  constructor
  · rintro ⟨k, hk, rfl⟩; exact ⟨rfl, rfl, hk⟩
  · rintro ⟨h1, h2, h3⟩; exact ⟨x.k, h3, by cases x; simp_all⟩

theorem block_pairwise (top : Nat) (cs : List Nat) :
    (∀ l, l ∈ blockGroups top cs → List.Pairwise Before l) ∧
      List.Pairwise (fun l₁ l₂ => ∀ x, x ∈ l₂ → ∀ y, y ∈ l₁ → Before x y) (blockGroups top cs) := by
  constructor
  · intro l hl
    simp only [blockGroups, List.mem_map] at hl
    obtain ⟨pos, _, rfl⟩ := hl
    simp only [groupAt, List.pairwise_map]
    exact List.pairwise_lt_range.imp (fun h => Or.inr ⟨rfl, Or.inr ⟨rfl, h⟩⟩)
  · simp only [blockGroups, List.pairwise_map]
    refine List.pairwise_lt_range.imp ?_
    intro p₁ p₂ hp x hx y hy
    rw [mem_groupAt] at hx hy
    exact Or.inr ⟨by rw [hx.1, hy.1], Or.inl (by rw [hx.2.1, hy.2.1]; exact hp)⟩

/-- Later steps first, sub-steps before their step, entries as authored. -/
theorem aggregate_order (order : List Nat) (tree : Nat → Tree)
    (hord : List.Pairwise (· < ·) order) :
    List.Pairwise Before (aggregate order tree) := by
  unfold aggregate
  rw [List.pairwise_flatten]
  constructor
  · intro l hl
    rw [List.mem_reverse] at hl
    simp only [groups, List.mem_flatMap] at hl
    obtain ⟨top, _, hl⟩ := hl
    exact (block_pairwise top _).1 l hl
  · rw [List.pairwise_reverse]
    simp only [groups]
    rw [List.pairwise_flatMap]
    refine ⟨fun top _ => (block_pairwise top _).2, hord.imp ?_⟩
    intro a b hab l₁ hl₁ l₂ hl₂ x hx y hy
    simp only [blockGroups, List.mem_map] at hl₁ hl₂
    obtain ⟨_, _, rfl⟩ := hl₁
    obtain ⟨_, _, rfl⟩ := hl₂
    rw [mem_groupAt] at hx hy
    exact Or.inl (by rw [hx.1, hy.1]; exact hab)

/-- Every entry of every (sub-)step of a walked step is in the plan, and
nothing else. -/
theorem mem_aggregate (order : List Nat) (tree : Nat → Tree) (x : Tag) :
    x ∈ aggregate order tree ↔
      x.top ∈ order ∧ x.pos < (tree x.top).counts.length ∧
        x.k < (tree x.top).counts.getD x.pos 0 := by
  simp only [aggregate, List.mem_flatten, List.mem_reverse, groups, List.mem_flatMap,
    blockGroups, List.mem_map, List.mem_range]
  constructor
  · rintro ⟨l, ⟨top, htop, pos, hpos, rfl⟩, hx⟩
    rw [mem_groupAt] at hx
    obtain ⟨h1, h2, h3⟩ := hx
    subst h1; subst h2
    exact ⟨htop, hpos, h3⟩
  · rintro ⟨h1, h2, h3⟩
    exact ⟨_, ⟨x.top, h1, x.pos, h2, rfl⟩, mem_groupAt.mpr ⟨rfl, rfl, h3⟩⟩

theorem before_irrefl_top {x y : Tag} (h : Before x y) : y.top ≤ x.top := by
  rcases h with h | ⟨h, _⟩ <;> omega

/-- In a `Before`-ordered plan, an entry of a later step comes first. -/
theorem later_step_first {L : List Tag} (hL : List.Pairwise Before L)
    (pre suf : List Tag) (x y : Tag) (hsplit : L = pre ++ x :: suf) (hy : y ∈ L)
    (hgt : y.top > x.top) : y ∈ pre := by
  subst hsplit
  rw [List.pairwise_append, List.pairwise_cons] at hL
  rcases List.mem_append.mp hy with h | h
  · exact h
  · rcases List.mem_cons.mp h with h | h
    · subst h; omega
    · have := before_irrefl_top (hL.2.1.1 y h); omega

/-- With `needs` (on a graph `validate` accepts): if step `b` needs step `a`,
everything that undoes `b` (and its sub-steps) runs before anything that
undoes `a`. -/
theorem effective_eq (global : List Tag) (deps : TopoSort.Deps) (n : Nat) (tree : Nat → Tree) :
    buildEffectiveRollback global deps n tree true =
      global ++ aggregate (TopoSort.sortSteps deps n) tree := rfl

theorem needs_undone_first (deps : TopoSort.Deps) (n : Nat)
    (hb : Needs.Backward deps) (tree : Nat → Tree)
    (a b : Nat) (hab : a ∈ deps b) (x y : Tag) (hxa : x.top = a) (hyb : y.top = b)
    (pre suf : List Tag)
    (hsplit : aggregate (TopoSort.sortSteps deps n) tree = pre ++ x :: suf)
    (hy : y ∈ aggregate (TopoSort.sortSteps deps n) tree) : y ∈ pre := by
  have hsort := TopoSort.backward_identity deps n hb
  rw [hsort] at hsplit hy
  exact later_step_first (aggregate_order _ tree List.pairwise_lt_range) pre suf x y hsplit hy
    (by rw [hxa, hyb]; exact hb b a hab)

end Samaritan.Rollback
