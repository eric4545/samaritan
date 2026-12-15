/-!
# `needs` prerequisite walk (`prerequisitesToRun`, `src/lib/step-deps.ts`)

When the run loop reaches a step whose `needs` are not completed, it runs
the prerequisites first. `prerequisitesToRun(graph, index, isSatisfied)` is
a depth-first walk over `graph.needsListed` with a `seen` set that starts as
`{index}`:

```ts
const visit = (k) => {
  for (const dep of graph.needsListed[k] ?? []) {
    if (seen.has(dep)) continue
    seen.add(dep)
    if (isSatisfied(dep)) continue
    visit(dep)
    order.push(dep)
  }
}
```

The model below is that loop, written as a `foldl` over the dependency list
with an explicit fuel bound for the recursion (`visit (f+1)` recurses with
`visit f`). The TypeScript terminates because `seen` grows; every proof
about termination-independent facts holds for any fuel, and the facts that
need the recursion to finish assume `fuel > index` on a backward graph
(every dependency at a lower index), which `validate` guarantees: a
forward reference or a cycle is an error.

What is proved, for `prerequisitesToRun g sat n i`:

| Theorem | Graph | Statement |
|---|---|---|
| `nodup` | any | No step runs twice (run-once). |
| `unsatisfied` | any | Only unsatisfied steps run (a completed need is never re-run). |
| `not_self` | any | The step itself is never its own prerequisite. |
| `sound` | any | Every step that runs is reachable from `i` through unsatisfied needs: nothing extra runs, and nothing behind a satisfied need is looked at. |
| `topological` | backward | Every unsatisfied need of a step that runs, runs before it. |
| `complete` | backward | Every step reachable from `i` through unsatisfied needs runs. |
-/

namespace Samaritan.Needs

/-- `graph.needsListed`: the dependencies of each step, in listed order. -/
abbrev Graph := Nat → List Nat

/-- `isSatisfied` (the run loop passes "completed in this run"). -/
abbrev Sat := Nat → Bool

/-- The walk's state: the `seen` set and the `order` result. -/
structure St where
  seen : List Nat
  order : List Nat

/-- One iteration of the `for` loop, given the recursive `visit`. -/
def step (g : Graph) (sat : Sat) (rec : List Nat → St → St) (st : St) (d : Nat) : St :=
  if d ∈ st.seen then st
  else if sat d then { st with seen := d :: st.seen }
  else
    let st' := rec (g d) { st with seen := d :: st.seen }
    { st' with order := st'.order ++ [d] }

/-- `visit` over a dependency list, with fuel for the recursion depth. -/
def visit (g : Graph) (sat : Sat) : Nat → List Nat → St → St
  | 0, _, st => st
  | f + 1, ds, st => ds.foldl (step g sat (visit g sat f)) st

/-- `prerequisitesToRun(graph, i, sat)` for a runbook of `n` steps. -/
def prerequisitesToRun (g : Graph) (sat : Sat) (n i : Nat) : List Nat :=
  (visit g sat (n + 1) (g i) ⟨[i], []⟩).order

/-! ## The walk only grows its state -/

/-- `st'` is `st` after some steps of the walk: `seen` grew, `order` got a
suffix `new` of fresh, unsatisfied, now-seen steps, and every newly seen
step either ran or is satisfied. -/
def Grows (sat : Sat) (st st' : St) : Prop :=
  (∀ x, x ∈ st.seen → x ∈ st'.seen) ∧
  ∃ new, st'.order = st.order ++ new ∧ new.Nodup ∧
    (∀ x, x ∈ new → x ∉ st.seen ∧ x ∈ st'.seen ∧ sat x = false) ∧
    (∀ x, x ∈ st'.seen → x ∈ st.seen ∨ x ∈ new ∨ sat x = true)

theorem Grows.refl (sat : Sat) (st : St) : Grows sat st st :=
  ⟨fun _ h => h, [], by simp, List.nodup_nil, by simp, fun _ h => Or.inl h⟩

theorem Grows.trans {sat : Sat} {a b c : St} (h₁ : Grows sat a b) (h₂ : Grows sat b c) :
    Grows sat a c := by
  obtain ⟨s₁, n₁, o₁, d₁, f₁, r₁⟩ := h₁
  obtain ⟨s₂, n₂, o₂, d₂, f₂, r₂⟩ := h₂
  refine ⟨fun x h => s₂ x (s₁ x h), n₁ ++ n₂, by simp [o₂, o₁], ?_, ?_, ?_⟩
  · refine List.nodup_append.mpr ⟨d₁, d₂, ?_⟩
    intro x hx y hy hxy
    subst hxy
    exact (f₂ x hy).1 (f₁ x hx).2.1
  · intro x hx
    rcases List.mem_append.mp hx with hx | hx
    · exact ⟨(f₁ x hx).1, s₂ x (f₁ x hx).2.1, (f₁ x hx).2.2⟩
    · exact ⟨fun h => (f₂ x hx).1 (s₁ x h), (f₂ x hx).2.1, (f₂ x hx).2.2⟩
  · intro x hx
    rcases r₂ x hx with h | h | h
    · rcases r₁ x h with h' | h' | h'
      · exact Or.inl h'
      · exact Or.inr (Or.inl (List.mem_append_left _ h'))
      · exact Or.inr (Or.inr h')
    · exact Or.inr (Or.inl (List.mem_append_right _ h))
    · exact Or.inr (Or.inr h)

theorem step_grows {g : Graph} {sat : Sat} {rec : List Nat → St → St}
    (hrec : ∀ ds st, Grows sat st (rec ds st)) (st : St) (d : Nat) :
    Grows sat st (step g sat rec st d) := by
  unfold step
  by_cases hs : d ∈ st.seen
  · simp only [hs, if_true]; exact Grows.refl sat st
  · simp only [hs, if_false]
    by_cases hd : sat d = true
    · simp only [hd, if_true]
      refine ⟨fun x h => List.mem_cons_of_mem _ h, [], by simp, List.nodup_nil, by simp, ?_⟩
      intro x hx
      rcases List.mem_cons.mp hx with h | h
      · subst h; exact Or.inr (Or.inr hd)
      · exact Or.inl h
    · simp only [hd, if_false, Bool.false_eq_true]
      have hd' : sat d = false := by simpa using hd
      obtain ⟨s₁, n₁, o₁, d₁, f₁, r₁⟩ := hrec (g d) { st with seen := d :: st.seen }
      refine ⟨fun x h => s₁ x (List.mem_cons_of_mem _ h), n₁ ++ [d], ?_, ?_, ?_, ?_⟩
      · simp [o₁]
      · refine List.nodup_append.mpr ⟨d₁, by simp, ?_⟩
        intro x hx y hy hxy
        simp at hy; subst hy; subst hxy
        exact (f₁ x hx).1 (List.mem_cons_self ..)
      · intro x hx
        rcases List.mem_append.mp hx with hx | hx
        · exact ⟨fun h => (f₁ x hx).1 (List.mem_cons_of_mem _ h), (f₁ x hx).2.1, (f₁ x hx).2.2⟩
        · simp at hx; subst hx
          exact ⟨hs, s₁ x (List.mem_cons_self ..), hd'⟩
      · intro x hx
        rcases r₁ x hx with h | h | h
        · rcases List.mem_cons.mp h with h | h
          · subst h; exact Or.inr (Or.inl (by simp))
          · exact Or.inl h
        · exact Or.inr (Or.inl (List.mem_append_left _ h))
        · exact Or.inr (Or.inr h)

theorem foldl_grows {g : Graph} {sat : Sat} {rec : List Nat → St → St}
    (hrec : ∀ ds st, Grows sat st (rec ds st)) :
    ∀ (ds : List Nat) (st : St), Grows sat st (ds.foldl (step g sat rec) st)
  | [], st => Grows.refl sat st
  | d :: ds, st => (step_grows hrec st d).trans (foldl_grows hrec ds _)

theorem visit_grows (g : Graph) (sat : Sat) :
    ∀ (f : Nat) (ds : List Nat) (st : St), Grows sat st (visit g sat f ds st)
  | 0, _, st => Grows.refl sat st
  | f + 1, ds, st => foldl_grows (visit_grows g sat f) ds st

/-! ## Run-once, unsatisfied only, never the step itself (any graph) -/

theorem prereq_new (g : Graph) (sat : Sat) (n i : Nat) :
    ∃ new, prerequisitesToRun g sat n i = new ∧ new.Nodup ∧
      ∀ x, x ∈ new → x ≠ i ∧ sat x = false := by
  obtain ⟨_, new, o, d, f, _⟩ := visit_grows g sat (n + 1) (g i) ⟨[i], []⟩
  refine ⟨new, by simpa [prerequisitesToRun] using o, d, fun x hx => ?_⟩
  exact ⟨fun h => (f x hx).1 (by simp [h]), (f x hx).2.2⟩

/-- No prerequisite is run twice. -/
theorem nodup (g : Graph) (sat : Sat) (n i : Nat) :
    (prerequisitesToRun g sat n i).Nodup := by
  obtain ⟨new, h, d, _⟩ := prereq_new g sat n i
  rw [h]; exact d

/-- A satisfied (completed) need is never run again. -/
theorem unsatisfied (g : Graph) (sat : Sat) (n i x : Nat)
    (hx : x ∈ prerequisitesToRun g sat n i) : sat x = false := by
  obtain ⟨new, h, _, f⟩ := prereq_new g sat n i
  rw [h] at hx; exact (f x hx).2

/-- A step is never its own prerequisite. -/
theorem not_self (g : Graph) (sat : Sat) (n i : Nat) :
    i ∉ prerequisitesToRun g sat n i := by
  obtain ⟨new, h, _, f⟩ := prereq_new g sat n i
  rw [h]; intro hi; exact (f i hi).1 rfl

/-! ## Soundness: only what `i` needs, through unsatisfied steps (any graph) -/

/-- `x` is reachable from `i` along `needs` edges through unsatisfied steps. -/
inductive Reach (g : Graph) (sat : Sat) (i : Nat) : Nat → Prop
  | direct {x} : x ∈ g i → sat x = false → Reach g sat i x
  | step {y x} : Reach g sat i y → x ∈ g y → sat x = false → Reach g sat i x

theorem visit_sound (g : Graph) (sat : Sat) (R : Nat → Prop)
    (hR : ∀ p, R p → ∀ y, y ∈ g p → sat y = false → R y) :
    ∀ (f : Nat) (ds : List Nat) (st : St), (∀ y, y ∈ ds → sat y = false → R y) →
      ∀ x, x ∈ (visit g sat f ds st).order → x ∈ st.order ∨ R x
  | 0, _, _, _ => fun _ h => Or.inl h
  | f + 1, ds, st, hds => by
    simp only [visit]
    induction ds generalizing st with
    | nil => exact fun _ h => Or.inl h
    | cons d ds ih =>
      intro x hx
      simp only [List.foldl_cons] at hx
      have hds' : ∀ y, y ∈ ds → sat y = false → R y :=
        fun y hy => hds y (List.mem_cons_of_mem _ hy)
      rcases ih _ hds' x hx with h | h
      · unfold step at h
        by_cases hs : d ∈ st.seen
        · simp only [hs, if_true] at h; exact Or.inl h
        · simp only [hs, if_false] at h
          by_cases hd : sat d = true
          · simp only [hd, if_true] at h; exact Or.inl h
          · simp only [hd, if_false, Bool.false_eq_true] at h
            have hd' : sat d = false := by simpa using hd
            have Rd : R d := hds d (List.mem_cons_self ..) hd'
            rcases List.mem_append.mp h with h | h
            · rcases visit_sound g sat R hR f (g d) { st with seen := d :: st.seen } (hR d Rd) x h
                with h' | h'
              · exact Or.inl h'
              · exact Or.inr h'
            · simp at h; subst h; exact Or.inr Rd
      · exact Or.inr h

/-- Every prerequisite that runs is something `i` needs, directly or through
other unsatisfied prerequisites. -/
theorem sound (g : Graph) (sat : Sat) (n i x : Nat)
    (hx : x ∈ prerequisitesToRun g sat n i) : Reach g sat i x := by
  have := visit_sound g sat (Reach g sat i) (fun _ hp _ hy hs => Reach.step hp hy hs)
    (n + 1) (g i) ⟨[i], []⟩ (fun _ hy hs => Reach.direct hy hs) x hx
  simpa using this

/-! ## Order and completeness (backward graph: what `validate` accepts) -/

/-- Every dependency is at a lower index: no forward reference, no self
reference, hence no cycle. `validate` reports anything else as an error. -/
def Backward (g : Graph) : Prop := ∀ p y, y ∈ g p → y < p

/-- Topological order, stated on the reversed list (newest first). -/
def TopoRev (g : Graph) (sat : Sat) : List Nat → Prop
  | [] => True
  | x :: rest => TopoRev g sat rest ∧ ∀ y, y ∈ g x → sat y = false → y ∈ rest

/-- `L` runs every unsatisfied need of each of its steps before that step. -/
def Topo (g : Graph) (sat : Sat) (L : List Nat) : Prop := TopoRev g sat L.reverse

theorem topo_snoc {g : Graph} {sat : Sat} {L : List Nat} {x : Nat} :
    Topo g sat (L ++ [x]) ↔ Topo g sat L ∧ ∀ y, y ∈ g x → sat y = false → y ∈ L := by
  simp [Topo, TopoRev]

theorem topoRev_closed {g : Graph} {sat : Sat} :
    ∀ {L : List Nat}, TopoRev g sat L → ∀ x, x ∈ L → ∀ y, y ∈ g x → sat y = false → y ∈ L
  | [], _, _, h, _, _, _ => absurd h (List.not_mem_nil)
  | z :: rest, ⟨ht, hz⟩, x, hx, y, hy, hs => by
    rcases List.mem_cons.mp hx with h | h
    · subst h; exact List.mem_cons_of_mem _ (hz y hy hs)
    · exact List.mem_cons_of_mem _ (topoRev_closed ht x h y hy hs)

/-- A topological list is closed under unsatisfied needs. -/
theorem Topo.closed {g : Graph} {sat : Sat} {L : List Nat} (h : Topo g sat L)
    (x : Nat) (hx : x ∈ L) (y : Nat) (hy : y ∈ g x) (hs : sat y = false) : y ∈ L := by
  have := topoRev_closed h x (List.mem_reverse.mpr hx) y hy hs
  exact List.mem_reverse.mp this

/-- The `pre ++ x :: suf` reading of `Topo`: a need comes strictly earlier. -/
theorem Topo.before {g : Graph} {sat : Sat} :
    ∀ {L : List Nat}, Topo g sat L →
      ∀ pre x suf, L = pre ++ x :: suf → ∀ y, y ∈ g x → sat y = false → y ∈ pre := by
  intro L hL pre x suf hsplit y hy hs
  subst hsplit
  have h1 : Topo g sat (pre ++ [x] ++ suf) := by simpa using hL
  -- drop the suffix
  have hdrop : ∀ (B A : List Nat), Topo g sat (A ++ B) → Topo g sat A := by
    intro B
    induction B with
    | nil => simp
    | cons b B ih =>
      intro A h
      have h' : Topo g sat ((A ++ [b]) ++ B) := by simpa using h
      exact (topo_snoc.mp (ih _ h')).1
  exact (topo_snoc.mp (hdrop _ _ h1)).2 y hy hs

/-- Every step already `seen` has run, is satisfied, or is still on the walk's
stack (at or above the bound `b`). -/
def Inv (sat : Sat) (b : Nat) (st : St) : Prop :=
  ∀ x, x ∈ st.seen → x ∈ st.order ∨ sat x = true ∨ b ≤ x

theorem Inv.of_grows {sat : Sat} {b : Nat} {st st' : St} (hi : Inv sat b st)
    (hg : Grows sat st st') : Inv sat b st' := by
  obtain ⟨_, new, o, _, _, r⟩ := hg
  intro x hx
  rcases r x hx with h | h | h
  · rcases hi x h with h' | h' | h'
    · exact Or.inl (by rw [o]; exact List.mem_append_left _ h')
    · exact Or.inr (Or.inl h')
    · exact Or.inr (Or.inr h')
  · exact Or.inl (by rw [o]; exact List.mem_append_right _ h)
  · exact Or.inr (Or.inl h)

theorem grows_order {sat : Sat} {st st' : St} (hg : Grows sat st st') :
    ∀ x, x ∈ st.order → x ∈ st'.order := by
  obtain ⟨_, new, o, _⟩ := hg
  intro x hx; rw [o]; exact List.mem_append_left _ hx

theorem visit_complete (g : Graph) (sat : Sat) (hb : Backward g) :
    ∀ (f : Nat) (ds : List Nat) (st : St) (b : Nat),
      (∀ y, y ∈ ds → y < f) → (∀ y, y ∈ ds → y < b) → Inv sat b st → Topo g sat st.order →
      Topo g sat (visit g sat f ds st).order ∧
        ∀ y, y ∈ ds → y ∈ (visit g sat f ds st).order ∨ sat y = true
  | 0, [], st, _, _, _, _, ht => ⟨ht, by simp⟩
  | 0, d :: _, _, _, hf, _, _, _ => absurd (hf d (List.mem_cons_self ..)) (Nat.not_lt_zero _)
  | f + 1, ds, st, b, hf, hbnd, hi, ht => by
    simp only [visit]
    induction ds generalizing st with
    | nil => exact ⟨ht, by simp⟩
    | cons d ds ih =>
      simp only [List.foldl_cons]
      have hf' : ∀ y, y ∈ ds → y < f + 1 := fun y hy => hf y (List.mem_cons_of_mem _ hy)
      have hb' : ∀ y, y ∈ ds → y < b := fun y hy => hbnd y (List.mem_cons_of_mem _ hy)
      have hdf : d < f + 1 := hf d (List.mem_cons_self ..)
      have hdb : d < b := hbnd d (List.mem_cons_self ..)
      -- the state after `d`
      let st₁ := step g sat (visit g sat f) st d
      have hg₁ : Grows sat st st₁ := step_grows (visit_grows g sat f) st d
      have hi₁ : Inv sat b st₁ := hi.of_grows hg₁
      -- after `d`: `d` has run or is satisfied, and the order is still topological
      have hd₁ : (d ∈ st₁.order ∨ sat d = true) ∧ Topo g sat st₁.order := by
        show (d ∈ (step g sat (visit g sat f) st d).order ∨ sat d = true) ∧
          Topo g sat (step g sat (visit g sat f) st d).order
        unfold step
        by_cases hs : d ∈ st.seen
        · simp only [hs, if_true]
          refine ⟨?_, ht⟩
          rcases hi d hs with h | h | h
          · exact Or.inl h
          · exact Or.inr h
          · exact absurd hdb (Nat.not_lt.mpr h)
        · simp only [hs, if_false]
          by_cases hd : sat d = true
          · simp only [hd, if_true]; exact ⟨Or.inr (by simp), ht⟩
          · simp only [hd, if_false, Bool.false_eq_true]
            let s₀ : St := { st with seen := d :: st.seen }
            have hi₀ : Inv sat d s₀ := by
              intro x hx
              rcases List.mem_cons.mp hx with h | h
              · subst h; exact Or.inr (Or.inr (Nat.le_refl _))
              · rcases hi x h with h' | h' | h'
                · exact Or.inl h'
                · exact Or.inr (Or.inl h')
                · exact Or.inr (Or.inr (Nat.le_of_lt (Nat.lt_of_lt_of_le hdb h')))
            have hrec := visit_complete g sat hb f (g d) s₀ d
              (fun y hy => Nat.lt_of_lt_of_le (hb d y hy) (Nat.le_of_lt_succ hdf))
              (fun y hy => hb d y hy) hi₀ ht
            refine ⟨Or.inl (by simp), topo_snoc.mpr ⟨hrec.1, ?_⟩⟩
            intro y hy hsy
            rcases hrec.2 y hy with h | h
            · exact h
            · rw [h] at hsy; exact absurd hsy (by decide)
      obtain ⟨ht₂, hall⟩ := ih st₁ hf' hb' hi₁ hd₁.2
      refine ⟨ht₂, ?_⟩
      intro y hy
      rcases List.mem_cons.mp hy with h | h
      · subst h
        rcases hd₁.1 with h | h
        · exact Or.inl (grows_order (foldl_grows (visit_grows g sat f) ds st₁) y h)
        · exact Or.inr h
      · exact hall y h

theorem prereq_topo_and_direct (g : Graph) (sat : Sat) (hb : Backward g) (n i : Nat)
    (hi : i ≤ n) :
    Topo g sat (prerequisitesToRun g sat n i) ∧
      ∀ y, y ∈ g i → sat y = false → y ∈ prerequisitesToRun g sat n i := by
  have inv0 : Inv sat i ⟨[i], []⟩ := by
    intro x hx; simp at hx; subst hx; exact Or.inr (Or.inr (Nat.le_refl _))
  have h := visit_complete g sat hb (n + 1) (g i) ⟨[i], []⟩ i
    (fun y hy => Nat.lt_of_lt_of_le (hb i y hy) (Nat.le_succ_of_le hi))
    (fun y hy => hb i y hy) inv0 trivial
  refine ⟨h.1, fun y hy hs => ?_⟩
  rcases h.2 y hy with h' | h'
  · exact h'
  · rw [h'] at hs; exact absurd hs (by decide)

/-- On a graph `validate` accepts, every unsatisfied need of a prerequisite
runs before that prerequisite (`pre` is everything run before `x`). -/
theorem topological (g : Graph) (sat : Sat) (hb : Backward g) (n i : Nat) (hi : i ≤ n)
    (pre suf : List Nat) (x : Nat)
    (hsplit : prerequisitesToRun g sat n i = pre ++ x :: suf)
    (y : Nat) (hy : y ∈ g x) (hs : sat y = false) : y ∈ pre :=
  (prereq_topo_and_direct g sat hb n i hi).1.before pre x suf hsplit y hy hs

/-- On a graph `validate` accepts, everything `i` needs through unsatisfied
steps is run. With `sound`, the result is exactly that set. -/
theorem complete (g : Graph) (sat : Sat) (hb : Backward g) (n i : Nat) (hi : i ≤ n)
    (x : Nat) (hx : Reach g sat i x) : x ∈ prerequisitesToRun g sat n i := by
  have ⟨ht, hd⟩ := prereq_topo_and_direct g sat hb n i hi
  induction hx with
  | direct hy hs => exact hd _ hy hs
  | step _ hy hs ih => exact ht.closed _ ih _ hy hs

end Samaritan.Needs
