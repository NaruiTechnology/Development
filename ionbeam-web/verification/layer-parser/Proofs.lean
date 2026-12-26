import LayerParser
/-! Properties that hold for EVERY input sequence, of any length. -/
namespace LayerParser

/-! ## Facts about the evidence -/

theorem mkEv_wf (s : Scan) (f : Frame) (rest : Input) :
    let e := mkEv s f rest
    (e.confirmed = true → e.metalLike = true) ∧ (e.onset = true → e.metalLike = true) := by
  intro e
  constructor
  · intro h
    simp only [e, mkEv, Bool.or_eq_true, decide_eq_true_eq, Bool.and_eq_true] at h ⊢
    rcases h with h | h
    · apply Classical.byContradiction
      intro hn
      simp only [metalLead, Bool.or_eq_true, if_neg hn] at h
      omega
    · right
      have hp := h.1
      cases hs : s.p1 <;> simp [Option.orElse, hp]
  · intro h
    simp only [e, mkEv, Bool.and_eq_true] at h ⊢
    exact h.1

/-- Any three measured positives, including stripe partners, suffice. -/
theorem three_confirm (s : Scan) (f : Frame) (rest : Input)
    (h : 3 ≤ metalLead s.p1 (some f :: rest)) :
    (mkEv s f rest).confirmed = true := by
  simp [mkEv, h]

/-- A provisional start is labelled immediately, even after leading gaps. -/
theorem provisional_start (s : St) (e : Ev) (hm : e.metalLike = true)
    (hs : (e.first || e.onset) = true) (hc : e.confirmed = false) :
    (step s (some e)).cur = .DummyM := by
  simp [step, anchors, hc, hm, Bool.or_comm e.onset e.first, hs]

def WF (e : Ev) : Prop :=
  (e.confirmed = true → e.metalLike = true) ∧ (e.onset = true → e.metalLike = true)

theorem evidenceFrom_wf : ∀ (inp : Input) (s : Scan) (e : Ev),
    some e ∈ evidenceFrom s inp → WF e
  | [], _, _, h => by simp [evidenceFrom] at h
  | none :: r, s, e, h => by
      simp only [evidenceFrom, List.mem_cons, reduceCtorEq, false_or] at h
      exact evidenceFrom_wf r _ e h
  | some f :: r, s, e, h => by
      simp only [evidenceFrom, List.mem_cons, Option.some.injEq] at h
      rcases h with h | h
      · subst h; exact mkEv_wf s f r
      · exact evidenceFrom_wf r _ e h

theorem evidence_wf (inp : Input) (e : Ev) (h : some e ∈ evidence inp) : WF e :=
  evidenceFrom_wf inp {} e h

theorem evidence_length : ∀ (inp : Input) (s : Scan),
    (evidenceFrom s inp).length = inp.length
  | [], _ => rfl
  | none :: r, s => by simp [evidenceFrom, evidence_length r]
  | some f :: r, s => by simp [evidenceFrom, evidence_length r]

/-! ## Generic induction over the labelling fold -/

theorem foldl_inv (P : St → Prop) (evs : List (Option Ev))
    (h0 : P {}) (hs : ∀ s oe, oe ∈ evs → P s → P (step s oe)) : P (run evs) := by
  have aux : ∀ (l : List (Option Ev)) (s : St), (∀ x ∈ l, x ∈ evs) → P s → P (l.foldl step s) := by
    intro l
    induction l with
    | nil => intro s _ h; exact h
    | cons a r ih =>
      intro s hm h
      exact ih _ (fun x hx => hm x (List.mem_cons_of_mem _ hx))
        (hs s a (hm a (List.mem_cons_self ..)) h)
  exact aux evs {} (fun _ h => h) h0

/-! ## Backfill only ever touches unmeasured or non-metal frames -/

theorem mem_paint : ∀ (h : List Entry) (c : Bool) (k : Nat), gapLen h c = some k →
    ∀ x ∈ paintVia k h, x ∈ h ∨
      (x.layer = .Via ∧ ∀ e, x.ev = some e → e.metalLike = false) := by
  intro h c k hk
  clear hk c
  induction k generalizing h with
  | zero => exact fun _ hx => Or.inl (by simpa [paintVia] using hx)
  | succ n ih =>
    cases h with
    | nil => simp [paintVia]
    | cons a r =>
      intro x hx
      simp only [paintVia, List.mem_cons] at hx
      rcases hx with rfl | hx
      · cases a with
        | mk ev l =>
          cases ev with
          | none => simp
          | some e => cases hm : e.metalLike <;> simp [hm]
      · rcases ih r x hx with h | h
        · exact Or.inl (List.mem_cons_of_mem _ h)
        · exact Or.inr h

/-- What the history looks like after one step. -/
theorem mem_step (s : St) (oe : Option Ev) (x : Entry) (hx : x ∈ (step s oe).hist) :
    x ∈ s.hist ∨ (x = ⟨oe, (step s oe).cur⟩) ∨
      (x.layer = .Via ∧ ∀ e, x.ev = some e → e.metalLike = false) := by
  cases oe with
  | none =>
    simp only [step, List.mem_cons] at hx ⊢
    rcases hx with h | h
    · exact Or.inr (Or.inl h)
    · exact Or.inl h
  | some e =>
    cases ha : anchors e with
    | false =>
      simp only [step, ha, Bool.false_eq_true, ↓reduceIte, List.mem_cons] at hx ⊢
      rcases hx with h | h
      · exact Or.inr (Or.inl h)
      · exact Or.inl h
    | true =>
      simp only [step, ha, ↓reduceIte, List.mem_cons] at hx ⊢
      rcases hx with h | h
      · exact Or.inr (Or.inl h)
      · split at h
        · exact Or.inl h
        · split at h
          · next k hk =>
            rcases mem_paint _ _ _ hk x h with h | h
            · exact Or.inl h
            · exact Or.inr (Or.inr h)
          · exact Or.inl h

/-! ## P1. One label per frame -/

theorem paint_length : ∀ (k : Nat) (l : List Entry), (paintVia k l).length = l.length
  | 0, l => by simp [paintVia]
  | _ + 1, [] => by simp [paintVia]
  | n + 1, _ :: r => by simp [paintVia, paint_length n r]

theorem step_length (s : St) (oe : Option Ev) :
    (step s oe).hist.length = s.hist.length + 1 := by
  cases oe with
  | none => simp [step]
  | some e =>
    simp only [step]
    split
    · simp only [List.length_cons]
      split
      · rfl
      · split <;> simp [paint_length]
    · simp

theorem parse_length (inp : Input) : (parse inp).length = inp.length := by
  have aux : ∀ (l : List (Option Ev)) (s : St),
      (l.foldl step s).hist.length = s.hist.length + l.length := by
    intro l
    induction l with
    | nil => simp
    | cons a r ih => intro s; simp [ih, step_length]; omega
  simp [parse, layersOf, run, aux, evidence, evidence_length]

/-! ## P2. A measured non-metal frame is only ever Oxide or Via (never Metal, never DummyM) -/

def DarkOk (x : Entry) : Prop :=
  ∀ e, x.ev = some e → e.metalLike = false → x.layer = .Oxide ∨ x.layer = .Via

theorem dark_is_oxide_or_via (inp : Input) :
    ∀ x ∈ (run (evidence inp)).hist, DarkOk x := by
  refine foldl_inv (fun s => ∀ x ∈ s.hist, DarkOk x) _ (by simp) ?_
  intro s oe hm ih x hx
  rcases mem_step s oe x hx with h | h | h
  · exact ih x h
  · subst h
    intro e he hd
    simp only at he
    subst he
    have wf := evidence_wf inp e hm
    have ha : anchors e = false := by
      cases hc : e.confirmed with
      | false => simp [anchors, hc]
      | true => simp [wf.1 hc] at hd
    left
    simp [step, ha, hd]
  · exact fun _ _ _ => Or.inr h.1

/-! ## P3. A confirmed onset (or confirmed first measurement) is Metal and stays Metal -/

theorem paint_ev : ∀ (k : Nat) (h : List Entry), ∀ y ∈ paintVia k h, ∃ z ∈ h, z.ev = y.ev
  | 0, h, y, hy => ⟨y, by simpa [paintVia] using hy, rfl⟩
  | _ + 1, [], y, hy => by simp [paintVia] at hy
  | n + 1, a :: r, y, hy => by
      simp only [paintVia, List.mem_cons] at hy
      rcases hy with rfl | hy
      · exact ⟨a, List.mem_cons_self .., rfl⟩
      · obtain ⟨z, hz, h⟩ := paint_ev n r y hy
        exact ⟨z, List.mem_cons_of_mem _ hz, h⟩

/-- Labelling never invents evidence. -/
theorem step_ev (s : St) (oe : Option Ev) (y : Entry) (hy : y ∈ (step s oe).hist) :
    y.ev = oe ∨ ∃ z ∈ s.hist, z.ev = y.ev := by
  cases oe with
  | none =>
    simp only [step, List.mem_cons] at hy
    rcases hy with rfl | hy
    · exact Or.inl rfl
    · exact Or.inr ⟨y, hy, rfl⟩
  | some f =>
    simp only [step] at hy
    split at hy
    · simp only [List.mem_cons] at hy
      rcases hy with rfl | hy
      · exact Or.inl rfl
      · split at hy
        · exact Or.inr ⟨y, hy, rfl⟩
        · split at hy
          · exact Or.inr (paint_ev _ _ y hy)
          · exact Or.inr ⟨y, hy, rfl⟩
    · simp only [List.mem_cons] at hy
      rcases hy with rfl | hy
      · exact Or.inl rfl
      · exact Or.inr ⟨y, hy, rfl⟩

theorem entries_from_input (evs : List (Option Ev)) :
    ∀ x ∈ (run evs).hist, ∀ e, x.ev = some e → some e ∈ evs := by
  refine foldl_inv (fun s => ∀ x ∈ s.hist, ∀ e, x.ev = some e → some e ∈ evs) _ (by simp) ?_
  intro s oe hm ih x hx e he
  rcases step_ev s oe x hx with h | ⟨z, hz, h⟩
  · rw [← h, he] at hm; exact hm
  · exact ih z hz e (h.trans he)

theorem anchor_is_metal (inp : Input) :
    ∀ x ∈ (run (evidence inp)).hist, ∀ e, x.ev = some e → anchors e = true →
      x.layer = .Metal := by
  refine (foldl_inv (fun s =>
      (∀ x ∈ s.hist, ∀ e, x.ev = some e → some e ∈ evidence inp) ∧
      (∀ x ∈ s.hist, ∀ e, x.ev = some e → anchors e = true → x.layer = .Metal))
    _ (by simp) ?_).2
  intro s oe hm ⟨src, ih⟩
  have src' : ∀ x ∈ (step s oe).hist, ∀ e, x.ev = some e → some e ∈ evidence inp := by
    intro x hx e he
    rcases step_ev s oe x hx with h | ⟨z, hz, h⟩
    · rw [← h, he] at hm; exact hm
    · exact src z hz e (h.trans he)
  refine ⟨src', fun x hx e he ha => ?_⟩
  rcases mem_step s oe x hx with h | h | h
  · exact ih x h e he ha
  · subst h
    simp only at he
    subst he
    simp [step, ha]
  · have hd := h.2 e he
    have hc : e.confirmed = true := by
      simp only [anchors, Bool.and_eq_true] at ha; exact ha.1
    have := (evidence_wf inp e (src' x hx e he)).1 hc
    simp [this] at hd

/-! ## P4. DummyM needs an unconfirmed first measurement or onset -/

theorem dummy_needs_unconfirmed_onset (inp : Input) (h : Layer.DummyM ∈ parse inp) :
    ∃ e, some e ∈ evidence inp ∧ e.metalLike = true ∧ (e.onset || e.first) = true ∧ e.confirmed = false := by
  let W := ∃ e, some e ∈ evidence inp ∧ e.metalLike = true ∧ (e.onset || e.first) = true ∧ e.confirmed = false
  have inv : ((run (evidence inp)).cur = .DummyM → W) ∧
      (∀ x ∈ (run (evidence inp)).hist, x.layer = .DummyM → W) := by
    refine foldl_inv (fun s => (s.cur = .DummyM → W) ∧ (∀ x ∈ s.hist, x.layer = .DummyM → W))
      _ (by simp) ?_
    intro s oe hm ih
    have hcur : (step s oe).cur = .DummyM → W := by
      cases oe with
      | none => simpa [step] using ih.1
      | some e =>
        cases ha : anchors e with
        | true => simp [step, ha]
        | false =>
          cases hd : e.metalLike with
          | false => simp [step, ha, hd]
          | true =>
            cases ho : (e.onset || e.first) with
            | false => simpa [step, ha, hd, ho] using ih.1
            | true =>
              intro _
              refine ⟨e, hm, hd, ho, ?_⟩
              simpa [anchors, ho] using ha
    refine ⟨hcur, fun x hx hl => ?_⟩
    rcases mem_step s oe x hx with h | h | h
    · exact ih.2 x h hl
    · subst h; exact hcur hl
    · rw [h.1] at hl; cases hl
  simp only [parse, layersOf, List.mem_map, List.mem_reverse] at h
  obtain ⟨x, hx, hl⟩ := h
  exact inv.2 x hx hl

/-- Doubt 1, in one line: if every onset is confirmed, DummyM cannot appear. -/
theorem no_dummy_when_onsets_confirmed (inp : Input)
    (h : ∀ e, some e ∈ evidence inp → e.metalLike = true → (e.onset || e.first) = true → e.confirmed = true) :
    Layer.DummyM ∉ parse inp := by
  intro hd
  obtain ⟨e, he, hm, ho, hc⟩ := dummy_needs_unconfirmed_onset inp hd
  simp [h e he hm ho] at hc

/-! ## P5. Every Via lies between a metal-like frame (before) and a Metal frame (after) -/

def HasMetal (l : List Entry) : Prop := ∃ x ∈ l, ∃ e, x.ev = some e ∧ e.metalLike = true

/-- `above`: a Metal frame exists later in time. -/
def ViaOk : List Entry → Prop → Prop
  | [], _ => True
  | x :: r, above =>
      (x.layer = .Via → above ∧ HasMetal r) ∧ ViaOk r (above ∨ x.layer = .Metal)

theorem viaOk_mono : ∀ (l : List Entry) (a b : Prop), (a → b) → ViaOk l a → ViaOk l b
  | [], _, _, _, _ => trivial
  | _ :: r, _, _, f, h =>
      ⟨fun v => ⟨f (h.1 v).1, (h.1 v).2⟩,
       viaOk_mono r _ _ (Or.imp_left f) h.2⟩

theorem gap_metal : ∀ (h : List Entry) (c : Bool) (k : Nat), gapLen h c = some k →
    HasMetal (h.drop k) := by
  intro h
  induction h with
  | nil => intro c k hk; simp [gapLen] at hk
  | cons a r ih =>
    intro c k hk
    obtain ⟨ev, lay⟩ := a
    cases ev with
    | none =>
      simp only [gapLen, Option.map_eq_some_iff] at hk
      obtain ⟨j, hj, rfl⟩ := hk
      simpa using ih c j hj
    | some e =>
      cases hm : e.metalLike with
      | true =>
        cases c with
        | false => simp [gapLen, hm] at hk
        | true =>
          simp only [gapLen, hm, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hk
          split at hk
          · simp at hk
            subst hk
            exact ⟨⟨some e, lay⟩, by simp, e, rfl, hm⟩
          · obtain ⟨j, hj, rfl⟩ := Option.map_eq_some_iff.mp hk
            simpa using ih true j hj
      | false =>
        simp only [gapLen, hm, Bool.false_eq_true, ↓reduceIte, Option.map_eq_some_iff] at hk
        obtain ⟨j, hj, rfl⟩ := hk
        simpa using ih true j hj

theorem hasMetal_paint : ∀ (k : Nat) (h : List Entry), HasMetal h → HasMetal (paintVia k h)
  | 0, h, m => by simpa [paintVia] using m
  | _ + 1, [], m => by simpa [paintVia] using m
  | n + 1, a :: r, ⟨x, hx, e, he, hm⟩ => by
      simp only [List.mem_cons] at hx
      rcases hx with rfl | hx
      · exact ⟨{ x with layer := if x.ev.any (·.metalLike) then x.layer else .Via }, by simp [paintVia], e, he, hm⟩
      · obtain ⟨y, hy, e', he', hm'⟩ := hasMetal_paint n r ⟨x, hx, e, he, hm⟩
        exact ⟨y, by simp [paintVia, hy], e', he', hm'⟩

theorem hasMetal_of_drop (k : Nat) (h : List Entry) (m : HasMetal (h.drop k)) : HasMetal h := by
  obtain ⟨x, hx, r⟩ := m
  exact ⟨x, List.mem_of_mem_drop hx, r⟩

theorem viaOk_paint : ∀ (k : Nat) (h : List Entry) (above : Prop), above →
    HasMetal (h.drop k) → ViaOk h above → ViaOk (paintVia k h) above
  | 0, h, _, _, _, v => by simpa [paintVia] using v
  | _ + 1, [], _, _, _, _ => by simp [paintVia, ViaOk]
  | n + 1, x :: r, above, ha, m, v => by
      simp only [List.drop_succ_cons] at m
      refine ⟨fun _ => ⟨ha, hasMetal_paint n r (hasMetal_of_drop n r m)⟩, ?_⟩
      have v' : ViaOk r above := viaOk_mono r _ _ (fun _ => ha) v.2
      exact viaOk_mono _ _ _ Or.inl (viaOk_paint n r above ha m v')

theorem via_is_between_metals (inp : Input) : ViaOk (run (evidence inp)).hist False := by
  refine (foldl_inv (fun s => ViaOk s.hist False ∧ (s.cur ≠ .Via)) _ (by simp [ViaOk]) ?_).1
  intro s oe _ ⟨ih, hc⟩
  cases oe with
  | none =>
    exact ⟨⟨fun h => absurd h hc, viaOk_mono _ _ _ False.elim ih⟩, hc⟩
  | some e =>
    cases ha : anchors e with
    | false =>
      have hcur : (if !e.metalLike then Layer.Oxide else if e.onset || e.first then .DummyM else s.cur)
          ≠ .Via := by
        split
        · simp
        · split
          · simp
          · exact hc
      simp only [step, ha, Bool.false_eq_true, ↓reduceIte]
      exact ⟨⟨fun h => absurd h hcur, viaOk_mono _ _ _ False.elim ih⟩, hcur⟩
    | true =>
      simp only [step, ha, ↓reduceIte]
      refine ⟨⟨fun h => (Layer.noConfusion h), ?_⟩, by simp⟩
      have base : ViaOk s.hist (False ∨ Layer.Metal = .Metal) := viaOk_mono _ _ _ False.elim ih
      split
      · exact base
      · split
        · next k hk =>
          exact viaOk_paint k s.hist _ (Or.inr rfl) (gap_metal _ _ _ hk) base
        · exact base

end LayerParser
