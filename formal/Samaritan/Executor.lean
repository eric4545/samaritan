/-!
# Executor step counters (`OperationExecutor`, `src/lib/executor.ts`)

The run keeps `completedSteps`, `failedSteps`, `skippedSteps` and
`waitingSteps` next to the per-step statuses. `sessions` shows progress from
them and `report.md`'s `Steps completed: N/M` from the folded events, so the
counters must always equal the number of steps (not left out by `when:`)
with that status.

Every transition is modelled as `recount k v`: lower the counter of the
step's OLD status, set the status, raise the counter of the NEW status
(neither for a step `excludeSteps` left out). `goToStep`, `revisitStep`,
`jumpToStep` and `resumeFromIndex` already worked that way. `skipStep` and
`executeStepManually` only raised the new counter, so a step skipped or
completed twice (its old status already counted) was counted twice; the
vector test caught it and both now lower the old counter first.

| Theorem | Statement |
|---|---|
| `recount_inv` | One status change keeps every counter equal to its tally. |
| `skip_inv`, `complete_inv`, `fail_inv`, `wait_inv`, `goTo_inv`, `revisit_inv`, `returnTo_inv`, `jump_inv` | Every navigation keeps the counters exact. |
| `init_inv`, `resume_inv` | A fresh run, and a run rebuilt by `resume`, start exact. |
| `progress_le_total` | completed + failed + skipped + waiting ≤ `totalSteps`: progress never passes 100 %. |
-/

namespace Samaritan.Executor

inductive Status where
  | pending | running | completed | failed | skipped | waiting | cancelled
  deriving DecidableEq, Repr

/-- The statuses with a counter. -/
def counted : Status → Bool
  | .completed | .failed | .skipped | .waiting => true
  | _ => false

structure Exec where
  n : Nat
  status : Nat → Status
  excl : Nat → Bool
  cnt : Status → Nat
  current : Nat

/-- How many steps in the run (not excluded) have status `w`. -/
def tally (e : Exec) (w : Status) : Nat :=
  (List.range e.n).countP (fun j => !e.excl j && e.status j == w)

/-- Every counter equals its tally. -/
def Inv (e : Exec) : Prop := ∀ w, counted w = true → e.cnt w = tally e w

def bump (cnt : Status → Nat) (w : Status) (f : Nat → Nat) : Status → Nat :=
  fun v => if v = w then f (cnt v) else cnt v

/-- `uncount(k)`, set the status, count the new one (`excluded` never counts). -/
def recount (e : Exec) (k : Nat) (v : Status) : Exec :=
  let old := e.status k
  let c₁ := if !e.excl k && counted old then bump e.cnt old (· - 1) else e.cnt
  let c₂ := if !e.excl k && counted v then bump c₁ v (· + 1) else c₁
  { e with status := fun j => if j = k then v else e.status j, cnt := c₂ }

/-! ## The executor's methods -/

/-- A fresh executor after `excludeSteps`: every step pending, counters 0. -/
def init (n : Nat) (excl : Nat → Bool) : Exec :=
  ⟨n, fun _ => .pending, excl, fun _ => 0, 0⟩

/-- `totalSteps` after `excludeSteps`. -/
def totalSteps (e : Exec) : Nat := (List.range e.n).countP (fun j => !e.excl j)

def skipStep (e : Exec) (k : Nat) : Exec :=
  if k < e.n then { recount e k .skipped with current := k + 1 } else e

/-- `executeStepManually` whose step completed. -/
def completeStep (e : Exec) (k : Nat) : Exec :=
  if k < e.n then { recount e k .completed with current := k + 1 } else e

def failStep (e : Exec) (k : Nat) : Exec := if k < e.n then recount e k .failed else e

def waitStep (e : Exec) (k : Nat) : Exec := if k < e.n then recount e k .waiting else e

def goToStep (e : Exec) (k : Nat) : Exec :=
  if k < e.n then
    { (List.range' k (e.n - k)).foldl (fun e j => recount e j .pending) e with current := k }
  else e

def revisitStep (e : Exec) (k : Nat) : Exec :=
  if k < e.n then { recount e k .pending with current := k } else e

def returnToStep (e : Exec) (k : Nat) : Exec :=
  if k < e.n then { e with current := k } else e

def jumpToStep (e : Exec) (t : Nat) : Exec :=
  if t < e.n then
    { (List.range' e.current (t - e.current)).foldl
        (fun e j => if e.status j = .pending then recount e j .skipped else e) e
      with current := t }
  else e

/-- `resumeFromIndex(stepIndex, recordedStatus, {recordedUpTo, pending})` on a
fresh executor. `recorded j = none` is "no record". -/
def resumeFromIndex (e : Exec) (stepIndex : Nat) (recorded : Nat → Option Status)
    (upTo : Nat) (reopened : List Nat) : Exec :=
  let upTo := max stepIndex upTo
  { (List.range (min upTo e.n)).foldl
      (fun e i =>
        if e.excl i then recount e i .skipped
        else if i = stepIndex ∨ i ∈ reopened then e
        else match recorded i with
          | none => if i ≥ stepIndex then e else recount e i .completed
          | some s => recount e i s) e
    with current := stepIndex }

/-! ## Counting lemma -/

theorem countP_update {p q : Nat → Bool} {k : Nat} (hpq : ∀ j, j ≠ k → q j = p j) :
    ∀ (l : List Nat), l.Nodup →
      l.countP q + (if k ∈ l ∧ p k = true then 1 else 0) =
        l.countP p + (if k ∈ l ∧ q k = true then 1 else 0)
  | [], _ => by simp
  | a :: l, hnd => by
    have ⟨ha, hl⟩ := List.nodup_cons.mp hnd
    have ih := countP_update hpq l hl
    simp only [List.countP_cons, List.mem_cons]
    by_cases hak : a = k
    · subst hak
      have hsame : l.countP q = l.countP p := by
        apply List.countP_congr
        intro x hx
        rw [hpq x (fun h => ha (h ▸ hx))]
      simp only [true_or, true_and]
      rw [hsame]
      cases p a <;> cases q a <;> simp <;> omega
    · rw [hpq a hak]
      have hk : (k = a ∨ k ∈ l) ↔ k ∈ l := ⟨fun h => h.resolve_left (fun h' => hak h'.symm), Or.inr⟩
      simp only [hk]
      omega

/-! ## One status change keeps the counters exact -/

theorem recount_n (e : Exec) (k : Nat) (v : Status) : (recount e k v).n = e.n := rfl

-- `hcv` is needed in some branches of each `<;>` and not others.
set_option linter.unusedSimpArgs false in
theorem recount_cnt (e : Exec) (k : Nat) (v w : Status) (hw : counted w = true)
    (hpos : (e.excl k = false ∧ e.status k = w) → 1 ≤ e.cnt w) :
    (recount e k v).cnt w + (if e.excl k = false ∧ e.status k = w then 1 else 0) =
      e.cnt w + (if e.excl k = false ∧ v = w then 1 else 0) := by
  unfold recount bump
  by_cases hx : e.excl k = false
  · by_cases ho : e.status k = w
    · subst ho
      have hp := hpos ⟨hx, rfl⟩
      by_cases hv : v = e.status k
      · subst hv; simp [hx, hw]; omega
      · have hv' : e.status k ≠ v := Ne.symm hv
        cases hcv : counted v <;> simp [hx, hw, hv, hv', hcv] <;> omega
    · have ho' : w ≠ e.status k := Ne.symm ho
      by_cases hv : v = w
      · subst hv
        cases hco : counted (e.status k) <;> simp [hx, hw, ho, ho', hco]
      · have hv' : w ≠ v := Ne.symm hv
        cases hco : counted (e.status k) <;> cases hcv : counted v <;>
          simp [hx, ho, ho', hv, hv', hco, hcv]
  · have hx' : e.excl k = true := by simpa using hx
    simp [hx']

theorem recount_inv (e : Exec) (k : Nat) (v : Status) (hk : k < e.n) (h : Inv e) :
    Inv (recount e k v) := by
  intro w hw
  have hu := countP_update (p := fun j => !e.excl j && e.status j == w)
    (q := fun j => !e.excl j && (if j = k then v else e.status j) == w) (k := k)
    (fun j hj => by simp [hj]) (List.range e.n) List.nodup_range
  have hkr : k ∈ List.range e.n := List.mem_range.mpr hk
  have hc := h w hw
  unfold tally at hc
  have hpos : (e.excl k = false ∧ e.status k = w) → 1 ≤ e.cnt w := by
    intro ⟨hx, ho⟩
    rw [hc]
    exact List.countP_pos_iff.mpr ⟨k, hkr, by simp [hx, ho]⟩
  have hr := recount_cnt e k v w hw hpos
  show (recount e k v).cnt w = (List.range e.n).countP
      (fun j => !e.excl j && (if j = k then v else e.status j) == w)
  simp only [hkr, true_and, if_true, Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq] at hu
  omega

/-! ## Every executor method keeps the counters exact -/

theorem init_inv (n : Nat) (excl : Nat → Bool) : Inv (init n excl) := by
  intro w hw
  simp only [init, tally]
  symm
  rw [List.countP_eq_zero]
  intro j _
  cases w <;> simp_all [counted]

theorem skip_inv (e : Exec) (k : Nat) (h : Inv e) : Inv (skipStep e k) := by
  unfold skipStep; split
  · next hk => exact recount_inv e k _ hk h
  · exact h

theorem complete_inv (e : Exec) (k : Nat) (h : Inv e) : Inv (completeStep e k) := by
  unfold completeStep; split
  · next hk => exact recount_inv e k _ hk h
  · exact h

theorem fail_inv (e : Exec) (k : Nat) (h : Inv e) : Inv (failStep e k) := by
  unfold failStep; split
  · next hk => exact recount_inv e k _ hk h
  · exact h

theorem wait_inv (e : Exec) (k : Nat) (h : Inv e) : Inv (waitStep e k) := by
  unfold waitStep; split
  · next hk => exact recount_inv e k _ hk h
  · exact h

theorem revisit_inv (e : Exec) (k : Nat) (h : Inv e) : Inv (revisitStep e k) := by
  unfold revisitStep; split
  · next hk => exact recount_inv e k _ hk h
  · exact h

theorem returnTo_inv (e : Exec) (k : Nat) (h : Inv e) : Inv (returnToStep e k) := by
  unfold returnToStep; split
  · exact h
  · exact h

/-- A fold of in-range status changes keeps the counters exact. -/
theorem foldl_inv (f : Exec → Nat → Exec)
    (hf : ∀ e j, j < e.n → Inv e → Inv (f e j) ∧ (f e j).n = e.n) :
    ∀ (l : List Nat) (e : Exec), (∀ j, j ∈ l → j < e.n) → Inv e →
      Inv (l.foldl f e) ∧ (l.foldl f e).n = e.n
  | [], e, _, h => ⟨h, rfl⟩
  | j :: l, e, hl, h => by
    have ⟨h₁, hn₁⟩ := hf e j (hl j (List.mem_cons_self ..)) h
    have := foldl_inv f hf l (f e j) (fun j' hj' => hn₁ ▸ hl j' (List.mem_cons_of_mem _ hj')) h₁
    simpa [List.foldl_cons, hn₁] using this

theorem goTo_inv (e : Exec) (k : Nat) (h : Inv e) : Inv (goToStep e k) := by
  unfold goToStep; split
  · next hk =>
    exact (foldl_inv (fun e j => recount e j .pending)
      (fun e j hj he => ⟨recount_inv e j _ hj he, rfl⟩) _ e
      (fun j hj => by simp [List.mem_range'] at hj; omega) h).1
  · exact h

theorem jump_inv (e : Exec) (t : Nat) (h : Inv e) : Inv (jumpToStep e t) := by
  unfold jumpToStep; split
  · next ht =>
    refine (foldl_inv (fun e j => if e.status j = .pending then recount e j .skipped else e)
      (fun e j hj he => ?_) _ e
      (fun j hj => by simp [List.mem_range'] at hj; omega) h).1
    split
    · exact ⟨recount_inv e j _ hj he, rfl⟩
    · exact ⟨he, rfl⟩
  · exact h

/-- `resume` rebuilds a fresh executor with exact counters. -/
theorem resume_inv (n : Nat) (excl : Nat → Bool) (stepIndex : Nat)
    (recorded : Nat → Option Status) (upTo : Nat) (reopened : List Nat) :
    Inv (resumeFromIndex (init n excl) stepIndex recorded upTo reopened) := by
  unfold resumeFromIndex
  refine (foldl_inv _ (fun e i hi he => ?_) _ (init n excl)
    (fun j hj => by simp [List.mem_range, init] at hj ⊢; omega) (init_inv n excl)).1
  split
  · exact ⟨recount_inv e i _ hi he, rfl⟩
  · split
    · exact ⟨he, rfl⟩
    · split
      · split
        · exact ⟨he, rfl⟩
        · exact ⟨recount_inv e i _ hi he, rfl⟩
      · exact ⟨recount_inv e i _ hi he, rfl⟩

/-! ## Progress never passes 100 % -/

theorem tally_sum_le (excl : Nat → Bool) (status : Nat → Status) :
    ∀ (l : List Nat),
      l.countP (fun j => !excl j && status j == .completed) +
      l.countP (fun j => !excl j && status j == .failed) +
      l.countP (fun j => !excl j && status j == .skipped) +
      l.countP (fun j => !excl j && status j == .waiting) ≤ l.countP (fun j => !excl j)
  | [] => by simp
  | a :: l => by
    have ih := tally_sum_le excl status l
    simp only [List.countP_cons]
    cases excl a <;> cases status a <;> simp [beq_iff_eq] <;> omega

theorem progress_le_total (e : Exec) (h : Inv e) :
    e.cnt .completed + e.cnt .failed + e.cnt .skipped + e.cnt .waiting ≤ totalSteps e := by
  rw [h .completed rfl, h .failed rfl, h .skipped rfl, h .waiting rfl]
  exact tally_sum_le e.excl e.status (List.range e.n)

end Samaritan.Executor
