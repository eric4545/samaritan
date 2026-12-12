/-!
# Manual numbering and rollback anchors

Models of the functions that give a generated manual its step numbers and
its rollback jump targets:

* `childStepLabel` (`src/lib/step-position.ts`): the single-env / run label
  `1`, `1.2`, `1.2.1` — `dotted` here.
* `multiEnvStepLabel` and `indexToLetters` (`src/lib/letter-sequence.ts`):
  the multi-env manual's number `1b1` — `menv` and `letters` here.
* `rollbackAnchors` (`src/lib/anchor.ts`): the heading + anchor each step's
  inline rollback link points at under `aggregate_step_rollbacks` —
  `assign` here.

Proved:

* `letters_inj`, `dotted_inj`, `menv_inj`: no two steps get the same number,
  in either numbering.
* `dotted_eq_menv`: a single-env number and a multi-env number name the
  same step only when they are the same step (the `[b]`/`[j]` picker and
  `--from-step` accept both).
* `child_dotted`: `childStepLabel` builds exactly `dotted`.
* `assign_distinct`: no two steps' rollback links share an anchor (the bug:
  "Deploy app" and "Deploy-App" both linked to `#rollback-for-deploy-app`).
* `assign_anchor`: each anchor is the one its heading gets (with the suffix
  law `headingSlug (h ++ " (k)") = headingSlug h ++ "-k"`, which the TS test
  checks), `assign_covers`: every step has a link, `assign_plain`: without a
  collision every heading stays `Rollback for "<name>"` (output unchanged).
-/

namespace Samaritan.Manual

/-! ## Decimal numbers -/

/-- `String(n)`: the decimal digits of `n`. -/
def dec (n : Nat) : List Char := Nat.toDigits 10 n

theorem dec_inj {a b : Nat} (h : dec a = dec b) : a = b := by
  have := congrArg (fun l => Nat.ofDigitChars 10 l 0) h
  simpa [dec, Nat.ofDigitChars_ten_toDigits] using this

theorem dec_ne_nil (n : Nat) : dec n ≠ [] := Nat.toDigits_ne_nil

theorem dec_digit {n : Nat} {c : Char} (h : c ∈ dec n) : c.isDigit = true :=
  Nat.isDigit_of_mem_toDigits (by decide) (by decide) h

/-! ## Letters (`indexToLetters`) -/

/-- The letter for `x % 26`: `a` … `z`. -/
def letterOf (x : Fin 26) : Char := Char.ofNat (97 + x.val)

def letter (n : Nat) : Char := letterOf ⟨n % 26, Nat.mod_lt _ (by decide)⟩

theorem letterOf_inj : ∀ a b : Fin 26, letterOf a = letterOf b → a = b := by
  decide

theorem letterOf_not_digit : ∀ a : Fin 26, (letterOf a).isDigit = false := by
  decide

theorem letterOf_ne_dot : ∀ a : Fin 26, letterOf a ≠ '.' := by decide

theorem letter_mod {a b : Nat} (h : letter a = letter b) : a % 26 = b % 26 := by
  have := letterOf_inj _ _ h
  simpa using congrArg Fin.val this

/-- `indexToLetters`: bijective base 26, `0 → a`, `25 → z`, `26 → aa`. -/
def letters (n : Nat) : List Char :=
  if n < 26 then [letter n] else letters (n / 26 - 1) ++ [letter n]
termination_by n
decreasing_by omega

theorem letters_ne_nil (n : Nat) : letters n ≠ [] := by
  rw [letters]; split <;> simp

theorem letters_char {n : Nat} {c : Char} (h : c ∈ letters n) :
    c.isDigit = false ∧ c ≠ '.' := by
  induction n using Nat.strongRecOn with
  | _ n ih =>
    rw [letters] at h
    split at h
    · simp at h; subst h
      exact ⟨letterOf_not_digit _, letterOf_ne_dot _⟩
    · rcases List.mem_append.mp h with h | h
      · exact ih _ (by omega) h
      · simp at h; subst h
        exact ⟨letterOf_not_digit _, letterOf_ne_dot _⟩

theorem length_letters_pos (n : Nat) : 0 < (letters n).length :=
  List.length_pos_iff.mpr (letters_ne_nil n)

theorem letters_inj {a b : Nat} (h : letters a = letters b) : a = b := by
  induction a using Nat.strongRecOn generalizing b with
  | _ a ih =>
    rw [letters.eq_1 a, letters.eq_1 b] at h
    by_cases ha : a < 26 <;> by_cases hb : b < 26 <;> simp only [ha, hb, if_true, if_false] at h
    · have := letter_mod (List.cons.inj h).1
      omega
    · have := congrArg List.length h
      simp only [List.length_cons, List.length_nil, List.length_append] at this
      have := length_letters_pos (b / 26 - 1)
      omega
    · have := congrArg List.length h
      simp only [List.length_cons, List.length_nil, List.length_append] at this
      have := length_letters_pos (a / 26 - 1)
      omega
    · obtain ⟨h1, h2⟩ := List.append_inj' h rfl
      have hq := ih _ (by omega) h1
      have hr := letter_mod (List.cons.inj h2).1
      have := Nat.div_add_mod a 26
      have := Nat.div_add_mod b 26
      omega

/-! ## Splitting a word into maximal runs -/

/-- Two words that each start with a maximal run of `P` characters split the
same way. -/
theorem split_run (P : Char → Bool) :
    ∀ {a b x y : List Char}, (∀ c ∈ a, P c = true) → (∀ c ∈ b, P c = true) →
      (∀ c ∈ x.head?, P c = false) → (∀ c ∈ y.head?, P c = false) →
      a ++ x = b ++ y → a = b ∧ x = y
  | [], [], _, _, _, _, _, _, h => ⟨rfl, by simpa using h⟩
  | [], d :: b, x, y, _, hb, hx, _, h => by
    simp at h; subst h
    have := hx d (by simp)
    simp [hb d (by simp)] at this
  | c :: a, [], x, y, ha, _, _, hy, h => by
    simp at h; subst h
    have := hy c (by simp)
    simp [ha c (by simp)] at this
  | c :: a, d :: b, x, y, ha, hb, hx, hy, h => by
    simp only [List.cons_append, List.cons.injEq] at h
    obtain ⟨rfl, h⟩ := h
    have := split_run P (fun e he => ha e (by simp [he])) (fun e he => hb e (by simp [he]))
      hx hy h
    exact ⟨by rw [this.1], this.2⟩

/-! ## Single-env labels (`childStepLabel`) -/

/-- The dotted label of a step at path `p` (each number is `index + 1`). -/
def dotted : List Nat → List Char
  | [] => []
  | [n] => dec n
  | n :: m :: r => dec n ++ '.' :: dotted (m :: r)

/-- `childStepLabel(parent, index)`. -/
def child (parent : List Char) (index : Nat) : List Char :=
  if parent = [] then dec (index + 1) else parent ++ '.' :: dec (index + 1)

theorem dotted_snoc (p : List Nat) (hp : p ≠ []) (n : Nat) :
    dotted (p ++ [n]) = dotted p ++ '.' :: dec n := by
  induction p with
  | nil => exact absurd rfl hp
  | cons a r ih =>
    cases r with
    | nil => simp [dotted]
    | cons b r =>
      simp only [List.cons_append, dotted]
      rw [show b :: (r ++ [n]) = (b :: r) ++ [n] from rfl, ih (by simp)]
      simp

theorem dotted_ne_nil {p : List Nat} (hp : p ≠ []) : dotted p ≠ [] := by
  match p, hp with
  | [n], _ => simpa [dotted] using dec_ne_nil n
  | n :: m :: r, _ => simp [dotted]

/-- `childStepLabel` builds the label of the child path. -/
theorem child_dotted (p : List Nat) (index : Nat) :
    child (dotted p) index = dotted (p ++ [index + 1]) := by
  cases p with
  | nil => simp [child, dotted]
  | cons a r =>
    rw [dotted_snoc _ (by simp)]
    simp [child, dotted_ne_nil (p := a :: r) (by simp)]

theorem dotted_char {p : List Nat} {c : Char} (h : c ∈ dotted p) :
    c.isDigit = true ∨ c = '.' := by
  induction p with
  | nil => simp [dotted] at h
  | cons a r ih =>
    cases r with
    | nil => exact Or.inl (dec_digit (by simpa [dotted] using h))
    | cons b r =>
      simp only [dotted, List.mem_append, List.mem_cons] at h
      rcases h with h | h | h
      · exact Or.inl (dec_digit h)
      · exact Or.inr h
      · exact ih (by simpa [dotted] using h)

/-- No two steps share a single-env label. -/
theorem dotted_inj : ∀ {p q : List Nat}, p ≠ [] → q ≠ [] → dotted p = dotted q → p = q
  | [n], [m], _, _, h => by simp [dotted] at h; rw [dec_inj h]
  | [n], m :: m' :: s, _, _, h => by
    simp only [dotted] at h
    have := split_run Char.isDigit (a := dec n) (b := dec m) (x := [])
      (y := '.' :: dotted (m' :: s)) (fun _ => dec_digit) (fun _ => dec_digit)
      (by simp) (by simp) (by simpa using h)
    simp at this
  | n :: n' :: r, [m], _, _, h => by
    simp only [dotted] at h
    have := split_run Char.isDigit (a := dec n) (b := dec m)
      (x := '.' :: dotted (n' :: r)) (y := []) (fun _ => dec_digit) (fun _ => dec_digit)
      (by simp) (by simp) (by simpa using h)
    simp at this
  | n :: n' :: r, m :: m' :: s, _, _, h => by
    simp only [dotted] at h
    obtain ⟨h1, h2⟩ := split_run Char.isDigit (fun _ => dec_digit) (fun _ => dec_digit)
      (by simp) (by simp) h
    rw [dec_inj h1, dotted_inj (by simp) (by simp) (List.cons.inj h2).2]

/-! ## Multi-env labels (`multiEnvStepLabel`) -/

/-- The multi-env number of the path `p` read from depth `d`: digits at an
even depth, letters (`indexToLetters(n - 1)`) at an odd one, concatenated. -/
def menv (d : Nat) : List Nat → List Char
  | [] => []
  | n :: r => (if d % 2 = 0 then dec n else letters (n - 1)) ++ menv (d + 1) r

theorem head_mem_of_append {A B : List Char} {c : Char} (hA : A ≠ [])
    (h : c ∈ (A ++ B).head?) : c ∈ A := by
  cases A with
  | nil => exact absurd rfl hA
  | cons a A => simp at h; simp [h]

theorem menv_head (d : Nat) (r : List Nat) :
    ∀ c ∈ (menv d r).head?, c.isDigit = decide (d % 2 = 0) := by
  intro c hc
  cases r with
  | nil => simp [menv] at hc
  | cons n r =>
    simp only [menv] at hc
    by_cases hd : d % 2 = 0
    · simp only [hd, if_true] at hc
      simp [hd, dec_digit (head_mem_of_append (dec_ne_nil n) hc)]
    · simp only [hd, if_false] at hc
      simp [hd, (letters_char (head_mem_of_append (letters_ne_nil _) hc)).1]

theorem menv_ne_nil {d : Nat} {p : List Nat} (hp : p ≠ []) : menv d p ≠ [] := by
  cases p with
  | nil => exact absurd rfl hp
  | cons n r =>
    simp only [menv]
    split
    · simp [dec_ne_nil]
    · simp [letters_ne_nil]

/-- No two steps share a multi-env number (step numbers start at 1). -/
theorem menv_inj : ∀ {d : Nat} {p q : List Nat}, (∀ x ∈ p, 0 < x) → (∀ x ∈ q, 0 < x) →
    menv d p = menv d q → p = q
  | _, [], [], _, _, _ => rfl
  | _, [], m :: s, _, _, h => absurd h.symm (menv_ne_nil (by simp))
  | _, n :: r, [], _, _, h => absurd h (menv_ne_nil (by simp))
  | d, n :: r, m :: s, hp, hq, h => by
    simp only [menv] at h
    by_cases hd : d % 2 = 0
    · simp only [hd, if_true] at h
      have hd' : ¬ (d + 1) % 2 = 0 := by omega
      obtain ⟨h1, h2⟩ := split_run Char.isDigit (fun _ => dec_digit) (fun _ => dec_digit)
        (fun c hc => by simpa [hd'] using menv_head (d + 1) r c hc)
        (fun c hc => by simpa [hd'] using menv_head (d + 1) s c hc)
        h
      rw [dec_inj h1, menv_inj (fun x hx => hp x (by simp [hx])) (fun x hx => hq x (by simp [hx])) h2]
    · simp only [hd, if_false] at h
      have hd' : (d + 1) % 2 = 0 := by omega
      obtain ⟨h1, h2⟩ := split_run (fun c => !c.isDigit)
        (fun c hc => by simp [(letters_char hc).1]) (fun c hc => by simp [(letters_char hc).1])
        (fun c hc => by simpa [hd'] using menv_head (d + 1) r c hc)
        (fun c hc => by simpa [hd'] using menv_head (d + 1) s c hc)
        h
      have := letters_inj h1
      have hn := hp n (by simp)
      have hm := hq m (by simp)
      rw [show n = m by omega,
        menv_inj (fun x hx => hp x (by simp [hx])) (fun x hx => hq x (by simp [hx])) h2]

theorem menv_letter (d : Nat) (p : List Nat) (hd : d % 2 = 1) (hp : p ≠ []) :
    ∃ c ∈ menv d p, c.isDigit = false ∧ c ≠ '.' := by
  cases p with
  | nil => exact absurd rfl hp
  | cons n r =>
    have hne := letters_ne_nil (n - 1)
    obtain ⟨c, hc⟩ := List.exists_mem_of_ne_nil _ hne
    exact ⟨c, by simp [menv, show ¬ d % 2 = 0 by omega, hc], letters_char hc⟩

/-- A single-env label and a multi-env number name the same step only when
they are the same path: the picker's two numberings never disagree. -/
theorem dotted_eq_menv {p q : List Nat} (hp : p ≠ []) (h : dotted p = menv 0 q) : p = q := by
  match q, h with
  | [], h => exact absurd h (dotted_ne_nil hp)
  | m :: m' :: s, h =>
    obtain ⟨c, hc, hdig, hdot⟩ := menv_letter 1 (m' :: s) (by decide) (by simp)
    have hmem : c ∈ dotted p := by
      rw [h, show menv 0 (m :: m' :: s) = dec m ++ menv 1 (m' :: s) by simp [menv]]
      exact List.mem_append_right _ hc
    rcases dotted_char hmem with h' | h'
    · simp [h'] at hdig
    · exact absurd h' hdot
  | [m], h =>
    match p, hp, h with
    | [n], _, h => simp [dotted, menv] at h; rw [dec_inj h]
    | n :: n' :: r, _, h =>
      have : '.' ∈ dotted (n :: n' :: r) := by simp [dotted]
      rw [h] at this
      have := dec_digit (by simpa [menv] using this)
      simp at this

/-! ## Rollback anchors (`rollbackAnchors`) -/

/-- The anchor of a step's rollback heading number `k`, given the anchor `s`
of its plain heading `Rollback for "<name>"`: `k = 1` is the plain heading,
`k ≥ 2` the heading with ` (k)` appended, whose anchor is `s ++ "-k"` (the
suffix law the TS test checks for `headingSlug`). -/
def anchor (s : List Char) (k : Nat) : List Char :=
  if k = 1 then s else s ++ '-' :: dec k

theorem anchor_inj {s : List Char} {k k' : Nat} (h : anchor s k = anchor s k') : k = k' := by
  unfold anchor at h
  by_cases h1 : k = 1 <;> by_cases h2 : k' = 1 <;> simp only [h1, h2, if_true, if_false] at h
  · omega
  · have := congrArg List.length h; simp at this
  · have := congrArg List.length h; simp at this
  · exact dec_inj (List.cons.inj (List.append_cancel_left h)).2

/-- The search for a free heading number: `k`, `k + 1`, … while taken. -/
def search (taken : List (List Char)) (s : List Char) : Nat → Nat → Nat
  | 0, k => k
  | fuel + 1, k => if anchor s k ∈ taken then search taken s fuel (k + 1) else k

theorem search_ge (taken s) : ∀ fuel k, k ≤ search taken s fuel k
  | 0, k => by simp [search]
  | fuel + 1, k => by
    simp only [search]; split
    · exact Nat.le_trans (Nat.le_succ k) (search_ge taken s fuel (k + 1))
    · exact Nat.le_refl k

theorem search_spec (taken s) : ∀ fuel k,
    (∀ j, k ≤ j → j < search taken s fuel k → anchor s j ∈ taken) ∧
    (anchor s (search taken s fuel k) ∉ taken ∨ search taken s fuel k = k + fuel)
  | 0, k => by simp [search]; omega
  | fuel + 1, k => by
    simp only [search]
    split
    · next hk =>
      obtain ⟨h1, h2⟩ := search_spec taken s fuel (k + 1)
      refine ⟨fun j hj hjr => ?_, h2.imp id (fun e => by omega)⟩
      by_cases hjk : j = k
      · exact hjk ▸ hk
      · exact h1 j (by omega) hjr
    · next hk => exact ⟨fun j hj hjr => by omega, Or.inl hk⟩

/-- Pigeonhole: a duplicate-free list inside `m` is no longer than `m`. -/
theorem nodup_length_le {α} [DecidableEq α] :
    ∀ {l m : List α}, l.Nodup → (∀ x ∈ l, x ∈ m) → l.length ≤ m.length
  | [], _, _, _ => by simp
  | x :: l, m, hn, hs => by
    have hx := hs x (by simp)
    have hn' := List.nodup_cons.mp hn
    have := nodup_length_le (m := m.erase x) hn'.2 (fun y hy => by
      have hyx : y ≠ x := fun e => hn'.1 (e ▸ hy)
      exact (List.mem_erase_of_ne hyx).mpr (hs y (by simp [hy])))
    rw [List.length_erase_of_mem hx] at this
    have := List.length_pos_of_mem hx
    simp; omega

/-- The search starting at the plain heading always ends on a free anchor
within `taken.length + 1` tries: the TS loop has no bound and needs none. -/
theorem search_free (taken : List (List Char)) (s : List Char) :
    anchor s (search taken s (taken.length + 1) 1) ∉ taken := by
  intro hin
  obtain ⟨h1, h2⟩ := search_spec taken s (taken.length + 1) 1
  rcases h2 with h2 | h2
  · exact h2 hin
  · -- every heading number 1 … taken.length + 1 is taken: too many.
    have hsub : ∀ x ∈ (List.range' 1 (taken.length + 1)).map (anchor s), x ∈ taken := by
      intro x hx
      obtain ⟨j, hj, rfl⟩ := List.mem_map.mp hx
      rw [List.mem_range'_1] at hj
      exact h1 j hj.1 (by omega)
    have hnd : ((List.range' 1 (taken.length + 1)).map (anchor s)).Nodup := by
      exact List.Pairwise.map _ (fun a b hab e => hab (anchor_inj e))
        (List.nodup_range' (s := 1))
    have := nodup_length_le hnd hsub
    simp at this
    omega

theorem search_plain (taken : List (List Char)) (s : List Char) (fuel : Nat)
    (h : s ∉ taken) : search taken s (fuel + 1) 1 = 1 := by
  simp [search, anchor, h]

/-- One manual's assignment so far: `(name, heading number, anchor)` rows and
the anchors already used. -/
structure St where
  table : List (List Char × Nat × List Char)
  taken : List (List Char)

/-- `rollbackAnchors`' loop body for one step name; `slug name` is the anchor
of its plain heading. A name already in the table keeps its row. -/
def assignStep (slug : List Char → List Char) (st : St) (name : List Char) : St :=
  if name ∈ st.table.map (·.1) then st
  else
    let k := search st.taken (slug name) (st.taken.length + 1) 1
    { table := st.table ++ [(name, k, anchor (slug name) k)],
      taken := st.taken ++ [anchor (slug name) k] }

/-- `rollbackAnchors(steps)` for the names of the steps with rollback content,
in document order. -/
def assign (slug : List Char → List Char) (names : List (List Char)) : St :=
  names.foldl (assignStep slug) ⟨[], []⟩

/-- The invariant: `taken` is the table's anchors, without repeats, and every
row's anchor is the one its heading number gives. -/
structure Inv (slug : List Char → List Char) (st : St) : Prop where
  taken_eq : st.taken = st.table.map (·.2.2)
  nodup : st.taken.Nodup
  names : (st.table.map (·.1)).Nodup
  row : ∀ e ∈ st.table, e.2.2 = anchor (slug e.1) e.2.1 ∧ 1 ≤ e.2.1

theorem assignStep_inv (slug) (st : St) (name : List Char) (h : Inv slug st) :
    Inv slug (assignStep slug st name) := by
  unfold assignStep
  split
  · exact h
  · next hn =>
    refine ⟨by simp [h.taken_eq], ?_, ?_, ?_⟩
    · exact List.nodup_append.mpr ⟨h.nodup, by simp, fun a ha b hb => by
        simp at hb; subst hb; intro e; subst e
        exact search_free st.taken (slug name) ha⟩
    · rw [List.map_append]
      refine List.nodup_append.mpr ⟨h.names, by simp, fun a ha b hb => ?_⟩
      simp at hb; subst hb; intro e; subst e; exact hn ha
    · intro e he
      rcases List.mem_append.mp he with he | he
      · exact h.row e he
      · simp at he; subst he
        exact ⟨rfl, search_ge _ _ _ _⟩

theorem foldl_inv (slug) : ∀ (names : List (List Char)) (st : St), Inv slug st →
    Inv slug (names.foldl (assignStep slug) st)
  | [], _, h => h
  | n :: ns, st, h => foldl_inv slug ns _ (assignStep_inv slug st n h)

theorem assign_inv (slug) (names) : Inv slug (assign slug names) :=
  foldl_inv slug names ⟨[], []⟩ ⟨rfl, List.nodup_nil, List.nodup_nil, by simp⟩

/-- No two steps' rollback links share an anchor. -/
theorem assign_distinct (slug) (names) :
    ((assign slug names).table.map (·.2.2)).Nodup := by
  have h := assign_inv slug names
  rw [← h.taken_eq]; exact h.nodup

/-- Each anchor is the one its heading (plain, or with ` (k)`) gets. -/
theorem assign_anchor (slug) (names) :
    ∀ e ∈ (assign slug names).table, e.2.2 = anchor (slug e.1) e.2.1 :=
  fun e he => ((assign_inv slug names).row e he).1

theorem foldl_mono (slug) : ∀ (names : List (List Char)) (st : St),
    ∀ e ∈ st.table, e ∈ (names.foldl (assignStep slug) st).table
  | [], _, _, he => he
  | n :: ns, st, e, he => by
    apply foldl_mono slug ns
    unfold assignStep; split
    · exact he
    · exact List.mem_append_left _ he

theorem foldl_covers (slug) : ∀ (names : List (List Char)) (st : St),
    ∀ n ∈ names, n ∈ (names.foldl (assignStep slug) st).table.map (·.1)
  | [], _, _, hn => by simp at hn
  | m :: ns, st, n, hn => by
    simp only [List.foldl_cons]
    rcases List.mem_cons.mp hn with rfl | hn
    · have : n ∈ (assignStep slug st n).table.map (·.1) := by
        unfold assignStep; split
        · assumption
        · simp
      obtain ⟨e, he, rfl⟩ := List.mem_map.mp this
      exact List.mem_map.mpr ⟨e, foldl_mono slug ns _ e he, rfl⟩
    · exact foldl_covers slug ns _ n hn

/-- Every step with rollback content has a link. -/
theorem assign_covers (slug) (names) :
    ∀ n ∈ names, n ∈ (assign slug names).table.map (·.1) :=
  foldl_covers slug names _

theorem foldl_plain (slug) (names : List (List Char))
    (hfree : ∀ n ∈ names, ∀ n' ∈ names, n ≠ n' → ∀ k, 1 ≤ k → slug n ≠ anchor (slug n') k) :
    ∀ (l : List (List Char)) (st : St), (∀ n ∈ l, n ∈ names) →
      (∀ e ∈ st.table, e.1 ∈ names ∧ e.2.1 = 1) → Inv slug st →
      ∀ e ∈ (l.foldl (assignStep slug) st).table, e.1 ∈ names ∧ e.2.1 = 1
  | [], _, _, h, _ => h
  | n :: ns, st, hl, h, hi => by
    apply foldl_plain slug names hfree ns _ (fun m hm => hl m (by simp [hm])) _
      (assignStep_inv slug st n hi)
    intro e he
    unfold assignStep at he
    split at he
    · exact h e he
    · next hn =>
      rcases List.mem_append.mp he with he | he
      · exact h e he
      · simp at he; subst he
        refine ⟨hl n (by simp), search_plain _ _ _ ?_⟩
        intro hin
        rw [hi.taken_eq] at hin
        obtain ⟨e', he', heq⟩ := List.mem_map.mp hin
        have hne : n ≠ e'.1 := fun h' => hn (h' ▸ List.mem_map_of_mem he')
        have := hfree n (hl n (by simp)) e'.1 (h e' he').1 hne e'.2.1 (hi.row e' he').2
        exact this (by rw [← (hi.row e' he').1, heq])

/-- When no step's plain anchor is any other step's anchor, every heading
stays `Rollback for "<name>"`: manuals without a collision are unchanged. -/
theorem assign_plain (slug) (names : List (List Char))
    (hfree : ∀ n ∈ names, ∀ n' ∈ names, n ≠ n' → ∀ k, 1 ≤ k → slug n ≠ anchor (slug n') k) :
    ∀ e ∈ (assign slug names).table, e.2.1 = 1 := fun e he =>
  (foldl_plain slug names hfree names ⟨[], []⟩ (fun _ h => h) (by simp)
    ⟨rfl, List.nodup_nil, List.nodup_nil, by simp⟩ e he).2

end Samaritan.Manual
