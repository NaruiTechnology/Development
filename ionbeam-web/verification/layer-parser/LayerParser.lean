/-!
# Model of the Profile layer parser

Mirrors `profileMetalEvidenceSeries` (frontend/src/lib/profileGray.ts) and
`profileLayerTypes` / `profileMetalNumbers` (frontend/src/lib/layerType.ts).

Abstraction boundary: the pixel arithmetic is not modelled. Each measured frame is
reduced to the two facts the classifier consumes. `conformance.test.mjs` checks this
model against the real TypeScript on random inputs.
-/
namespace LayerParser

inductive Axis | X | Y
  deriving DecidableEq, Repr

structure Frame where
  /-- `profileMetalContrast(sample).metalLike` -/
  bright : Bool
  /-- `stripePair(samples, i)`: stripes shared by this frame and the next. -/
  pair : Option Axis
  deriving Repr, DecidableEq

/-- `none` is a frame without a measurement (alignment gap, legacy sample). -/
abbrev Input := List (Option Frame)

structure Ev where
  metalLike : Bool
  onset : Bool
  stripe : Option Axis
  contrastConfirmed : Bool
  confirmed : Bool
  /-- No measured frame precedes this one. -/
  first : Bool
  deriving Repr, DecidableEq

/-- Consecutive bright measurements starting here; unmeasured frames are skipped. -/
def lead : Input → Nat
  | [] => 0
  | none :: r => lead r
  | some f :: r => if f.bright then lead r + 1 else 0

/-- Count both ends of a stripe pair. Missing frames do not break a measured streak. -/
def metalLead : Option Axis → Input → Nat
  | _, [] => 0
  | _, none :: r => metalLead none r
  | prev, some f :: r =>
    if f.bright || (prev.orElse (fun _ => f.pair)).isSome then metalLead f.pair r + 1 else 0

structure Scan where
  i : Nat := 0
  p1 : Option Axis := none        -- axes[i-1]
  p2 : Option Axis := none        -- axes[i-2]
  prevMetal : Option Bool := none -- previous measured frame's metalLike
  prevIdx : Option Nat := none

def mkEv (s : Scan) (f : Frame) (rest : Input) : Ev :=
  let stripe := s.p1.orElse (fun _ => f.pair)
  let rotated := f.pair.isSome && s.p1.isNone && s.p2.isSome && s.p2 != f.pair
  let metalLike := f.bright || stripe.isSome
  let onset := metalLike && (s.prevMetal == some false || rotated)
  let first := s.prevIdx.isNone
  let stripeConfirmed :=
    f.pair.isSome && (first || (onset && s.prevIdx == some (s.i - 1)))
  let cc := decide (3 ≤ lead (some f :: rest))
  { metalLike, onset, stripe, contrastConfirmed := cc,
    confirmed := decide (3 ≤ metalLead s.p1 (some f :: rest)) || stripeConfirmed, first }

def evidenceFrom : Scan → Input → List (Option Ev)
  | _, [] => []
  | s, none :: r =>
      none :: evidenceFrom { s with i := s.i + 1, p2 := s.p1, p1 := none } r
  | s, some f :: r =>
      let e := mkEv s f r
      some e :: evidenceFrom
        { i := s.i + 1, p2 := s.p1, p1 := f.pair,
          prevMetal := some e.metalLike, prevIdx := some s.i } r

def evidence (inp : Input) : List (Option Ev) := evidenceFrom {} inp

inductive Layer | Oxide | DummyM | Metal | Via
  deriving DecidableEq, Repr

structure Entry where
  ev : Option Ev
  layer : Layer

/-- Length of the gap back to the upper plane or nearest provisional run, if it holds a measured
non-metal frame. The list is most-recent-first. -/
def gapLen : List Entry → Bool → Option Nat
  | [], _ => none
  | ⟨none, _⟩ :: r, c => (gapLen r c).map (· + 1)
  | ⟨some e, l⟩ :: r, c =>
      if e.metalLike then
        if !c then none
        else if l == .Metal || !(r.any (fun x => x.layer == .Metal)) then some 0
        else (gapLen r true).map (· + 1)
      else (gapLen r true).map (· + 1)

def paintVia : Nat → List Entry → List Entry
  | 0, l => l
  | _, [] => []
  | n + 1, x :: r => { x with layer := if x.ev.any (·.metalLike) then x.layer else .Via } :: paintVia n r

structure St where
  hist : List Entry := []   -- most recent first
  cur : Layer := .Oxide
  first : Bool := false

/-- The branch that labels a frame Metal. -/
def anchors (e : Ev) : Bool := e.confirmed && (e.onset || e.first)

def step (s : St) : Option Ev → St
  | frame =>
    if s.first then
      { hist := ⟨frame, s.cur⟩ :: s.hist, cur := s.cur, first := false }
    else match frame with
    | none => { s with hist := ⟨none, s.cur⟩ :: s.hist }
    | some e =>
      if anchors e then
        let hist :=
          if e.stripe.isSome && !e.contrastConfirmed then s.hist
          else match gapLen s.hist false with
            | some k => paintVia k s.hist
            | none => s.hist
        { hist := ⟨some e, .Metal⟩ :: hist, cur := .Metal }
      else
        let cur := if !e.metalLike then .Oxide else if e.onset || e.first then .DummyM else s.cur
        { hist := ⟨some e, cur⟩ :: s.hist, cur }

def runFrom (startLayer : Layer) (evs : List (Option Ev)) : St :=
  evs.foldl step { cur := startLayer, first := true }

def run (evs : List (Option Ev)) : St := evs.foldl step {}

def layersOf (evs : List (Option Ev)) : List Layer :=
  (run evs).hist.reverse.map (·.layer)

def parseFrom (startLayer : Layer) (inp : Input) : List Layer :=
  (runFrom startLayer (evidence inp)).hist.reverse.map (·.layer)

def parse (inp : Input) : List Layer := layersOf (evidence inp)

/-- `profileMetalNumbers`. -/
def numbersFrom : Nat → Option Nat → List (Layer × Option Ev) → List (Option Nat)
  | _, _, [] => []
  | next, cur, (l, e) :: r =>
    let restart := match e with
      | some e => e.onset && e.confirmed
      | none => false
    let cur := if restart then none else cur
    if l != .Metal then none :: numbersFrom next none r
    else match cur with
      | some c => some c :: numbersFrom next (some c) r
      | none =>
        if next > 0 then some next :: numbersFrom (next - 1) (some next) r
        else none :: numbersFrom next none r

def numbers (startMetal : Nat) (inp : Input) : List (Option Nat) :=
  numbersFrom startMetal none ((parse inp).zip (evidence inp))

end LayerParser
