/-!
# `[y]` guarded Enter (`src/lib/pane-enter-guard.ts`)

`[y]` presses Enter in the operator's pane for the command `[p]` just
pasted. Enter runs whatever sits at the prompt, so `checkEnterSafe` must
refuse unless the pane is exactly as the paste left it. `commandFinished`
decides when the command `[y]` started is done, so `[v]` verifies its whole
output and not half of it.

The model copies both functions, refusal messages included (the vector test
compares the messages too). `normalizePromptRow` is modelled with
JavaScript's `\s` and `\d` character classes.

| Theorem | Statement |
|---|---|
| `safe_iff` | Enter is sent if and only if the pane is the same live pane, accepts input, is not in a mode, is not synchronized, runs the same program, printed nothing, and its cursor, scrollback and prompt line are unchanged. |
| `safe_unchanged` | Equivalently: the pane state is the armed snapshot, field for field (with the four refusal flags off). |
| `done_after_output` | `commandFinished` says `prompt` or `quiet` only after output arrived after Enter, 300 ms of quiet, with the shell back in front. |
| `quiet_waits` | The `quiet` fallback needs 3 s of quiet. |
| `prompt_matches` | `prompt` needs the pre-paste prompt row back (digits and spacing ignored). |
-/

namespace Samaritan.EnterGuard

structure PaneState where
  paneId : String
  dead : Bool
  inMode : Bool
  synchronized : Bool
  inputOff : Bool
  currentCommand : String
  cursorX : Nat
  cursorY : Nat
  historySize : Nat
  cursorLine : String
  deriving DecidableEq, Repr

structure ArmedEnter where
  command : String
  state : PaneState
  offset : Nat

/-- `checkEnterSafe(armed, now, offsetNow)`: the refusal reason, or `none`. -/
def checkEnterSafe (armed : ArmedEnter) (now : Option PaneState) (offsetNow : Nat) :
    Option String :=
  match now with
  | none => some "the pane is gone or tmux is not reachable"
  | some now =>
    let was := armed.state
    if now.paneId ≠ was.paneId then
      some s!"the target is now a different pane ({now.paneId}, pasted into {was.paneId})"
    else if now.dead then some "the pane is dead"
    else if now.inMode then some "the pane is in copy/view mode — leave it (q) first"
    else if now.synchronized then
      some "synchronize-panes is on — Enter would reach every pane in the window"
    else if now.inputOff then some "the pane has input disabled (select-pane -d)"
    else if now.currentCommand ≠ was.currentCommand then
      some s!"the pane now runs {if now.currentCommand = "" then "another program" else now.currentCommand}, not {was.currentCommand}"
    else if offsetNow ≠ armed.offset then
      some "the pane printed output since the paste (typed, edited or already run)"
    else if now.cursorX ≠ was.cursorX ∨ now.cursorY ≠ was.cursorY ∨
        now.historySize ≠ was.historySize ∨ now.cursorLine ≠ was.cursorLine then
      some "the prompt changed since the paste"
    else none

/-- Enter is sent exactly when every guard holds. -/
theorem safe_iff (armed : ArmedEnter) (now : Option PaneState) (off : Nat) :
    checkEnterSafe armed now off = none ↔
      ∃ s, now = some s ∧ s.paneId = armed.state.paneId ∧ s.dead = false ∧
        s.inMode = false ∧ s.synchronized = false ∧ s.inputOff = false ∧
        s.currentCommand = armed.state.currentCommand ∧ off = armed.offset ∧
        s.cursorX = armed.state.cursorX ∧ s.cursorY = armed.state.cursorY ∧
        s.historySize = armed.state.historySize ∧ s.cursorLine = armed.state.cursorLine := by
  cases now with
  | none => simp [checkEnterSafe]
  | some s =>
    simp only [checkEnterSafe, Option.some.injEq, exists_eq_left']
    by_cases h1 : s.paneId = armed.state.paneId
    case neg => simp [h1]
    by_cases h2 : s.dead = true
    · simp [h1, h2]
    by_cases h3 : s.inMode = true
    · simp [h1, h2, h3]
    by_cases h4 : s.synchronized = true
    · simp [h1, h2, h3, h4]
    by_cases h5 : s.inputOff = true
    · simp [h1, h2, h3, h4, h5]
    by_cases h6 : s.currentCommand = armed.state.currentCommand
    case neg => simp [h1, h2, h3, h4, h5, h6]
    by_cases h7 : off = armed.offset
    case neg => simp [h1, h2, h3, h4, h5, h6, h7]
    simp only [Bool.not_eq_true] at h2 h3 h4 h5
    simp only [h1, h2, h3, h4, h5, h6, h7, ne_eq, not_true_eq_false, if_false,
      Bool.false_eq_true, true_and]
    by_cases h8 : s.cursorX ≠ armed.state.cursorX ∨ s.cursorY ≠ armed.state.cursorY ∨
        s.historySize ≠ armed.state.historySize ∨ s.cursorLine ≠ armed.state.cursorLine
    · simp only [h8, if_true, reduceCtorEq, false_iff]
      intro ⟨a, b, c, d⟩
      rcases h8 with h | h | h | h <;> contradiction
    · simp only [h8, if_false, true_iff]
      simp only [ne_eq, not_or, Decidable.not_not] at h8
      exact h8

/-- Enter is only sent to the snapshot the paste left behind. -/
theorem safe_unchanged (armed : ArmedEnter) (s : PaneState) (off : Nat)
    (h : checkEnterSafe armed (some s) off = none) :
    s = { armed.state with dead := false, inMode := false, synchronized := false,
                           inputOff := false } ∧ off = armed.offset := by
  obtain ⟨s', hs, h1, h2, h3, h4, h5, h6, h7, h8, h9, h10, h11⟩ := (safe_iff armed _ off).mp h
  cases hs
  refine ⟨?_, h7⟩
  cases s
  simp_all

/-! ## When has the command finished? -/

def FINISH_QUIET_MS : Nat := 300
def FINISH_FALLBACK_QUIET_MS : Nat := 3000

structure RunWatch where
  promptRow : Option String
  shell : String
  offsetAtEnter : Nat

inductive Finished where
  | running | prompt | quiet | gone
  deriving DecidableEq, Repr

/-- JavaScript `\s` (WhiteSpace and LineTerminator). -/
def isJsSpace (c : Char) : Bool :=
  let n := c.toNat
  n == 0x09 || n == 0x0A || n == 0x0B || n == 0x0C || n == 0x0D || n == 0x20 ||
  n == 0xA0 || n == 0x1680 || (0x2000 ≤ n && n ≤ 0x200A) || n == 0x2028 ||
  n == 0x2029 || n == 0x202F || n == 0x205F || n == 0x3000 || n == 0xFEFF

def jsTrim (l : List Char) : List Char :=
  ((l.dropWhile isJsSpace).reverse.dropWhile isJsSpace).reverse

theorem length_dropWhile_le (p : Char → Bool) : ∀ (l : List Char), (l.dropWhile p).length ≤ l.length
  | [] => Nat.le_refl _
  | a :: l => by
    simp only [List.dropWhile_cons]
    split
    · have := length_dropWhile_le p l; simp; omega
    · exact Nat.le_refl _

/-- `/\s+/g → ' '`. -/
def collapse : List Char → List Char
  | [] => []
  | c :: t =>
    if isJsSpace c then ' ' :: collapse (t.dropWhile isJsSpace) else c :: collapse t
termination_by l => l.length
decreasing_by
  all_goals simp_wf
  · have := length_dropWhile_le isJsSpace t; omega

/-- `normalizePromptRow`: trim, every digit to `0`, spacing collapsed. -/
def normalizePromptRow (row : String) : String :=
  String.ofList (collapse ((jsTrim row.toList).map (fun c => if c.isDigit then '0' else c)))

def hasText (row : String) : Bool := !(jsTrim row.toList).isEmpty

def promptBack (watch : RunWatch) (now : PaneState) : Bool :=
  match watch.promptRow with
  | none => false
  | some row => hasText row && normalizePromptRow now.cursorLine == normalizePromptRow row

/-- `commandFinished(watch, now, offsetNow, quietMs)`. -/
def commandFinished (watch : RunWatch) (now : Option PaneState) (offsetNow quietMs : Nat) :
    Finished :=
  match now with
  | none => .gone
  | some now =>
    if offsetNow ≤ watch.offsetAtEnter ∨ quietMs < FINISH_QUIET_MS then .running
    else if now.currentCommand ≠ watch.shell then .running
    else if promptBack watch now then .prompt
    else if quietMs ≥ FINISH_FALLBACK_QUIET_MS then .quiet
    else .running

/-- Done only after output arrived after Enter, then 300 ms of quiet, with
the shell back in front. -/
theorem done_after_output (watch : RunWatch) (now : Option PaneState) (off q : Nat)
    (h : commandFinished watch now off q = .prompt ∨ commandFinished watch now off q = .quiet) :
    ∃ s, now = some s ∧ off > watch.offsetAtEnter ∧ q ≥ FINISH_QUIET_MS ∧
      s.currentCommand = watch.shell := by
  cases now with
  | none => simp [commandFinished] at h
  | some s =>
    refine ⟨s, rfl, ?_⟩
    simp only [commandFinished] at h
    by_cases h1 : off ≤ watch.offsetAtEnter ∨ q < FINISH_QUIET_MS
    · simp [h1] at h
    · by_cases h2 : s.currentCommand ≠ watch.shell
      · simp [h1, h2] at h
      · refine ⟨by omega, by omega, by simpa using h2⟩

/-- The `quiet` fallback needs 3 s without output. -/
theorem quiet_waits (watch : RunWatch) (now : Option PaneState) (off q : Nat)
    (h : commandFinished watch now off q = .quiet) : q ≥ FINISH_FALLBACK_QUIET_MS := by
  cases now with
  | none => simp [commandFinished] at h
  | some s =>
    simp only [commandFinished] at h
    by_cases h1 : off ≤ watch.offsetAtEnter ∨ q < FINISH_QUIET_MS
    · simp [h1] at h
    by_cases h2 : s.currentCommand ≠ watch.shell
    · simp [h1, h2] at h
    by_cases h3 : promptBack watch s = true
    · simp [h1, h2, h3] at h
    by_cases h4 : q ≥ FINISH_FALLBACK_QUIET_MS
    · exact h4
    · simp [h1, h2, h3, h4] at h

/-- `prompt` needs the bare prompt row from before the paste back. -/
theorem prompt_matches (watch : RunWatch) (s : PaneState) (off q : Nat)
    (h : commandFinished watch (some s) off q = .prompt) :
    ∃ row, watch.promptRow = some row ∧ hasText row = true ∧
      normalizePromptRow s.cursorLine = normalizePromptRow row := by
  simp only [commandFinished] at h
  have hp : promptBack watch s = true := by
    by_cases h1 : off ≤ watch.offsetAtEnter ∨ q < FINISH_QUIET_MS
    · simp [h1] at h
    by_cases h2 : s.currentCommand ≠ watch.shell
    · simp [h1, h2] at h
    by_cases h3 : promptBack watch s = true
    · exact h3
    by_cases h4 : q ≥ FINISH_FALLBACK_QUIET_MS
    · simp [h1, h2, h3, h4] at h
    · simp [h1, h2, h3, h4] at h
  unfold promptBack at hp
  split at hp
  · simp at hp
  · next row hrow =>
    simp only [Bool.and_eq_true, beq_iff_eq] at hp
    exact ⟨row, hrow, hp.1, hp.2⟩

end Samaritan.EnterGuard
