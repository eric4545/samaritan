/-!
# `report merge` (`mergeStepRecords`, `src/lib/report-merge.ts`)

Several operators run the same runbook with `run --pic <name>`; each run
completes its own steps and skips the others. `mergeStepRecords(folds)`
walks the folds in the order given and, per step index, keeps a record
whose status rank is STRICTLY higher than the one held
(completed 3 > failed 2 > skipped 1 > pending 0), then credits the winner:
`executed_by` = the fold's operator, unless the status is `skipped`.

| Theorem | Statement |
|---|---|
| `merged_upper` | The merged status of a step is at least as complete as every record of it. |
| `merged_attained` | The merged record is one of the inputs for that step (nothing is invented). |
| `merged_first_max` | On a tie the record from the EARLIEST fold wins. |
| `status_perm` | The merged STATUS of every step does not depend on the order of the sessions (so merging is commutative, associative and idempotent on statuses). |
| `completed_wins` | A step completed by anyone is completed in the merge. |
| `credit_order_dependent` | Who is credited (`executed_by`) on a tie DOES depend on the order the sessions are given. |
-/

namespace Samaritan.Merge

inductive Status where
  | pending | skipped | failed | completed
  deriving DecidableEq, Repr

def rank : Status → Nat
  | .pending => 0
  | .skipped => 1
  | .failed => 2
  | .completed => 3

theorem rank_inj {a b : Status} (h : rank a = rank b) : a = b := by
  cases a <;> cases b <;> simp_all [rank]

/-- A folded step record. `tag` identifies the record (for the vectors). -/
structure Rec where
  index : Nat
  status : Status
  executedBy : Option String
  tag : Nat
  deriving DecidableEq, Repr

/-- One operator's folded run. -/
structure Fold where
  steps : List Rec
  operator : String
  deriving Repr

/-- The winner for each step index so far, with the fold's operator. -/
abbrev Best := Nat → Option (Rec × String)

def offer (best : Best) (op : String) (r : Rec) : Best := fun j =>
  if j = r.index then
    match best j with
    | none => some (r, op)
    | some (r', op') => if rank r.status > rank r'.status then some (r, op) else some (r', op')
  else best j

def offerFold (best : Best) (f : Fold) : Best := f.steps.foldl (offer · f.operator) best

def mergeBest (folds : List Fold) : Best := folds.foldl offerFold (fun _ => none)

/-- Every (record, operator) of the input, in input order. -/
def entries (folds : List Fold) : List (Rec × String) :=
  folds.flatMap (fun f => f.steps.map (fun r => (r, f.operator)))

/-- The credited record: `executed_by` = the operator unless skipped. -/
def credit (p : Rec × String) : Rec :=
  { p.1 with executedBy := if p.1.status = .skipped then p.1.executedBy else some p.2 }

/-- `mergeStepRecords`: one record per index present, ascending. -/
def mergeStepRecords (folds : List Fold) (maxIndex : Nat) : List Rec :=
  (List.range (maxIndex + 1)).filterMap (fun j => (mergeBest folds j).map credit)

/-! ## The merge as a fold over `entries` -/

def mergeEntries (es : List (Rec × String)) : Best :=
  es.foldl (fun b p => offer b p.2 p.1) (fun _ => none)

theorem offerFold_eq (best : Best) (f : Fold) :
    offerFold best f = (f.steps.map (fun r => (r, f.operator))).foldl (fun b p => offer b p.2 p.1) best := by
  unfold offerFold
  generalize best = b
  induction f.steps generalizing b with
  | nil => rfl
  | cons r rs ih => simp [List.foldl_cons, ih]

theorem mergeBest_eq (folds : List Fold) : mergeBest folds = mergeEntries (entries folds) := by
  unfold mergeBest mergeEntries entries
  generalize (fun _ => none : Best) = b
  induction folds generalizing b with
  | nil => rfl
  | cons f fs ih => simp [List.foldl_cons, List.flatMap_cons, List.foldl_append, ih, offerFold_eq]

/-- The fold's invariant for step `j`, over the entries seen so far. -/
def Inv (j : Nat) (seen : List (Rec × String)) (b : Best) : Prop :=
  match b j with
  | none => ∀ p, p ∈ seen → p.1.index ≠ j
  | some w =>
    w ∈ seen ∧ w.1.index = j ∧
    (∀ p, p ∈ seen → p.1.index = j → rank p.1.status ≤ rank w.1.status) ∧
    -- `w` is the first entry with the top rank
    ∃ pre suf, seen = pre ++ w :: suf ∧
      ∀ p, p ∈ pre → p.1.index = j → rank p.1.status < rank w.1.status

theorem inv_step (j : Nat) (seen : List (Rec × String)) (b : Best) (p : Rec × String)
    (h : Inv j seen b) : Inv j (seen ++ [p]) (offer b p.2 p.1) := by
  unfold Inv at h ⊢
  unfold offer
  by_cases hj : j = p.1.index
  · simp only [hj, if_true]
    rw [← hj]
    cases hb : b j with
    | none =>
      rw [hb] at h
      simp only
      refine ⟨by simp, hj.symm, ?_, seen, [], by simp, ?_⟩
      · intro q hq hqj
        rcases List.mem_append.mp hq with hq | hq
        · exact absurd hqj (h q hq)
        · simp at hq; subst hq; exact Nat.le_refl _
      · intro q hq hqj; exact absurd hqj (h q hq)
    | some w =>
      rw [hb] at h
      obtain ⟨hw, hwj, hup, pre, suf, hsplit, hfirst⟩ := h
      simp only
      by_cases hgt : rank p.1.status > rank w.1.status
      · simp only [hgt, if_true]
        refine ⟨by simp, hj.symm, ?_, seen, [], by simp, ?_⟩
        · intro q hq hqj
          rcases List.mem_append.mp hq with hq | hq
          · have := hup q hq hqj; omega
          · simp at hq; subst hq; exact Nat.le_refl _
        · intro q hq hqj; have := hup q hq hqj; omega
      · simp only [hgt, if_false]
        refine ⟨List.mem_append_left _ hw, hwj, ?_, pre, suf ++ [p], by simp [hsplit], hfirst⟩
        intro q hq hqj
        rcases List.mem_append.mp hq with hq | hq
        · exact hup q hq hqj
        · simp at hq; subst hq; omega
  · have hne : ¬ j = p.1.index := hj
    simp only [hne, if_false]
    cases hb : b j with
    | none =>
      rw [hb] at h
      intro q hq
      rcases List.mem_append.mp hq with hq | hq
      · exact h q hq
      · simp at hq; subst hq; exact fun e => hj e.symm
    | some w =>
      rw [hb] at h
      obtain ⟨hw, hwj, hup, pre, suf, hsplit, hfirst⟩ := h
      refine ⟨List.mem_append_left _ hw, hwj, ?_, pre, suf ++ [p], by simp [hsplit], hfirst⟩
      intro q hq hqj
      rcases List.mem_append.mp hq with hq | hq
      · exact hup q hq hqj
      · simp at hq; subst hq; exact absurd hqj.symm hj

theorem inv_entries (j : Nat) (es : List (Rec × String)) : Inv j es (mergeEntries es) := by
  unfold mergeEntries
  suffices ∀ (done : List (Rec × String)) (b : Best), Inv j done b →
      Inv j (done ++ es) (es.foldl (fun b p => offer b p.2 p.1) b) by
    simpa using this [] (fun _ => none) (by simp [Inv])
  induction es with
  | nil => intro done b h; simpa using h
  | cons p ps ih =>
    intro done b h
    have := ih (done ++ [p]) _ (inv_step j done b p h)
    simpa using this

/-! ## What the merge keeps -/

/-- The merged status is at least as complete as every record of the step. -/
theorem merged_upper (folds : List Fold) (j : Nat) (p : Rec × String)
    (hp : p ∈ entries folds) (hj : p.1.index = j) :
    ∃ w, mergeBest folds j = some w ∧ rank p.1.status ≤ rank w.1.status := by
  have h := inv_entries j (entries folds)
  rw [← mergeBest_eq] at h
  unfold Inv at h
  cases hb : mergeBest folds j with
  | none => rw [hb] at h; exact absurd hj (h p hp)
  | some w => rw [hb] at h; exact ⟨w, rfl, h.2.2.1 p hp hj⟩

/-- The merged record is one of the inputs for that step. -/
theorem merged_attained (folds : List Fold) (j : Nat) (w : Rec × String)
    (hw : mergeBest folds j = some w) : w ∈ entries folds ∧ w.1.index = j := by
  have h := inv_entries j (entries folds)
  rw [← mergeBest_eq] at h
  unfold Inv at h
  rw [hw] at h
  exact ⟨h.1, h.2.1⟩

/-- On a tie, the record from the earliest session wins. -/
theorem merged_first_max (folds : List Fold) (j : Nat) (w : Rec × String)
    (hw : mergeBest folds j = some w) :
    ∃ pre suf, entries folds = pre ++ w :: suf ∧
      ∀ p, p ∈ pre → p.1.index = j → rank p.1.status < rank w.1.status := by
  have h := inv_entries j (entries folds)
  rw [← mergeBest_eq] at h
  unfold Inv at h
  rw [hw] at h
  exact h.2.2.2

/-- A step completed by anyone is completed in the merge. -/
theorem completed_wins (folds : List Fold) (p : Rec × String) (hp : p ∈ entries folds)
    (hc : p.1.status = .completed) :
    ∃ w, mergeBest folds p.1.index = some w ∧ w.1.status = .completed := by
  obtain ⟨w, hw, hr⟩ := merged_upper folds p.1.index p hp rfl
  refine ⟨w, hw, ?_⟩
  rw [hc] at hr
  cases hs : w.1.status <;> simp_all [rank]

/-- The status of a step after merging. -/
def statusAt (folds : List Fold) (j : Nat) : Option Status :=
  (mergeBest folds j).map (fun w => w.1.status)

/-- Reordering the sessions (any permutation) never changes a merged status. -/
theorem status_perm (folds folds' : List Fold) (hperm : (entries folds).Perm (entries folds'))
    (j : Nat) : statusAt folds j = statusAt folds' j := by
  unfold statusAt
  cases h1 : mergeBest folds j with
  | none =>
    cases h2 : mergeBest folds' j with
    | none => rfl
    | some w' =>
      obtain ⟨hw', hj'⟩ := merged_attained folds' j w' h2
      obtain ⟨w, hw, _⟩ := merged_upper folds j w' (hperm.mem_iff.mpr hw') hj'
      rw [h1] at hw; cases hw
  | some w =>
    obtain ⟨hw, hj⟩ := merged_attained folds j w h1
    obtain ⟨w', hw', hle⟩ := merged_upper folds' j w (hperm.mem_iff.mp hw) hj
    obtain ⟨hw'm, hj'⟩ := merged_attained folds' j w' hw'
    obtain ⟨w'', hw'', hle'⟩ := merged_upper folds j w' (hperm.mem_iff.mpr hw'm) hj'
    rw [h1] at hw''; cases hw''
    rw [hw']
    simp only [Option.map_some]
    exact congrArg some (rank_inj (by omega))

/-- Swapping two sessions changes who a tie is credited to. -/
theorem credit_order_dependent :
    let a : Fold := ⟨[⟨0, .completed, none, 1⟩], "alice"⟩
    let b : Fold := ⟨[⟨0, .completed, none, 2⟩], "bob"⟩
    mergeStepRecords [a, b] 0 ≠ mergeStepRecords [b, a] 0 := by
  decide

end Samaritan.Merge
