import LayerParser
/-! Concrete inputs testing the "?" help text.
Each `example` is checked by the Lean kernel. -/
namespace LayerParser
open Layer

def B  : Option Frame := some ⟨true, none⟩      -- bright (contrast) frame
def D  : Option Frame := some ⟨false, none⟩     -- dark, no stripes
def Sx : Option Frame := some ⟨false, some .X⟩  -- faint frame with X stripes
def Bx : Option Frame := some ⟨true, some .X⟩   -- bright frame with X stripes
def G  : Option Frame := none                   -- alignment gap

/-- A stripe pair is shared by two frames, so the frame after `Sx`/`Bx` must be measured.
In that partner frame the stripes make it metal-like even if it is written `D`. -/
def valid : Input → Bool
  | [] => true
  | some ⟨_, some _⟩ :: r => (match r with | some _ :: _ => true | _ => false) && valid r
  | _ :: r => valid r

def cases : List (Input × List Layer) := [
  -- F1: frames 2-4 combine brightness and stripes.
  ([D, B, Sx, D, D], [Oxide, Metal, Metal, Metal, Oxide]),
  -- F2: stripe onset after a gap is confirmed when three bright frames follow.
  ([D, G, Sx, Bx, B, B], [Oxide, Oxide, Metal, Metal, Metal, Metal]),
  -- F3: an unconfirmed metal-like signal at the start is DummyM.
  ([B, B, D], [DummyM, DummyM, Oxide]),
  -- F4: a provisional blip keeps its label inside the Via gap.
  ([B, B, B, D, B, D, B, B, B], [Metal, Metal, Metal, Via, DummyM, Via, Metal, Metal, Metal]),
  -- Alignment gaps do not count as positives or split a measured streak.
  ([G, B, G, B], [Oxide, DummyM, DummyM, DummyM]),
  ([G, B, G, B, B], [Oxide, Metal, Metal, Metal, Metal]),
  ([B, B, B, D, B, G, D, B, B, B], [Metal, Metal, Metal, Via, DummyM, Via, Via, Metal, Metal, Metal]),
  -- Documented: a stripe-only onset creates no Via.
  ([B, B, B, D, Sx, D], [Metal, Metal, Metal, Oxide, Metal, Metal]),
  -- DummyM is provisional: the same profile before and after one more frame.
  ([B, B, B, D, B, B], [Metal, Metal, Metal, Oxide, DummyM, DummyM]),
  ([B, B, B, D, B, B, B], [Metal, Metal, Metal, Via, Metal, Metal, Metal])]

example : cases.all (fun c => valid c.1 && parse c.1 == c.2) = true := by decide

example : parseFrom .Metal [D, D, B, B, B] = [Metal, Oxide, Metal, Metal, Metal] := by decide

end LayerParser
