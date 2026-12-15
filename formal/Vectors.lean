import Samaritan

/-!
# Golden vectors

`lake exe vectors` writes `vectors/*.json`: pseudo-random inputs (a fixed
seed, so the files are reproducible) and what the PROVED Lean model returns
for each. `tests/formal/*.test.ts` feeds the same inputs to the real
TypeScript functions and requires the same answers. A proof says the model
is right; the vectors say the code is the model.
-/

open Samaritan

/-! ## A small JSON writer -/

inductive J where
  | num (n : Nat)
  | str (s : String)
  | bool (b : Bool)
  | null
  | arr (xs : List J)
  | obj (kvs : List (String × J))

instance : Inhabited J := ⟨.null⟩
deriving instance Inhabited for Merge.Status
deriving instance Inhabited for Executor.Status

def hex4 (n : Nat) : String :=
  let d := fun (k : Nat) => "0123456789abcdef".toList.getD k '0'
  String.ofList [d (n / 4096 % 16), d (n / 256 % 16), d (n / 16 % 16), d (n % 16)]

def escChar (c : Char) : String :=
  if c = '"' then "\\\""
  else if c = '\\' then "\\\\"
  else if c = '\n' then "\\n"
  else if c = '\r' then "\\r"
  else if c = '\t' then "\\t"
  else if c.toNat < 0x20 then "\\u" ++ hex4 c.toNat
  else c.toString

partial def J.render : J → String
  | .num n => toString n
  | .str s => "\"" ++ String.join (s.toList.map escChar) ++ "\""
  | .bool b => if b then "true" else "false"
  | .null => "null"
  | .arr xs => "[" ++ ",".intercalate (xs.map J.render) ++ "]"
  | .obj kvs => "{" ++ ",".intercalate (kvs.map fun (k, v) => J.render (.str k) ++ ":" ++ v.render) ++ "}"

def nums (l : List Nat) : J := .arr (l.map .num)

/-! ## A reproducible generator -/

structure Rng where
  s : Nat

def Rng.next (r : Rng) : Rng := ⟨(r.s * 6364136223846793005 + 1442695040888963407) % 18446744073709551616⟩

/-- A number in `[0, k)` (0 when `k = 0`). -/
def Rng.below (r : Rng) (k : Nat) : Nat × Rng :=
  let r' := r.next
  (if k = 0 then 0 else (r'.s / 8589934592) % k, r')

abbrev Gen := StateM Rng

def below (k : Nat) : Gen Nat := modifyGet fun r => r.below k
def coin : Gen Bool := do return (← below 2) = 1
def pick {α} [Inhabited α] (xs : List α) : Gen α := do return xs.getD (← below xs.length) default

def listOf {α} (len : Nat) (g : Gen α) : Gen (List α) := do
  let mut out := []
  for _ in List.range len do
    out := out ++ [← g]
  return out

/-- A random subset of `cands` (no duplicates), in random order. -/
def subsetOf (cands : List Nat) (maxLen : Nat) : Gen (List Nat) := do
  let len ← below (maxLen + 1)
  let mut pool := cands
  let mut out := []
  for _ in List.range len do
    if pool.isEmpty then break
    let k ← below pool.length
    let x := pool.getD k 0
    out := out ++ [x]
    pool := pool.erase x
  return out

def cases {α} (count : Nat) (g : Gen α) (seed : Nat) : List α :=
  (listOf count g |>.run ⟨seed⟩).1

/-! ## needs: `prerequisitesToRun` -/

def needsCase : Gen J := do
  let n := (← below 8) + 1
  let backward ← coin
  let mut needs : List (List Nat) := []
  for k in List.range n do
    let cands := if backward then List.range k else (List.range n).filter (· ≠ k)
    needs := needs ++ [← subsetOf cands 3]
  let sat ← listOf n coin
  let i ← below n
  let g : Needs.Graph := fun k => needs.getD k []
  let s : Needs.Sat := fun k => sat.getD k false
  return .obj [("n", .num n), ("needs", .arr (needs.map nums)),
    ("satisfied", .arr (sat.map .bool)), ("index", .num i),
    ("expected", nums (Needs.prerequisitesToRun g s n i))]

/-! ## Stable topological sort and cycles -/

def topoCase : Gen J := do
  let n ← below 9
  let backward ← coin
  let mut deps : List (List Nat) := []
  for k in List.range n do
    let cands := if backward then List.range k else (List.range n).filter (· ≠ k)
    deps := deps ++ [← subsetOf cands 3]
  let d : TopoSort.Deps := fun k => deps.getD k []
  return .obj [("n", .num n), ("needs", .arr (deps.map nums)),
    ("sorted", nums (TopoSort.sortSteps d n)), ("cycle", nums (TopoSort.remainder d n))]

/-! ## Rollback order -/

partial def treeJson : Rollback.Tree → J
  | .node c subs => .obj [("count", .num c), ("subs", .arr (subs.map treeJson))]

def genTree : Nat → Gen Rollback.Tree
  | 0 => do return .node (← below 3) []
  | d + 1 => do
    let c ← below 3
    let k ← below 3
    let subs ← listOf k (genTree d)
    return .node c subs

def tagStr (t : Rollback.Tag) : String := s!"t{t.top}p{t.pos}k{t.k}"

def rollbackCase : Gen J := do
  let n ← below 5
  let trees ← listOf n (do genTree (← below 3))
  let tree : Nat → Rollback.Tree := fun k => trees.getD k (.node 0 [])
  let globalCount ← below 3
  let global := (List.range globalCount).map (fun j => s!"g{j}")
  let agg ← coin
  let backward ← coin
  let mut deps : List (List Nat) := []
  for k in List.range n do
    let cands := if backward then List.range k else (List.range n).filter (· ≠ k)
    deps := deps ++ [← subsetOf cands 2]
  let d : TopoSort.Deps := fun k => deps.getD k []
  -- the global entries carry no tag: put them first by hand
  let plan := fun (order : List Nat) =>
    global ++ (if agg then (Rollback.aggregate order tree).map tagStr else [])
  return .obj [("trees", .arr (trees.map treeJson)), ("global", .num globalCount),
    ("aggregate", .bool agg), ("needs", .arr (deps.map nums)),
    ("plan", .arr ((plan (List.range n)).map .str)),
    ("effective", .arr ((plan (TopoSort.sortSteps d n)).map .str))]

/-! ## Resume: `pendingReturns` -/

def frameJson (f : Resume.Frame) : J :=
  .obj ([("to", .num f.to), ("revisiting", .num f.revisiting)] ++
    (if f.needs then [("needs", .bool true)] else []))

def genFrame : Gen Resume.Frame := do
  return ⟨← below 8, ← below 8, ← coin⟩

def genEvent : Gen Resume.Event := do
  let type ← pick ["user_input", "user_input", "user_input", "step_start"]
  let action ← pick (Resume.navActions ++ ["note", "send_to_pane"])
  let context := (← below 4) = 0
  let stack ← do
    if (← below 5) = 0 then pure none
    else pure (some (← listOf (← below 4) genFrame))
  return ⟨type, action, context, stack⟩

def eventJson (e : Resume.Event) : J :=
  .obj ([("type", .str e.type), ("action", .str e.action), ("ts", .str "2026-01-01T00:00:00Z")] ++
    (if e.context then [("context", .str "rollback")] else []) ++
    (match e.stack with
     | some s => [("return_stack", .arr (s.map frameJson))]
     | none => [("return_stack", .str "not-an-array")]))

def resumeCase : Gen J := do
  let events ← listOf (← below 6) genEvent
  let start ← below 8
  return .obj [("events", .arr (events.map eventJson)), ("start", .num start),
    ("expected", .arr ((Resume.pendingReturns events start).map frameJson))]

/-! ## `report merge` -/

def statusStr : Merge.Status → String
  | .pending => "pending" | .skipped => "skipped" | .failed => "failed" | .completed => "completed"

def mergeCase : Gen J := do
  let k := (← below 3) + 1
  let mut folds : List Merge.Fold := []
  let mut tag := 0
  for f in List.range k do
    let idxs ← subsetOf (List.range 5) 4
    let mut recs := []
    for i in idxs do
      let st ← pick [Merge.Status.pending, .skipped, .failed, .completed]
      let by_ ← pick [none, some "earlier"]
      recs := recs ++ [⟨i, st, by_, tag⟩]
      tag := tag + 1
    folds := folds ++ [⟨recs, s!"op{f}"⟩]
  let recJson := fun (r : Merge.Rec) => J.obj [("index", .num r.index),
    ("status", .str (statusStr r.status)), ("tag", .num r.tag),
    ("executed_by", match r.executedBy with | some s => .str s | none => .null)]
  return .obj [
    ("folds", .arr (folds.map fun f => .obj [("operator", .str f.operator),
      ("steps", .arr (f.steps.map recJson))])),
    ("expected", .arr ((Merge.mergeStepRecords folds 4).map recJson))]

/-! ## Executor counters -/

def exStatusStr : Executor.Status → String
  | .pending => "pending" | .running => "running" | .completed => "completed"
  | .failed => "failed" | .skipped => "skipped" | .waiting => "waiting" | .cancelled => "cancelled"

def snapshot (e : Executor.Exec) : J :=
  .obj [("statuses", .arr ((List.range e.n).map fun j => .str (exStatusStr (e.status j)))),
    ("completed", .num (e.cnt .completed)), ("failed", .num (e.cnt .failed)),
    ("skipped", .num (e.cnt .skipped)), ("waiting", .num (e.cnt .waiting)),
    ("current", .num e.current), ("total", .num (Executor.totalSteps e))]

def executorCase : Gen J := do
  let n := (← below 6) + 1
  let excluded ← subsetOf (List.range n) 2
  let excl : Nat → Bool := fun j => excluded.contains j
  let resume ← coin
  let stepIndex ← below n
  let recorded ← listOf n (pick [none, some Executor.Status.completed, some .failed,
    some .skipped, some .pending])
  let upTo ← below (n + 1)
  let reopened ← subsetOf (List.range n) 1
  let mut e := Executor.init n excl
  if resume then
    e := Executor.resumeFromIndex e stepIndex (fun j => recorded.getD j none) upTo reopened
  let mut ops : List J := []
  let mut snaps : List J := [snapshot e]
  for _ in List.range ((← below 10) + 1) do
    let op ← pick ["skip", "complete", "goTo", "revisit", "returnTo", "jump"]
    let k ← if op = "complete" then below n else below (n + 1)
    e := match op with
      | "skip" => Executor.skipStep e k
      | "complete" => Executor.completeStep e k
      | "goTo" => Executor.goToStep e k
      | "revisit" => Executor.revisitStep e k
      | "returnTo" => Executor.returnToStep e k
      | _ => Executor.jumpToStep e k
    ops := ops ++ [.obj [("op", .str op), ("step", .num k)]]
    snaps := snaps ++ [snapshot e]
  let recJ := fun (r : Option Executor.Status) => match r with
    | some s => J.str (exStatusStr s) | none => J.null
  return .obj [("n", .num n), ("excluded", nums excluded),
    ("resume", if resume then .obj [("stepIndex", .num stepIndex),
        ("recorded", .arr (recorded.map recJ)), ("recordedUpTo", .num upTo),
        ("pending", nums reopened)] else .null),
    ("ops", .arr ops), ("snapshots", .arr snaps)]

/-! ## `[y]` guard -/

def paneJson (p : EnterGuard.PaneState) : J :=
  .obj [("paneId", .str p.paneId), ("dead", .bool p.dead), ("inMode", .bool p.inMode),
    ("synchronized", .bool p.synchronized), ("inputOff", .bool p.inputOff),
    ("currentCommand", .str p.currentCommand), ("cursorX", .num p.cursorX),
    ("cursorY", .num p.cursorY), ("historySize", .num p.historySize),
    ("cursorLine", .str p.cursorLine)]

def genPane : Gen EnterGuard.PaneState := do
  return ⟨← pick ["%1", "%2"], false, false, false, false, ← pick ["bash", "zsh", "ssh", ""],
    ← below 3, ← below 3, ← below 3, ← pick ["$ echo hi", "$ ", "# ls"]⟩

def perturb (p : EnterGuard.PaneState) : Gen EnterGuard.PaneState := do
  match ← below 12 with
  | 0 => return { p with paneId := "%9" }
  | 1 => return { p with dead := true }
  | 2 => return { p with inMode := true }
  | 3 => return { p with synchronized := true }
  | 4 => return { p with inputOff := true }
  | 5 => return { p with currentCommand := ← pick ["vim", ""] }
  | 6 => return { p with cursorX := p.cursorX + 1 }
  | 7 => return { p with cursorY := p.cursorY + 1 }
  | 8 => return { p with historySize := p.historySize + 1 }
  | 9 => return { p with cursorLine := p.cursorLine ++ "x" }
  | _ => return p

def guardCase : Gen J := do
  let was ← genPane
  let mut now := was
  for _ in List.range (← below 3) do
    now := ← perturb now
  let gone := (← below 10) = 0
  let offset ← below 3
  let offNow ← if (← below 4) = 0 then below 3 else pure offset
  let armed : EnterGuard.ArmedEnter := ⟨"echo hi", was, offset⟩
  let res := EnterGuard.checkEnterSafe armed (if gone then none else some now) offNow
  return .obj [("armed", .obj [("command", .str "echo hi"), ("state", paneJson was),
      ("offset", .num offset)]),
    ("now", if gone then .null else paneJson now), ("offsetNow", .num offNow),
    ("expected", match res with | some s => .str s | none => .null)]

def promptRows : List String :=
  ["$ ", "user@host:~$ ", "[12:01] $", "[09:59]  $ ", "\t$ ", "", "   ", "> ", "% 3"]

def finishedStr : EnterGuard.Finished → String
  | .running => "running" | .prompt => "prompt" | .quiet => "quiet" | .gone => "gone"

def finishCase : Gen J := do
  let promptRow ← pick ((promptRows.map some) ++ [none])
  let shell ← pick ["bash", "ssh"]
  let offAtEnter ← below 3
  let watch : EnterGuard.RunWatch := ⟨promptRow, shell, offAtEnter⟩
  let base ← genPane
  let now := { base with currentCommand := ← pick ["bash", "ssh", "sleep"],
                         cursorLine := ← pick promptRows }
  let gone := (← below 10) = 0
  let offNow ← below 4
  let quiet ← pick [0, 299, 300, 301, 2999, 3000, 5000]
  let res := EnterGuard.commandFinished watch (if gone then none else some now) offNow quiet
  return .obj [("watch", .obj ([("shell", .str shell), ("offsetAtEnter", .num offAtEnter)] ++
      (match promptRow with | some r => [("promptRow", .str r)] | none => []))),
    ("now", if gone then .null else paneJson now), ("offsetNow", .num offNow),
    ("quietMs", .num quiet), ("expected", .str (finishedStr res))]

/-! ## `[p]` paste text -/

def pasteCase : Gen J := do
  let len ← below 10
  let chars ← listOf len (pick ['a', 'b', ' ', '\r', '\n', '\n', '\\'])
  let s := String.ofList chars
  return .obj [("input", .str s), ("expected", .str (Paste.normalizePasteText s))]

/-! ## Manual numbering and rollback anchors -/

def charsJ (l : List Char) : J := .str (String.ofList l)

def numberingCase : Gen J := do
  let depth := (← below 4) + 1
  let path ← listOf depth (do
    if (← below 5) = 0 then return (← below 800) + 1 else return (← below 30) + 1)
  return .obj [("path", nums path),
    ("dotted", charsJ (Manual.dotted path)),
    ("multiEnv", charsJ (Manual.menv 0 path)),
    ("letters", .arr (path.map fun n => charsJ (Manual.letters (n - 1))))]

/-- `headingSlug` on ASCII text (the vector names are ASCII). -/
def asciiHeadingSlug (s : String) : List Char :=
  (s.toList.map Char.toLower).filterMap fun c =>
    if c = ' ' then some '-'
    else if c.isLower || c.isDigit || c = '_' || c = '-' then some c
    else none

def plainHeading (name : List Char) : String := "Rollback for \"" ++ String.ofList name ++ "\""

def rollbackNames : List String :=
  ["Deploy app", "Deploy-App", "deploy  app", "Deploy app 2", "Deploy_app",
    "deploy app (2)", "Deploy app\" (2", "A-b", "a b", "ab", "AB", "v1.2", "v12"]

def anchorsCase : Gen J := do
  let n := (← below 6) + 1
  let names ← listOf n (pick rollbackNames)
  let st := Manual.assign (fun nm => asciiHeadingSlug (plainHeading nm)) (names.map String.toList)
  return .obj [("names", .arr (names.map .str)),
    ("expected", .arr (st.table.map fun (nm, k, a) => .obj [
      ("name", charsJ nm),
      ("heading", .str (if k = 1 then plainHeading nm else plainHeading nm ++ s!" ({k})")),
      ("anchor", charsJ a)]))]

/-! ## Write the files -/

def write (name : String) (count seed : Nat) (g : Gen J) : IO Unit := do
  let body := J.render (.obj [
    ("generator", .str "formal/Vectors.lean (lake exe vectors)"),
    ("cases", .arr (cases count g seed))])
  IO.FS.writeFile s!"vectors/{name}.json" (body ++ "\n")
  IO.println s!"vectors/{name}.json: {count} cases"

def main : IO Unit := do
  IO.FS.createDirAll "vectors"
  write "needs" 300 1 needsCase
  write "toposort" 300 2 topoCase
  write "rollback" 200 3 rollbackCase
  write "resume" 300 4 resumeCase
  write "merge" 300 5 mergeCase
  write "executor" 300 6 executorCase
  write "enter-guard" 300 7 guardCase
  write "command-finished" 300 8 finishCase
  write "paste" 300 9 pasteCase
  write "numbering" 300 10 numberingCase
  write "rollback-anchors" 300 11 anchorsCase
