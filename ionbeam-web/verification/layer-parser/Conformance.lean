import LayerParser
/-! Reads one case per line on stdin and prints the model's labels and metal numbers.
A frame is `-` (unmeasured) or bright(0/1) followed by pair(n/x/y). -/
open LayerParser

def frame (t : String) : Option Frame :=
  if t == "-" then none else
    some ⟨t.startsWith "1",
      if t.endsWith "x" then some .X else if t.endsWith "y" then some .Y else none⟩

def code : Layer → String
  | .Oxide => "O" | .DummyM => "D" | .Metal => "M" | .Via => "V"

def layerFrom (t : String) : Layer := if t == "M" then .Metal else .Oxide

partial def main : IO Unit := do
  let stdin ← IO.getStdin
  repeat do
    let line ← stdin.getLine
    if line.isEmpty then break
    let fields := (line.trimRight.splitOn " ").filter (· != "")
    let startLayer := layerFrom (fields.headD "O")
    let inp : Input := fields.drop 1 |>.map frame
    let parsed := parseFrom startLayer inp
    let layers := String.join (parsed.map code)
    let nums := (numbersFrom 8 none (parsed.zip (evidence inp))).map (fun | some n => toString n | none => ".")
    IO.println s!"{layers} {",".intercalate nums}"
