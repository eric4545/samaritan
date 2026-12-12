/-!
# Resume keeps the return stack (`pendingReturns`, `src/lib/resume-state.ts`)

The run loop keeps a return stack `returns: ReturnFrame[]` (innermost last)
for `needs` detours and `[b]` re-run only: `{to, revisiting}` means "once the
loop is past `revisiting`, go back to `to`". At the top of each step the
loop settles the stack (run.ts):

```ts
while (returns.length > 0 && i > returns.at(-1).revisiting) {
  const frame = returns.pop()
  if (i > frame.to) continue            // jumped past it: dropped
  if (i === frame.to) { emit rerun_return; continue }   // back already
  returnToStep(frame.to); emit rerun_return; i = frame.to; continue stepLoop
}
```

Navigation events (`needs_goto`, `rerun`, `rerun_return`, `back`, `jump`)
record `return_stack`. `resume` calls `pendingReturns(events, startIndex)`:
the last such event's stack, keeping frames with `revisiting >= startIndex`
and `to > revisiting`.

The model keeps the stack top-first (`f :: rest`, `f` = `returns.at(-1)`);
the recorded array is its `reverse`.

| Theorem | Statement |
|---|---|
| `settle_settled` | After the loop top, every frame is still ahead of the loop and frames stay linked (each one returns to a step at or before the next frame's detour). |
| `settle_forward` | Settling never moves the loop backward. |
| `push_settled` | Starting a detour (`needs` prerequisite, `[b]` re-run only) keeps the stack settled. |
| `pending_of_settled` | `pendingReturns`' filter keeps a settled stack unchanged. |
| `pending_matches_settle` | When settling does not navigate (no `rerun_return` to a later step), the filter drops exactly the frames the loop drops. |
| `resume_restores` | If the last navigation event recorded a settled stack, `resume` gets that exact stack back: an aborted run and an uninterrupted one continue from the same state. |
-/

namespace Samaritan.Resume

structure Frame where
  to : Nat
  revisiting : Nat
  needs : Bool
  deriving DecidableEq, Repr

/-- The loop-top `while`, on a top-first stack: where the loop continues and
the stack it continues with. -/
def settle : Nat → List Frame → Nat × List Frame
  | i, [] => (i, [])
  | i, f :: fs =>
    if f.revisiting < i then
      if f.to < i then settle i fs
      else if f.to = i then settle i fs
      else settle f.to fs
    else (i, f :: fs)

/-- Frames are linked: each detour returns to a step at or before the
detour of the frame below it, and each frame returns forward. -/
def Linked : List Frame → Prop
  | [] => True
  | [f] => f.revisiting < f.to
  | f :: g :: rest => f.revisiting < f.to ∧ f.to ≤ g.revisiting ∧ Linked (g :: rest)

/-- Linked, and the top frame's detour is at or after the loop's step. -/
def Settled (i : Nat) (stk : List Frame) : Prop :=
  Linked stk ∧ ∀ f, stk.head? = some f → i ≤ f.revisiting

theorem linked_tail {f : Frame} {fs : List Frame} (h : Linked (f :: fs)) : Linked fs := by
  cases fs with
  | nil => trivial
  | cons g rest => exact h.2.2

theorem linked_head {f : Frame} {fs : List Frame} (h : Linked (f :: fs)) :
    f.revisiting < f.to := by
  cases fs with
  | nil => exact h
  | cons g rest => exact h.1

theorem linked_next {f g : Frame} {fs : List Frame} (h : Linked (f :: g :: fs)) :
    f.to ≤ g.revisiting := h.2.1

/-- In a settled stack every frame is ahead of the loop and returns forward. -/
theorem settled_all : ∀ {i : Nat} {stk : List Frame}, Settled i stk →
    ∀ f, f ∈ stk → i ≤ f.revisiting ∧ f.revisiting < f.to
  | _, [], _, _, hf => absurd hf (List.not_mem_nil)
  | i, g :: rest, ⟨hl, hh⟩, f, hf => by
    have hg : i ≤ g.revisiting := hh g rfl
    rcases List.mem_cons.mp hf with h | h
    · subst h; exact ⟨hg, linked_head hl⟩
    · cases rest with
      | nil => exact absurd h (List.not_mem_nil)
      | cons g' rest' =>
        have hnext : Settled g.to (g' :: rest') :=
          ⟨linked_tail hl, fun f' hf' => by
            simp at hf'; subst hf'; exact linked_next hl⟩
        have := settled_all hnext f h
        have hgt := linked_head hl
        exact ⟨by omega, this.2⟩

theorem settle_settled : ∀ (i : Nat) (stk : List Frame), Linked stk →
    Settled (settle i stk).1 (settle i stk).2
  | i, [], _ => ⟨trivial, by simp [settle]⟩
  | i, f :: fs, hl => by
    unfold settle
    by_cases hr : f.revisiting < i
    · simp only [hr, if_true]
      by_cases ht : f.to < i
      · simp only [ht, if_true]; exact settle_settled i fs (linked_tail hl)
      · simp only [ht, if_false]
        by_cases he : f.to = i
        · simp only [he, if_true]; exact settle_settled i fs (linked_tail hl)
        · simp only [he, if_false]; exact settle_settled f.to fs (linked_tail hl)
    · simp only [hr, if_false]
      exact ⟨hl, fun g hg => by simp at hg; subst hg; omega⟩

theorem settle_forward : ∀ (i : Nat) (stk : List Frame), i ≤ (settle i stk).1
  | i, [] => by simp [settle]
  | i, f :: fs => by
    unfold settle
    by_cases hr : f.revisiting < i
    · simp only [hr, if_true]
      by_cases ht : f.to < i
      · simp only [ht, if_true]; exact settle_forward i fs
      · simp only [ht, if_false]
        by_cases he : f.to = i
        · simp only [he, if_true]; exact settle_forward i fs
        · simp only [he, if_false]
          have := settle_forward f.to fs; omega
    · simp [hr]

/-- A detour from step `i` to an earlier step `t`. -/
theorem push_settled {i t : Nat} {stk : List Frame} (needs : Bool) (h : Settled i stk)
    (ht : t < i) : Settled t (⟨i, t, needs⟩ :: stk) := by
  refine ⟨?_, fun f hf => by simp at hf; subst hf; exact Nat.le_refl _⟩
  cases stk with
  | nil => exact ht
  | cons g rest => exact ⟨ht, h.2 g rfl, h.1⟩

/-- `pendingReturns`' frame filter. -/
def keep (start : Nat) (f : Frame) : Bool :=
  decide (f.revisiting ≥ start ∧ f.to > f.revisiting)

theorem pending_of_settled {i : Nat} {stk : List Frame} (h : Settled i stk) :
    stk.filter (keep i) = stk := by
  rw [List.filter_eq_self]
  intro f hf
  have := settled_all h f hf
  simp [keep]; omega

theorem pending_matches_settle : ∀ (i : Nat) (stk : List Frame), Linked stk →
    (settle i stk).1 = i → stk.filter (keep i) = (settle i stk).2
  | i, [], _, _ => by simp [settle]
  | i, f :: fs, hl, hidx => by
    unfold settle at hidx ⊢
    by_cases hr : f.revisiting < i
    · simp only [hr, if_true] at hidx ⊢
      have hdrop : keep i f = false := by simp [keep]; omega
      rw [List.filter_cons, hdrop]; simp only [Bool.false_eq_true, if_false]
      by_cases ht : f.to < i
      · simp only [ht, if_true] at hidx ⊢; exact pending_matches_settle i fs (linked_tail hl) hidx
      · simp only [ht, if_false] at hidx ⊢
        by_cases he : f.to = i
        · simp only [he, if_true] at hidx ⊢
          exact pending_matches_settle i fs (linked_tail hl) hidx
        · simp only [he, if_false] at hidx ⊢
          have := settle_forward f.to fs
          omega
    · simp only [hr, if_false] at hidx ⊢
      exact pending_of_settled ⟨hl, fun g hg => by simp at hg; subst hg; omega⟩

/-! ## The events `resume` reads -/

/-- An `events.jsonl` line, as far as `pendingReturns` looks at it. -/
structure Event where
  type : String
  action : String
  context : Bool
  /-- `return_stack` when it is an array (innermost frame last). -/
  stack : Option (List Frame)
  deriving Repr

def navActions : List String := ["needs_goto", "rerun", "rerun_return", "back", "jump"]

def isNav (e : Event) : Bool :=
  e.type == "user_input" && !e.context && navActions.contains e.action

/-- `pendingReturns(events, startIndex)`. -/
def pendingReturns (events : List Event) (start : Nat) : List Frame :=
  match events.reverse.find? isNav with
  | none => []
  | some e =>
    match e.stack with
    | none => []
    | some s => s.filter (keep start)

/-- The last navigation event recorded a settled stack (innermost last, as
`returnStack()` writes it): `resume` at that step gets the same stack. -/
theorem resume_restores (pre post : List Event) (e : Event) (i : Nat) (stk : List Frame)
    (hnav : isNav e = true) (hstack : e.stack = some stk.reverse)
    (hpost : ∀ e', e' ∈ post → isNav e' = false) (hs : Settled i stk) :
    pendingReturns (pre ++ e :: post) i = stk.reverse := by
  have hfind : (pre ++ e :: post).reverse.find? isNav = some e := by
    rw [List.reverse_append, List.reverse_cons, List.append_assoc, List.find?_append]
    have hnone : post.reverse.find? isNav = none := by
      rw [List.find?_eq_none]; intro x hx; simp [hpost x (List.mem_reverse.mp hx)]
    rw [hnone]; simp [hnav]
  simp only [pendingReturns, hfind, hstack]
  rw [List.filter_reverse, pending_of_settled hs]

end Samaritan.Resume
