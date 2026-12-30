# Layer profile parser: Lean verification

Run `./verify.sh`.

## What is verified

`LayerParser.lean` models the structure-based `profileMetalEvidenceSeries`, `profileLayerTypes` and `profileMetalNumbers` paths.
`conformance.test.mjs` compares the model with the TypeScript on 20,000 random profiles (labels and metal numbers).
The proofs are about the model; the link to the TypeScript is tested, not proven.

The TypeScript-only fallback for profiles with no confirmed structural metal uses confirmed gray-step direction. Its regression is in `frontend/tests/profileMetal.test.mjs`. `check-profiles.mjs` accepts either a database export or one saved profile document directly.

Not covered: pixel measurements and their thresholds, gray boundary detection (the "Target gray boundary" list),
material matching, integrity checks and manual label overrides.

## Proven for every input (`Proofs.lean`)

| Theorem | Meaning |
|---|---|
| `three_confirm` | Three consecutive metal-like measurements suffice for confirmation. |
| `provisional_start` | A provisional first signal or onset is immediately DummyM. |
| `parse_length` | One label per frame. |
| `dark_is_oxide_or_via` | A measured non-metal frame is never Metal or DummyM. |
| `anchor_is_metal` | A confirmed onset (or confirmed first measurement) is Metal, and stays Metal. |
| `dummy_needs_unconfirmed_onset` | DummyM requires an unconfirmed metal-like first measurement or onset. |
| `no_dummy_when_onsets_confirmed` | Confirming all metal-like starts rules out DummyM. |
| `via_is_between_metals` | Every Via has a metal-like frame before it and a Metal frame after it. |

Metal numbering is modelled and conformance-tested, with no theorem.

## Regression cases

`Counterexamples.lean` and `counterexamples.test.mjs` check mixed contrast and stripe
runs, delayed confirmation after missing measurements, and provisional initial signals.
A provisional signal within a Via gap retains DummyM while the dielectric on both
sides becomes Via. Before the first confirmed plane the nearest metal-like run can
serve as the upper bound. A stripe onset without three bright measurements at
that onset cannot initiate a Via backfill. DummyM does not identify physical fill.

## Checking saved profiles

Run from this directory with a read-only PostgreSQL connection. Use the weakest
metal ratio from the current Materials table. The example uses 1.4706.

    tmp=$(mktemp -d)
    psql -X -At -v ON_ERROR_STOP=1 -f export-profiles.sql -o "$tmp/profiles.json"
    node check-profiles.mjs "$tmp/profiles.json" --ratio 1.4706 --start-layer Metal
    PROFILE_JSON="$tmp/profiles.json" PROFILE_RATIO=1.4706 PROFILE_START_LAYER=Metal ./verify.sh

Keep exports outside the repository and delete them after use. The export excludes
images. If measurements are missing, restore them with the frontend replay loader
and matching PNGs before interpreting results. The comparison uses automatic labels
before manual overrides.
