/-!
# `[p]` paste text (`normalizePasteText`, `src/lib/tmux-session.ts`)

```ts
command.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
```

tmux rewrites LF to CR when it pastes, so a CRLF became `\r\r` (a blank line
after every `\` continuation), and a trailing newline is an Enter in a shell
without bracketed paste. The text `[p]` hands to `load-buffer` must therefore
hold no CR and must not end in a newline: then pasting it never runs it.

| Theorem | Statement |
|---|---|
| `no_cr` | The pasted text holds no carriage return. |
| `no_trailing_newline` | The pasted text never ends with a newline: pasting alone never presses Enter. |
| `idempotent` | Normalizing twice changes nothing. |
| `clean_unchanged` | A command with no CR and no trailing newline is pasted exactly as written. |
| `lines_kept` | Every LF of the command is kept, and each CRLF/CR becomes one: no line is joined or added (only trailing newlines go). |
-/

namespace Samaritan.Paste

/-- `/\r\n?/g → '\n'`. -/
def crlf : List Char → List Char
  | '\r' :: '\n' :: t => '\n' :: crlf t
  | '\r' :: t => '\n' :: crlf t
  | c :: t => c :: crlf t
  | [] => []

/-- `/\n+$/ → ''`. -/
def stripTrailing (l : List Char) : List Char := (l.reverse.dropWhile (· == '\n')).reverse

def normalize (l : List Char) : List Char := stripTrailing (crlf l)

/-- `normalizePasteText` on strings. -/
def normalizePasteText (s : String) : String := String.ofList (normalize s.toList)

theorem crlf_no_cr : ∀ l, '\r' ∉ crlf l := by
  intro l
  induction l using crlf.induct with
  | case3 c t h1 h2 ih => rw [crlf.eq_3 c t h1 h2]; simp only [List.mem_cons, not_or]; exact ⟨fun e => h2 e.symm, ih⟩
  | _ => simp_all [crlf]

theorem crlf_id : ∀ l, '\r' ∉ l → crlf l = l := by
  intro l
  induction l using crlf.induct <;> simp_all [crlf]

theorem mem_dropWhile_mem {p : Char → Bool} : ∀ {l : List Char} {c : Char},
    c ∈ l.dropWhile p → c ∈ l
  | [], _, h => h
  | a :: l, c, h => by
    simp only [List.dropWhile_cons] at h
    split at h
    · exact List.mem_cons_of_mem _ (mem_dropWhile_mem h)
    · exact h

theorem stripTrailing_sub {l : List Char} {c : Char} (h : c ∈ stripTrailing l) : c ∈ l := by
  unfold stripTrailing at h
  exact List.mem_reverse.mp (mem_dropWhile_mem (List.mem_reverse.mp h))

/-- The pasted text holds no carriage return. -/
theorem no_cr (l : List Char) : '\r' ∉ normalize l :=
  fun h => crlf_no_cr l (stripTrailing_sub h)

theorem stripTrailing_last (l : List Char) : (stripTrailing l).getLast? ≠ some '\n' := by
  unfold stripTrailing
  rw [List.getLast?_reverse]
  have := List.head?_dropWhile_not (· == '\n') l.reverse
  intro h
  rw [h] at this
  simp at this

/-- Pasting alone never presses Enter: no trailing newline. -/
theorem no_trailing_newline (l : List Char) : (normalize l).getLast? ≠ some '\n' :=
  stripTrailing_last _

theorem dropWhile_id {p : Char → Bool} : ∀ {l : List Char},
    (∀ c, l.head? = some c → p c = false) → l.dropWhile p = l
  | [], _ => rfl
  | a :: l, h => by simp [h a rfl]

theorem stripTrailing_id {l : List Char} (h : l.getLast? ≠ some '\n') : stripTrailing l = l := by
  unfold stripTrailing
  rw [dropWhile_id, List.reverse_reverse]
  intro c hc
  rw [List.head?_reverse] at hc
  simp only [beq_eq_false_iff_ne]
  intro hcn; subst hcn; exact h hc

/-- A command with no CR and no trailing newline is pasted exactly. -/
theorem clean_unchanged (l : List Char) (hcr : '\r' ∉ l) (hnl : l.getLast? ≠ some '\n') :
    normalize l = l := by
  unfold normalize
  rw [crlf_id l hcr, stripTrailing_id hnl]

/-- Normalizing twice changes nothing. -/
theorem idempotent (l : List Char) : normalize (normalize l) = normalize l :=
  clean_unchanged _ (no_cr l) (no_trailing_newline l)

/-- Line breaks of `l`: each LF, CR or CRLF counts once. -/
def breaks : List Char → Nat
  | '\r' :: '\n' :: t => breaks t + 1
  | '\r' :: t => breaks t + 1
  | c :: t => breaks t + (if c = '\n' then 1 else 0)
  | [] => 0

/-- Every line break of the command is one LF after the CRLF/CR rewrite: no
line is joined, none is added. -/
theorem lines_kept : ∀ l, (crlf l).count '\n' = breaks l := by
  intro l
  induction l using crlf.induct with
  | case1 t ih => simp [crlf, breaks, ih]
  | case2 t h ih => rw [crlf.eq_2 t h, breaks.eq_2 t h]; simp [ih]
  | case3 c t h1 h2 ih =>
    rw [crlf.eq_3 c t h1 h2, breaks.eq_3 c t h1 h2, List.count_cons, ih]
    by_cases hc : c = '\n' <;> simp [hc]
  | case4 => rfl

end Samaritan.Paste
