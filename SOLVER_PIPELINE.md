# Production Solver Pipeline

This document describes the current solver architecture in
[solver_pipeline.js](solver_pipeline.js) (as of the single-LP rewrite).
`runSolver` in that file is the entry point.

If you only have time for one section, read **The end-to-end flow**.
If you're modifying the solver, read **Graph construction**, **Why the LP can
go Unbounded**, and **Known traps** before touching anything.

---

## What problem does this solve?

Given:

- A list of **production targets** (items the user wants to produce)
- **Raw resource caps** (e.g. 590 Originium Ore/min, 600 Water/min)
- **Facility caps** (e.g. 12 Forge of the Sky units)
- Optional **locked/pinned rates** (user pins a target's rate)
- Optional **time-share facilities** (one unit runs several recipes vs one recipe per unit)

Produce a recipe schedule that maximises total profit (sell price × rate)
and respects every cap. The schedule comes out as `recipeId → facility count`
(how many of each building to run), from which the UI derives per-item rates
and resource/facility usage bars.

Power (battery) consumption is **not** part of the LP — it is subtracted from
the net-rate display in `computeSummary` after solving.

---

## The end-to-end flow

`runSolver` is six phases (look for the `─── Phase N ───` banners in the source):

```
  production[], rawLimits, facilityLimits
                     │
    Phase 1 ─────────┤  buildBipartiteGraph
                     │    Step 1 — DFS from each target; add ALL viable recipes
                     │             per item (non-dismantle, non-disposal-only).
                     │             Explicit non-default recipe overrides restrict
                     │             an item to one; UI defaults keep all routes.
                     │    Step 2 — Augment: add FD-byproduct recycler recipes
                     │             (e.g. xiranite lowpoly purifier)
                     │    Step 3 — Cycle repair: inject alternate recipe for
                     │             any item stranded without a raw-material path
                     │
    Phase 2 ─────────┤  Build LP model
                     │    Variables:
                     │      x_ri       facility count for recipe r  (≥ 0)
                     │      surp_X     surplus absorber for zero-price dead ends
                     │    Constraints:
                     │      bal_X      Σ net_production(X) ≥ 0
                     │                 (= pinnedRate for pinned items)
                     │      raw_R      Σ raw consumption ≤ rawCap
                     │      fac_F      Σ facility counts ≤ facCap
                     │      ub_net_X   net_production(X) ≤ soloMaxRate[X]
                     │    Objective (single-pass weighted):
                     │      max  value − (MACHINE_PENALTY + POWER_WEIGHT·kW) · Σ x_ri
                     │      value = Σ price(X)·net_rate(X) − SURPLUS_PENALTY·Σ surp_X
                     │    Building MIP: dedicated capped single-formula facilities get
                     │      integer b_ri ≥ x_ri with Σ b_ri ≤ cap (cap binds on whole
                     │      units; production x_ri stays continuous).
                     │
    Phase 3 ─────────┤  Solve via HiGHS (CPLEX LP text → WebAssembly)
                     │    Pure LP when no generals; MIP when generals non-empty
                     │
    Phase 4 ─────────┤  Extract recipeFacilityCounts from x_ri solution values
                     │
    Phase 5 ─────────┤  Sanity check — abort if any cap exceeded by > 0.5
                     │
    Phase 6 ─────────┤  Apply results
                     │    Snap LP residuals to 0 (< 1e-3, or < 0.002% of what is made)
                     │    Write p.rate for non-fixed items
                     │    Cache _lastGraph / _lastFacilityCounts
                     │    computeSummary() + render
```

---

## Solver adapter (HiGHS)

All LP/MIP calls go through a small adapter at the top of `solver_pipeline.js`:

- `compileLP(model)` serialises the internal model object
  `{ optimize, opType, constraints: {name: {max|min|equal}},
  variables: {name: {[constraintOrObj]: coef}}, generals?: string[] }`
  into CPLEX LP text. Variables default to ≥ 0 (no explicit Bounds section).
  When `model.generals` is non-empty, a `General` section is appended before
  `End`, declaring those variables as integer-valued and turning the solve
  into a Mixed Integer Program.
- `solveLP(model)` runs the text through `_highs.solve(...)` and reshapes
  the result into `{ feasible: bool, result: number, [varName]: value }`.
  HiGHS handles both LP and MIP through the same call — no adapter change
  needed when switching between continuous and integer mode.

HiGHS is a WebAssembly module. `index.html` awaits `Module({...})` and then
calls `setHighsInstance(solver)` to install the resolved object. While
`_highs` is null, `isHighsReady()` returns false and `runSolver` short-
circuits with "LP solver not loaded yet".

The adapter is the only place that mentions CPLEX LP syntax. Swap
`compileLP` + `solveLP` to change solvers without touching anything else.

---

## Phase 1: Graph construction

### selectRecipe(recipes, visitedPath)

Picks one recipe for an item from a list of candidates. Filter cascade:

1. Drop dismantle recipes (recipes that consume filled-bottle items — these
   are byproduct-sink sinks, not real producers).
2. Drop disposal-only recipes (every input is a forced-disposal item; these
   re-enter via augmentation as recyclers, not as primary producers).
3. Prefer single-output recipes.
4. Within each tier, prefer a recipe whose every input is a raw material
   (terminates DFS immediately, avoids synthetic cycles).
5. If a visitedPath is provided, break ties by preferring non-circular
   candidates (no input already on the DFS stack).

### buildBipartiteGraph(targetIds, recipeOverrides)

Three-step construction:

**Step 1 — DFS.** Starting from each target item, add ALL viable recipes
(non-dismantle, non-disposal-only) and recurse into every recipe's inputs.
User `recipeOverrides` restricts an item to one pinned recipe. Stop at
`forcedRawSet` items or dead-end items (no producer in the recipe data).
Multiple recipes per item enter the LP as separate `x_ri` variables; the
power-weighted penalty in the objective steers the solver toward lower-power
paths when profit is otherwise equal.

**Step 1b — Gas-environment injection.** Recipes with `gasEnv` require an
always-on Gas Dispersing Unit. Its synthetic `vaporize_*` recipe has no output,
so backward traversal cannot discover it. The graph builder injects the matching
consumer recipe and traverses its gas input before the other augmentation passes.

Transmuter catalyst drains are also graph dependencies even though they are not
ordinary recipe inputs. This ensures their entire supply chain is present before
the LP is built.

**Step 2 — Augmentation.** Scan all recipes already in the graph. For each
forced-disposal output of an existing recipe, look up consuming recipes. A
consuming recipe is added if:

- All its inputs are forced-disposal (`isDisposalOnlyRecipe`).
- It produces at least one item already in the graph.

This brings in recycler recipes like `liquid_purifier_xiranite_poly_1` that
convert waste `lxp_lowpoly` back to useful `lxp`. The all-FD-input guard is
critical — without it, alternate normal producers would be included and break
the LP's balance equations.

**Step 3 — Cycle repair.** Compute which items are reachable forward from raw
materials through the current recipes. Any item not yet reachable (trapped in a
cycle with no raw-material entry point) gets a new recipe injected: one not
already in the graph whose every input is reachable or raw. Repeat until
the reachable set stabilises.

#### Graph shape

```
graph = {
  itemNodes:      Map<itemId, { isRawMaterial: bool }>,
  recipeNodes:    Map<recipeId, recipe>,
  itemConsumedBy: Map<itemId, Set<recipeId>>,
  itemProducedBy: Map<itemId, Set<recipeId>>,
  recipeInputs:   Map<recipeId, Set<itemId>>,
  recipeOutputs:  Map<recipeId, Set<itemId>>,
  targets:        Set<itemId>,
  rawMaterials:   Set<itemId>,
}
```

---

## Phase 2: LP construction

### Variables

- `x_ri` (one per recipe in the graph, ≥ 0): facility count for recipe `r`.
  The LP optimises these. Post-solve, `x_ri` values are the `recipeFacilityCounts`.
- `p_gas_ri` (integer): placed-building count for every transmuter or
  gas-environment recipe, constrained by `x_ri ≤ p_gas_ri`. It carries the
  facility-cap, power and vaporizer-coverage coefficients — not the catalyst
  drain, which is charged to `x_ri`.
- `surp_X` (one per zero-price dead-end item): surplus absorber. See below.

### Balance constraints (bal_X)

For every non-raw item X:

```
Σ_r outputRate(r, X) · x_r  −  Σ_r inputRate(r, X) · x_r  ≥  0
```

If item X is pinned (locked or `tempPinnedId`), the bound becomes `= pinnedRate`
instead of `≥ 0`. Fixed items at rate ≈ 0 are excluded from pinning so the LP
treats them as free.

### Raw/facility caps (raw_R, fac_F)

Raw caps are standard linear capacity constraints. Facility caps use the
physical placement variable: gas placements use `p_gas_ri`, capped dedicated
facilities use an integer `b_ri >= x_ri`, and time-shared facilities use `x_ri`.
The building/power objective charges that same cap-authoritative variable.

```
raw_R:  Σ_r rawConsumption(r, R) · x_r  ≤  rawCap[R]
fac_F:  Σ_r physicalPlacement(r, F)  ≤  facCap[F]
```

### Net-production upper bounds (ub_net_X)

For every priced non-pinned item X:

```
Σ_r net_rate(r, X) · x_r  ≤  soloMaxRate[X]
```

`soloMaxRate[X]` is the maximum rate achievable for X alone (from a mini-LP
or facility-ceiling fallback). These constraints prevent the profit objective
from becoming unbounded when self-sustaining production cycles (e.g. the
moss/seed loop) exist without any caps. See **Why the LP can go Unbounded**.

### Gas sustain (1.4 recipes)

The gas-era recipes cannot be modeled from `inputs[]` and `outputs[]` alone:

- `transmuter_1` drains 6 Liquid Xiranite/min per building at **full load**.
- `transmuter_2` drains 6 Xiragen/min per building at **full load**.
- Recipes tagged with a gas environment require one whole Gas Dispersing Unit
  per four placed environment machines. Each unit consumes 6 of its environment
  gas/min continuously.

A placed transmuter does drain its catalyst continuously, but in-game the feed
can be pulse-width modulated or batched so a partially-loaded bank draws only
the catalyst its load actually needs. The drain is therefore charged against
**fractional recipe load `x_ri`**, not the whole placed count — a bank at load
4.87 costs `6 × 4.87`, not `6 × 5`. Charging placements instead overstated
catalyst by up to `6 × (n − load)` per recipe and understated every downstream
rate; it is what made this solver report 14.45 SC Wuling Battery on the
reference plan where the true optimum is 14.75.

`extract_recipes.py` writes the gas-environment tags, Gas Dispersing Unit, and
four zero-output `vaporize_*` recipes into the generated assets.
`installGasSustainData()` remains a duplicate-safe compatibility backstop for
older assets. `GAS_SUSTAIN_CONFIG` holds the LP mappings, and
`_addGasSustainConstraints()` adds integer placement variables and:

```text
x_recipe <= p_placed
catalyst balance contribution = -6 * x_recipe
4 * x_vaporize - sum(p_placed for recipes using that environment) >= 0
x_vaporize is integer
```

The same helper is used by the per-item max LP and the global LP. Placement
variables still own the machine/power objective coefficients, the facility-cap
coefficients and the vaporizer coverage row — those follow whole buildings and
must not go fractional. Only the catalyst moved to `x_ri`.

### Random outputs (post-1.5 recipes)

The LP is a steady-state rate model, so every random outcome enters it at its
**expected value**. Nothing in the solver changed for this; `extract_recipes.py`
writes the averages into the assets:

- **Random byproduct.** `FactoryMachineCraftTable.byproduct = {id, count,
  prob}` (prob in percent) becomes an ordinary output of `count × prob / 100`,
  tagged `chance` so the recipe card can say it is an average. Today that is
  only the Clean Lucidolite Gas reactor: 2 Turbid Lucidolite Gas at 50 %, i.e.
  1 per cycle. Turbid gas is also a forced disposal (Waste Treatment Unit).
- **Array infusion.** The dump lists each `formation_<array>_<item>_<tier>` as
  a deterministic 1 → 1 row on the Forge of Equilibrium. In game, a forge burns
  Xiragen to project 5×5 arrays onto the belts around it: the Forge of
  Luminance (`magic_spawner_1`) has one projector, the Bipolar Forge
  (`magic_spawner_2`) two (front and side), and both burn the same 6/min
  (`FactoryFormationStakeTable`: `ranges`, `consumeRate`). An array's tier is
  the number of same-type projections fully stacked on one area (max T4);
  fully stacking an L-Array with a T-Array makes an E-Array (L+T is E T1; E T2
  is taken to be 2L+2T, which the data does not spell out). Every
  `FactoryConst.facFormationEffectInterval` (10 s) the array rolls every item
  in its area at the tier's `transChance` (`FactoryFormationTransTable`). A
  belt carries one item per tile, so a full area holds 25 items and makes at
  most 25 × 6 = **150 rolls/min**, however the belts run through it; elevation
  adds nothing.

  What a forge converts therefore depends on the **layout** (which projections
  stack, which poles land on nothing), and the best layout depends on the
  build's size; exact layout solves for one 65 × 65 region are published at
  [forge-array-layouts](https://github.com/hikarin-dev/forge-array-layouts).
  Modelling layouts in the LP would need integer layout counts and a
  non-convex Xiragen cost, for a few percent of Xiragen. So the solver takes
  one setting instead, the **forge efficiency** `η`: items converted per
  Xiragen across the whole build (Facility Limits panel slider and number box,
  URL `fe=`, default 10). Each product has **one** recipe, where one facility
  unit is one forge:

  ```text
  per forge, per minute:
    in   6 × η × factor   source item
    in   6                Xiragen (consumeRate)
    out  6 × η × factor   infused item
  factor = 1 for L/T arrays, 0.8 for E-Arrays
  ```

  `factor` comes from the dump: an E-Array's best stack (E T2, 80%) uses as
  many projections as an L/T T4 (100%). `syncForgeEfficiency()`
  (endfield_calculator.js) rewrites the amounts from `η` before every graph
  build, and moves the recipes to single Forges at `η ≤ 6.25`, where a Bipolar
  has no advantage. The range and presets are `recipes.json → forgeEfficiency`:
  5.00 (1–3 single forges), 6.25 (single-forge plus shapes), 9.66 (dense
  Bipolar grid), 11.88 (three Bipolar diagonals), 12.08 (one Bipolar
  diagonal). Failures are assumed recycled, so the recipe nets `p → p`, and
  Xiragen is charged on fractional load like the transmuter catalyst.

  The per-tier recipe ids of earlier data (`formation_*_2.._4` and the
  `<id>_bipolar` copies) remain in `recipes.json` as **retired stubs**
  (`retired: true`, `replacedBy`, no inputs or outputs) so share-link recipe
  indices do not shift. The app keeps them out of the graph and the Recipes
  tab, and repoints old pins to `replacedBy`.

- **Forge layout mode** (Advanced Settings → *Plan forge layouts*, URL `fm=1`,
  regions `fr=`, core area `fc=1`). Instead of one efficiency number, the forges are built from
  a catalog of solved layouts (`assets/forge_layouts.json`, exported by
  `solver/export_catalog.py` in
  [forge-array-layouts](https://github.com/hikarin-dev/forge-array-layouts)).
  Array tiers come from `recipes.json → forgeArrays` (scraped): L and T take
  one projection per tier (20/40/60/100 %), an E-Array an L plus a T per tier
  (40/80 %), and a full area makes `rollsPerArea` (150) rolls a minute.

  The forge product recipes become fuel-free converters on the virtual
  `forge_array` facility, one unit per fully loaded area. `_addForgeLayoutBlock`
  adds, per catalog layout k:

  ```text
  n_k ∈ ℤ≥0   whole copies (forges, facility caps, region space)
  u_k ≥ 0     duty: u_k ≤ n_k; fuel = 6 · forges_k · u_k   (PWM)
  c_k,t,a ≥ 0 items/min converted as array a on areas with t projections
              Σ_a c_k,t,a / (150 · chance(a,t)) ≤ count_k,t · u_k
  Σ forge products of array a ≤ Σ_k,t c_k,t,a
  x_k,r ∈ ℤ≥0, y_k,r ∈ {0,1}   copies of k in region r, k used in r
              n_k ≤ Σ_r x_k,r      x_k,r ≤ most_k,N · y_k,r
              Σ_k cells_k,N · x_k,r ≤ N²      y_a,r + y_b,r ≤ 1 (a, b clash)
  ```

  Regions are the AIC build areas, hard-coded and taken in order: the
  80 × 80 core (only with *Use core AIC area*, since it usually holds the main
  base), then one 65 × 65 and three 50 × 50. So `fr=3` is 65, 50, 50, or 80,
  65, 50 with the core. Arrays and forges are 5 × 5 on a 9-tile lattice in
  every region, so a region of R tiles holds ⌊(R + 4) / 9⌋ cells a side:
  80 → 9, 65 → 7, 50 → 6.

  Copies share a region where they fit together, cell by cell. On the
  lattice a layout occupies its area cells and forge cells (forges may use
  the ring outside the region), and each pole projects onto the next cell;
  layouts fit together when they share no cell and neither projects onto a
  cell of the other. Layouts may turn and mirror. Diagonal chains
  interleave, so `bipolar-12` + `bipolar-4` + 2 × `bipolar-1` (18 forges)
  build in one 65 × 65, while `bipolar-12` + `bipolar-8` do not. The packer
  (`forgePackRegion`) holds cells as bits of a 4-word mask over the region
  and its ring, so a fit test is a few ANDs.

  The region rows above (`_addForgeRegionRows`) give the solver that space.
  Per region size N the packer finds, once (`_forgeRegionInfo`, ≤ 35 ms),
  which layouts fit, the fewest region cells each takes (`cells`), how many
  copies of each fit side by side (`most`, capped at 6) and which pairs never
  fit together. The rows are necessary, not sufficient (three layouts can
  fit pairwise but not together), so whole copies are always checked with
  the packer (`_forgeCopiesPack`, backtracking over which region each copy
  takes); if a pick does not pack, the solve falls back to one copy per
  region (`_forgeOneCopyPerRegion`: `Σ_{k: span_k > s'} n_k ≤ #regions ≥ s`,
  `span_k` the footprint's longer side), which always packs. With this a
  single region reaches the plan five regions do: on the reference plan
  18 forges in one 65 × 65 (or the 80 × 80) for 1 to 5 regions, where
  one copy per region built `three-diagonals` at 7.7 items per Xiragen.

  The region integers (`fz_x_`, `fz_y_`) relax with the copies and stay
  continuous once copies are fixed. They make the copy pick several times
  slower and most picks have room to spare, so the pick runs first without
  them and keeps its copies when they pack; only otherwise does it pick with
  them (`_pickPackedCopies`).

  The Forge Plan packs the copies into as few regions as will do, the
  smallest such set first (so the core only when the others are not
  enough), and draws each region with its layouts (`forgePackPlan`). The
  packer stops at the first fit, which crowds copies into one corner, so the
  plan then spreads them (`forgeSpreadRegion`): each copy in turn moves to
  the fitting placement farthest from the others (largest gap to its nearest
  neighbour, then largest total gap) until none moves. A short build then
  sits on the far side of a diagonal instead of beside it; 1–13 ms a region.
  Single-forge layouts join only when Bipolars are capped.

  After the round-up or the pick, settled solves try small changes to the
  copies (`_forgeImproveCopies`), each re-solved with copies fixed (~75 ms,
  at most 4):

  - *merge* two copies into the layout with their forges together and fewer
    arrays (2 × `bipolar-1` → `bipolar-2`, `bipolar-1` + `bipolar-5` →
    `bipolar-6`), kept when the score is no lower, the Xiragen no higher and
    the conversions no lower;
  - *grow* two copies into the layout with one forge more (`bipolar-1` +
    `bipolar-6` → `bipolar-8`), kept only when the score rises and items per
    Xiragen do not drop. The pick weighs idle forges against fuel, not
    profit, and can stop one forge short: on the reference plan (PWM) this
    recovers `bipolar-12` + `bipolar-8`, +124,013 at 12.03/Xiragen, over
    `bipolar-12` + `bipolar-6`, +123,907 at 11.98.

  "No lower" and "rises" are judged to within what HiGHS's 6-digit values
  can tell apart: 1e-5 of the sum of the objective terms' sizes
  (`_forgeObjectiveNoise`), not of the score. With outposts modelled, sales
  and costs largely cancel, and two equal plans read up to 0.03 apart on a
  score of ~20,900; a 1e-7 tolerance turned those merges down, so the
  Wuling default kept 2 × `bipolar-1` + `bipolar-4` + `bipolar-12` with the
  model on but `bipolar-6` + `bipolar-12` with it off.

  The starting copies are always the fallback, so this only keeps or
  improves. It replaced a MILP that minimised arrays at the pick's fuel: that
  ran to its 0.5 s cap on every settled solve and improved nothing on the
  reference plans. A per-array weight did not work either: in the main
  objective it shifted the relaxed solve and cost 1.3 % net profit on one
  plan, and in the pick HiGHS stops within its gap, far wider than any weight
  small enough never to outweigh fuel.

  *Whole Xiragen only* (URL `fw=1`) charges the fuel on `n_k` instead of
  `u_k`: every built forge burns its full 6/min, so throughput is bought in
  whole forges. The ceil-of-duty shortcut is skipped (fuel already sits on the
  integers) and the canonical solve pins the copies with `equal`, not `max`.

  Whatever the settings, each array type gets whole areas: `fz_t_` rows only
  cap a tier's area *time*, which the LP would otherwise split between types
  (1.2 areas of E and 0.8 of L on two areas), drawn as an area fed past its
  150/min. With one item per area off, `_addForgeTypeAreas` adds per
  projection count t and type a an integer `A_t,a ≥ Σ_k c_k,t,a / rate`, with
  `Σ_a A_t,a ≤ Σ_k count_k,t · n_k`; items of one type may share its areas.
  Under PWM an area still counts at its full rate and the duty only scales
  fuel. The round-up shortcut checks these by rounding each type's time up
  (`_forgeTypeAreasFit`, exact: types only meet in the count). With copies
  fixed, a relaxed split that rounds past a tier is repaired by largest-
  remainder rounding within the tier and one capped re-solve
  (`_forgeTypeAreasRound`) before the exact MILP.

  Idle forges under PWM: a built forge burns no fuel there, so rounding
  1.32 copies of a 12-forge layout up to 2 leaves ~8 forges idle for free.
  The round-up shortcut is taken only when it idles under one forge; else
  the copy pick charges each copy `FORGE_IDLE_WEIGHT` (0.25) of its full
  fuel, so a remainder goes to a smaller layout when that is close (default
  plan, 2 regions: 2 × bipolar-12, 24 forges, 4.7 areas idle → bipolar-12 +
  bipolar-8, 20 forges, −0.07 % Heavy Xiranite). The pick runs under a
  1 s cap with a 0.1 % gap: under PWM HiGHS cannot prove it inside seconds,
  and the fixed re-solve maximises production on it anyway. The cap was
  0.4 s, which on the reference plan stopped a whole-fuel pick at 20 forges
  where 18 do (proven in under 1 s) and a PWM pick at 139 fuel where 125 is
  found by 0.6 s.

  The canonical (determinism) pass pins outputs within ±1e-4 in layout mode:
  the main MILP is accepted within HiGHS's row-scaled tolerance (~3e-4 on
  forge plans), so exact pins at its outputs had no feasible point and the
  pass silently never ran. It also skips the exact MILP (`exact: false`)
  when the quick whole-area paths miss, keeping the weighted result.

  *One item per area* (on by default; URL `fa=0` turns it off) is a solver
  constraint, with Whole Xiragen or PWM alike (PWM counts areas at their full
  rate and scales only the fuel, so whole areas stay linear). `_addForgePurity` gives
  each forge recipe, per projection count t, whole full areas `f`, one
  remainder area `s` fed `y ≤ s`, and on 100 % arrays a share `m` of a mixed
  area; areas pool by t across layouts (`Σ f + s + mixed ≤ Σ_k count_k,t ·
  n_k`). Without it the LP splits area time freely between types and items,
  which a build cannot do, and so overstates items per Xiragen.

  The integers cost little because they rarely bind: the copy pick carries
  them plus a remainder cut (a rate off its type's 30/60 step needs a
  remainder area; `_addForgeRemainderCuts`, ~700 → ~180 ms), and with copies
  fixed `_solveForgePure` solves relaxed, checks the rates on whole areas in
  a small model (`_forgePureFits`), and solves exactly only if they miss.
  That check is capped at 0.1 s: proving a miss took ~0.4 s where the exact
  solve it falls back to takes ~70 ms (and its zero objective makes any fit
  Optimal at once, so only `Optimal` counts as a fit).
  Picks are memoised per model, so the Metastorage scan's second pass reuses
  the first's. Drag frames keep the constraint relaxed. The Forge Plan
  dialog then lays items out per copy (`_fpSolveAssignment`).

  Branching on `n_k` inside the full model cost ~10× a solve, so
  `solveForgeAware` relaxes the copies, rounds `u_k` up (exact when that
  packs and fits the caps), else picks whole copies in a small fuel-minimising
  MILP and re-solves with them fixed, falling back to the full MILP. Drag
  frames keep the last plan's copies unless a layout runs at full duty; the
  settled solve re-picks. The plan (`_lastForgePlan`) feeds the Buildings
  count, a display-only Xiragen drain on the forge products
  (`sustainDrainForRecipe(recipe, lp)` — model builders pass `lp` and never
  see it), and the Forge Plan dialog (`forge_plan.js`).

### Time-share facilities (the repurposed `integerOnly` flag)

The per-facility `integerOnly` flag (UI `⇄` toggle, URL `:i`) selects how a
**single-formula** facility's recipes occupy physical units:

- **off (default) — "one recipe per unit" (dedicated).** Each recipe gets whole
  dedicated buildings. The LP adds an **integer building-count variable** per
  recipe, `b_ri ≥ x_ri` (`b_ri` joins the MIP `General` section), and the cap
  becomes `Σ b_ri ≤ cap`. Production `x_ri` stays **continuous** — only the
  *building count* is whole — so the cap binds on whole units while any
  fractional rate is still producible. The packer reports `Σ_r ⌈d_r⌉` (= `Σ b_ri`).
- **on — "time-sharing".** One physical unit time-slices several recipes, so the
  facility keeps the slot cap (`Σ x_ri ≤ cap`) and the packer rounds the *shared*
  total: `⌈Σ_r d_r⌉`.

A Forge capped at 12 hosting two recipes: dedicated gives `10 + 2 = 12`
buildings (`b`), with production free to sit at 9.84/2.0; time-share gives
`⌈9.84 + 2.16⌉ = 12`. Crucially, a *lone* recipe needing 10.978 is feasible at
`b = 11 ≤ 12` — forcing `x_ri` itself integer (the earlier approach) wrongly
made that infeasible. Without any of this, dedicated would ceil per recipe to
`⌈9.84⌉ + ⌈2.16⌉ = 13`, over the cap.

The building-count MIP applies only to **capped, dedicated single-formula**
facilities. Multi-formula facilities (crucibles) ignore the flag and
slot-co-locate via the bounded deterministic packer.

### Objective — single-pass weighted

The default (non-pinAll) solve is a single HiGHS pass maximising:

```
max  value − (MACHINE_PENALTY + POWER_WEIGHT·kW) · Σ_r x_r
       where  value = Σ_X sales value(X) − SURPLUS_PENALTY·Σ_X surp_X
```

A priced production target earns through the outposts and the depot rather
than straight off its net rate — see [Outposts](#outposts-sales-reserves-and-the-depot)
below. Unpriced targets keep the virtual `target` weight on their net rate.

`SURPLUS_PENALTY` (default 0.05) nudges the LP away from generating zero-price
dead-end byproducts. `MACHINE_PENALTY` (0.001) + `POWER_WEIGHT`·kW per facility
discourage unnecessary / high-power steps when value is otherwise equal. All in
`assets/solver_config.js`.

The penalties are deliberately tiny — their real job is to act as a
**regulariser**: they break degenerate value-optima toward fewer/cheaper
facilities *consistently*, so production rates come out clean (exactly `3`, not
`2.993`). A strict lexicographic `value → buildings → power` solve was tried
and reverted: it left those ties to HiGHS and produced cosmetic rate
remainders. The crucible building-count optimisation now lives in the
**Phase-3 packer** (`packBins`,
[PACKER_PIPELINE.md](PACKER_PIPELINE.md)), independent of this objective — so
the LP objective no longer needs to reason about physical buildings.

`pinAll` (read-only solve) instead just minimises `Σ x_r` (total facilities).
`solveLexicographic` survives as a legacy helper. The packer calls HiGHS on the
settled solve (`packMultiFormula`) and stays heuristic during a drag
(`packMultiFormulaFast`) — both yield identical item rates, so only the
building/power split is deferred to settle.

### Outposts: sales, reserves and the depot

`_addOutpostBlock` (`solver_pipeline.js`), with the settings and the shared
ledger in `outposts.js`. The game data is in `assets/price.json`: each region
profile carries `outposts` (from `SettlementBasicDataTable` at the top level:
the base `earnPerHour` into the reserve, the `reserve` cap, whether the outpost
has Area Defense, and the goods it buys) and `depotItemCap` (the local depot's
per-item capacity with every depot node upgraded: 90,000 in Wuling, 80,000 in
Valley IV).

An outpost earns stock bills into its reserve at `base × (1 + operator bonus +
defense bonus)` an hour: 20% for an operator with its earning-speed tag, 20%
for Area Defense won in Auto-Defense (not in the tables; it matches the in-game
estimates, 42,000 / 27,360 / 33,600 for Wuling's three). Selling every `T`
hours, it can pay at most `min(rate, reserve cap ÷ T)` an hour. The outposts
buy only from the depot, which holds `depot cap` of each item. A product the
player unticks on an outpost's card (`outpostTweaks[id].off`, the fourth field
of `ot=`) is dropped from that outpost's goods in `regionOutposts`, so the
solver has no sale lane for it there and the ledger doesn't split it there.

What the outposts don't take is the **hoard**. The plan is judged on what the
depot has banked after a **hoard period** `H` ("Period to maximize" in the UI;
`outpostHoardHours`, per region; `hp=<days>` in links, `hp=0` off, none = the
default, an hour: the shortest, where the plan banks value as fast as it can.
The game stops production 7 days after you log out, the figures below use 7
days). A product's slot holds
the goods waiting for the next trip (up to `os·60T`) plus the hoard
(`xs·60H`); output past a full slot is lost.

```
sold_X:  net output(X) − bu_X − Σ_k os_k_X − xs_X ≥ 0
bcap_X:  bu_X ≤ battery burn(X)
dcap_X:  Σ_k os_k_X·(T ÷ H) + xs_X ≤ depot cap ÷ (60·H)   (hoard period)
         Σ_k os_k_X ≤ depot cap ÷ (60·T)                   (period off)
opr_k:   Σ_X price(X)·os_k_X ≤ pays(k) ÷ 60               (bills per minute)

value:   os_k_X → price·(1 + W_outpost)   xs_X → price   bu_X → price·(2 + W_outpost)
```

`os_k_X` is X sold to outpost k (only for goods k lists), `xs_X` is X
hoarded. `W_outpost` (`weights.outpost`, 10) makes a sale count more than the
hoard, so the plan clears every reserve before it hoards, and the hoard still
decides between plans that clear them equally. The slack in `sold_X` is the
output lost past a full slot. `bu_X` covers what power batteries burn (they
are not in the LP), ahead of any sale; a shortfall is still allowed and billed
at the price in the summary. A meta import of X feeds `sold_X` too. Pinned
targets are included: their output is fixed, but where it sells still takes
up reserves.

The period sets the fastest a product is worth making: `cap ÷ 60H`, 8.93/min
at 7 days in Wuling (7.94 in Valley IV). A longer period flattens the plan over
more products; a shorter one lets fewer run faster. On the default Wuling
config (selling every minute): 3 days banks 8.75M with Hetonite Part at
18/min; 7 days banks 18.9M with four products at 8.93/min; 21 days banks
23.7M with seven products at 2.98/min. Products that come in on whole forge
copies can still run a little past their slot (SC Wuling Battery at 9.41 of
8.93 at 7 days): that sliver is lost, with no better use of the raw.

The period is the longest the depot banks for, not a length to spread
production over. Past the **knee**, the shortest period whose plan fills every
slot, a longer period banks the same total and only makes each product slower,
so runSolver plans for the knee instead (`outpostHoardKnee`). On the default
config the knee is ~10.8 days: 15, 30 or 60 days all give the 10.8-day plan
(23.67M, every product at ~5.8/min, every slot full by day 10.8).

- After the main solve at `H`, `_hoardAllFull` checks that every product made
  fills its slot. If one is left part-empty, `H` is short of the knee and
  nothing changes.
- Otherwise the knee is bisected on the relaxed LP (whole buildings relaxed,
  One item per outpost's lanes kept; ~17 ms a probe). A probe passes when it
  sells as much and banks as much as the plan at `H` (`_hoardScore`). The hoard
  of the relaxed LP never shrinks with a longer period, so bisection is sound.
  Each Metastorage transfer is tried too: the transfer that fills the slots
  soonest need not be the one picked at `H`.
- The exact solve confirms the knee (the settled solve with polish, or the
  quick one in a drag frame), or a step later (×1.01, 1.03, 1.08) if whole
  buildings need it. Failing all of these, the plan stays at `H`.
- `_hoardKneeMemo` keeps the knee for the model it was found on (the model with
  its dcap rows at `H = 1`), so a later solve, or a drag past the knee, plans
  for it straight away. The first search costs ~2–3 s on a settled solve.
- `_setHoardPeriod` rewrites the dcap rows for a period. The ledger and the
  charts fill the slots over `hoardPlanHours()`: the period, or the knee
  before it.
- `_hoardPeakMemo` gives the Depot value chart one height for every period:
  once a model (same key as the knee memo), the relaxed LP at `H = 1` hour,
  each Metastorage transfer tried, and the most it hoards a minute
  (`setOutpostHoardPeak`). A longer period only tightens the dcap rows, so no
  period's plan stands taller; the relaxed bound sits a few % over the exact
  plan (2,067 against 2,011 / min on the default config).
- The Depot value stat (shown to players; "hoard" in the code) is everything banked once
  every slot the plan feeds is full (`fullTotal`), with its peak rate (the
  first hour) and its average (`fullTotal ÷ fullHours`). A product that
  brings the depot under 0.1% of its value a minute (`minor`) is a plan
  leftover, not a product it makes, and is left out of these, the chart and
  its tooltip.

With the period off, the depot only limits sales (`cap ÷ T`) and the hoard is
unlimited, as before the period existed: on the default config every interval
up to 3 days gives the same production and the same 223,603.5 / 102,960.0 /
+120,643.5. Past ~3 days the reserve caps bind too (Sky King's 3.2M ÷ 96 h =
33,600/hr instead of 42,000), and the bill drops.

The summary does not read the solve's sale variables. It recomputes the split
from the final rates (`outpostLedger`: a small LP over what the depot can
offer of each good, `min(rate, cap ÷ T)`, and the outposts' pay, memoised;
then each product's hoard, `min(rate − sold, (cap − sold·60T) ÷ 60H)`), so
pinAll solves and battery edits show the same numbers: **Income** is what
each product earns, sold and hoarded (not what is lost), the **Outpost bill**
what the outposts take (with "of N" when reserves are left unspent), and
**Net profit** the hoard's value an hour. The Outposts dialog shows the same
ledger: the hoard over the period, a per-product depot table (sold, hoarded,
lost, when the slot fills), and two charts.

- **Hoard** (`drawHoardChart`): depot value a minute over time. Each hoarded
  product is a band, its height the value it adds a minute, ending when its
  slot fills; bands stack longest-lasting at the bottom, so the outline steps
  down as slots fill. The area left of the handle is the hoard. Dragging the
  handle (anywhere on the plot) previews the period and re-solves in place
  (`previewHoardHours` → `runSolverThrottled`), and releasing it runs the
  settled solve (`commitHoardDrag` → `settleNow`). The axis spans 30 days, or
  1.25 × the period, and holds still during a drag. The side pane's **Hoard**
  panel draws the outline alone with the same handle, beside the period box,
  the hoard total and the per-product ceiling.
- **Over time**: simulates the depot and the reserves over a few trips from
  empty.

The settings are per region: they travel in the region's side pane
(`captureRegionPanels`) with its production and limits. **Model outposts** in
Advanced Settings (`outpostsOn`, `om=0` in links when off) turns the block
off: no target is sold, every priced target earns at its price as before, and
the summary bills the region's fixed `outpostCostDefault` (`oc=`).

One more switch under it, shared like the rest of Advanced Settings:

- **One item per outpost** (`outpostUnique`, `ou=1`): each outpost buys one
  product at most and each product sells to one outpost at most (x, y, z;
  never a, a, b or ab, cd). Binary `opz_k_X` opens a lane (`one_X`: Σ_k ≤ 1;
  `onek_k`: Σ_X ≤ 1; `lane_k_X`: os ≤ pays ÷ price × opz). It is a hard
  rule: after the solve, `_outpostsLeftShort` reads the sales, and if any
  reserve is left short (past 1e-4 of what it pays) the plan is unsolvable
  and the log names the outpost, e.g. "Sky King Flats Construction Site can't
  be cleared by one product: best is Hetonite Part at 960K of 3.2M a trip"
  (20,000 depot cap, selling weekly). Without the switch, the plan clears
  what it can. The forge polish (`_forgeImproveCopies`) holds the lanes the
  solve chose (`_fixOutpostLanes`); left free they made each of its re-solves
  ~5× slower. The summary's split (`_allocateOutposts`) solves the same lanes
  as a small MIP.

The retired **Minimum viable plan** (`mv=`) is ignored in old links and saves.

### Surplus variables

A dead-end item is one that is:

- Not a production target
- Not priced
- Not consumed by any recipe in the graph

For each such item, the balance constraint is promoted from `≥ 0` to `= 0`,
and a `surp_X` variable absorbs any over-production:

```
surp_X  contributes  -1  to  bal_X
surp_X  contributes  -SURPLUS_PENALTY  to  value  (the objective)
```

Without the surplus variable, `= 0` would make the LP infeasible whenever
a recipe unavoidably generates a dead-end byproduct as a side-effect.

### Phase 3b — canonical recipe mix (determinism)

The weighted optimum isn't unique: alternate recipe combinations hit the same
target outputs, and HiGHS picks among them by simplex path. Adding a pin (even
a non-binding one — pinning a target at the value it would reach anyway) changes
the feasible region's shape, so HiGHS lands on a *different* equivalent mix,
which reshuffles the Phase-3 bins for no visible reason.

To make this deterministic, after the weighted solve runs a second pass:

1. Strip the `ub_net_X` guards (only needed while maximising; a pinned target
   skips its own, so they'd otherwise differ between inputs).
2. Pin every production target's net output at its solved value (equality).
3. Re-solve minimising `Σ x_r` (`facc`).

The result is the minimal-facility mix that hits exactly those outputs — a
deterministic *function of the outputs*. So two inputs that produce the same
outputs (e.g. the same plan with one target pinned vs. free) get the identical
recipe mix and therefore identical bins. Outputs are pinned, so displayed rates
don't move. (If two inputs genuinely produce *different* outputs — e.g. a free
target maximises higher than the pinned value — the bins still differ, correctly.)

This second pass is **skipped during an in-place slider drag** (`inPlace`) —
only the recipe *mix* is non-canonical there, not the rates. The settle solve
(debounced `SETTLE_DELAY` after the drag ends, cancelled by an immediate
re-grab) runs it, so the final bins are canonical.

The gas-placement MIP is **not** relaxed during a drag. It used to be, and that
was not a cosmetic approximation: fractional transmuter placements mean a
fractional catalyst bill, so the free targets settle on a different optimum and
their sliders visibly snapped on pointer-up (on the reference plan, Heavy
Xiranite 24.842 → 24.000 and Xiranite 0.000 → 15.520). Keeping the integrality
costs worker time, not responsiveness:

| | worker solve | main-thread |
| --- | --- | --- |
| relaxed LP (old) | ~5 ms | ~8 ms |
| exact MIP (now)  | 130–195 ms | ~8 ms |

The solve is on `solver_worker.js`, so the main thread is untouched and the
dragged slider stays pointer-smooth. The other targets refresh at roughly
5–7 Hz with true values instead of 60 Hz with wrong ones.

---

## Why the LP can go Unbounded

If a self-sustaining cycle (no external raw inputs) has a positive-price
output and there are no raw or facility caps, the LP objective has no upper
bound — HiGHS returns Infeasible or Unbounded. The fix is the `ub_net_X`
constraints above.

`soloMaxRate[X]` is computed by `solveItemMax`: a mini-LP identical to the
global LP but with a single-item objective and no pinned items. It builds
facility caps through the **same `_addFacilityCaps` helper** as the global LP,
so a dedicated single-formula facility's max reflects its building cap (and is
re-solved as a MIP), while a time-shared one uses the looser slot cap — i.e. the
slider max drops when a facility is dedicated and rises when it's time-shared.
If HiGHS is not yet loaded, a simpler facility-ceiling fallback is used instead.

Results are memoised in `_maxCache` (keyed by item + recipe + limits
fingerprint, **including each facility's time-share flag** so toggling it
re-caches). The persistent `_singleMaxMap` is rebuilt lazily — only when
`_singleMaxDirty` is true, which is set by `invalidateMaxCache()` whenever
limits or item list changes. During drag, the map is reused as-is (`single=0.0ms`
in the timing log).

A rebuild solves the items side by side, one per LP worker (`_mapLimit`
over the pool; each item checks the solve generation before it starts, so a
newer solve stops the batch). `solveItemMaxAsync` also memoises by the
model itself (`_itemMaxMemo`, 256 entries), which survives
`invalidateMaxCache()`: a settings change clears `_maxCache` wholesale, but
an item whose model it left unchanged (a setting toggled back, a limit the
item never reaches) is not solved again. On the reference forge plan a
settings change went from 3.2 s to 2.2 s (whole fuel) and 3.85 s to 2.8 s
(PWM) with the pool; a repeated model saves a further ~0.45 s.

The solver log prints a per-phase breakdown so the costly step is obvious at a
glance: `graph` (build) · `single` (max-rate map; skipped on drag) · `lp` (main
solve) · `canon` (Phase 3b; skipped on drag) · `pack` (bounded Phase-3 packer)
· `render` (DOM). During a drag the main solve is the same exact MIP as the
settled pass (only `single`, `canon` and the exact packer are skipped), so `lp`
dominates the frame; the greedy packer still runs live in well under 1 ms.

---

## Phase 6: Apply and residual snapping

After Phase 5 sanity-checks the solution:

1. `computeNetRatesFromFlow` derives net item rates from `recipeFacilityCounts`.
2. For each non-fixed production item, LP residuals below `1e-3`, or below
   `RESIDUAL_SHARE` (2e-5) of the item's gross output, are snapped to exactly
   0. The first prevents `p.rate = 3.7e-7` from appearing as `0.001` on the
   slider during drag. The second absorbs HiGHS reporting its values to 6
   significant digits: an item made and used in bulk nets to noise in
   proportion to its throughput (658/min of Xiranite left 0.0015/min).
3. `p.rate` is written for each non-fixed item.
4. `_lastGraph`, `_lastFacilityCounts`, and `_lastPlacementCounts` are cached.
5. `computeSummary` (in `endfield_calculator.js`) reads `p.rate` directly
   (not `computeNetRatesFromFlow`) so sliders and the summary always agree.

---

## Power consumption (batteries)

Battery items are **not** LP constraints. They are a post-solve display
subtraction applied in `computeSummary`:

```javascript
powerBatteries.forEach((pb) => {
  netRates[pb.matId] = (netRates[pb.matId] || 0) - pb.rate;
});
```

A battery item that is also a production target shows a reduced net rate.
A battery item that is NOT a production target appears as a negative line
item (pure cost) in the summary table and saved-production cards.

---

## Glossary

| Term                          | Meaning                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------ |
| **Target**                    | An item with a user-requested rate. Lives in `production[]`.                                     |
| **Recipe**                    | Game recipe: `{ id, facilityId, craftingTime, inputs[], outputs[] }`.                            |
| **FD item / forced-disposal** | Item in `forcedDisposalSet` (e.g. sewage, lxp_lowpoly). Free to over-produce.                    |
| **Raw material**              | Item in `forcedRawSet` (e.g. ore, water). Unlimited supply, capped only by `rawLimits[]`.        |
| **Pinned item**               | A fixed item (`p.locked` or `p.id === tempPinnedId`) with rate > 0. Gets an `equal:` constraint. |
| **x_ri**                      | LP variable: facility count for recipe r. Directly gives `recipeFacilityCounts`.                 |
| **p_gas_ri**                  | Integer physical placement count used by gas facility caps, power, and vaporizer coverage. Catalyst drains use `x_ri`. |
| **soloMaxRate[X]**            | Maximum rate of item X if it were the only target given current caps.                            |
| **calcRate(amt, ct)**         | `amt/ct × 60` — converts "qty per craft" to "qty/min per facility".                             |
| **surp_X**                    | Surplus variable for zero-price dead-end item X.                                                 |
| **generals**                  | List of `x_ri` names emitted in the LP `General` section; triggers MIP solve.                   |
| **integerOnly**               | Per-facility flag (UI `⇄`); on = time-share (`⌈Σ load⌉` units), off = one recipe per unit (`Σ⌈load⌉`).  |

---

## Forced-disposal semantics

`forcedDisposalSet` lists items the game treats as free recyclable byproducts:
sewage, lxp_lowpoly, lxp. The pipeline treats them as:

- Not charged as raw costs (they come from other recipes for free).
- Not subject to the surplus-variable penalty (they're expected to be over-produced).
- Starting points for the augmentation pass (their consumers may be recycler recipes).

What FD does NOT mean:

- The item is never consumed. lxp is FD but Heavy Xiranite needs it.
- You can skip producing it. Within the LP, balance still holds; the LP just
  doesn't penalise over-production.

---

## Facility, resource, power, and Metastorage totals

`buildPlanAggregates` is the single display-side source of truth. It consumes
the solved recipe counts and the existing `packBins` result once per render and
returns:

- gross local generation, consumption, Metastorage import, and net flow for
  every active item;
- raw source requirements plus their Depot Unloader / Fluid Pump / Acid Pump /
  Gas Extractor pickup counts;
- per-facility theoretical count, physical count, load, bins, and segments;
- total facility count, power consumption, sustained Thermal Bank generation,
  and net power.

Theoretical mode matches the beta calculator: a shared bin contributes the
mean activity of its recipes. “Round up facilities” uses whole packed buildings
and charges full power for each physical building. Hard caps still compare
against physical placements.

Auto Metastorage uses Valley IV's 1,500-TTV hourly route into Wuling. A settled
solve ranks graph-relevant eligible items with continuous relaxations, runs the
exact integer model for the winner, and accepts it only when it beats the exact
no-transfer baseline by the objective/raw/building/power/TTV tuple. Slider
drags reuse the last selected item as one continuous variable. Imports remain
separate from local recipe generation in the aggregate. Candidate enumeration
also runs when the no-transfer baseline is infeasible, because the import may
be what makes a locked target set feasible.

The `ub_net_X` safety guards are also Meta-aware. Their solo-max pass exposes
all eligible imports behind one shared TTV budget as a continuous relaxation,
producing a finite upper bound without restricting the real solve to its
no-transfer maximum. Toggling Auto Meta invalidates this max-rate cache.

Crucible input-fluid behavior is unchanged: `packMultiFormulaFast` deliberately
does not cap `pipeIn`, so Reactor Crucible and Expanded Crucible may receive any
number of distinct liquid types that fit the shared cache. Only output ports,
solid belt inputs, and cache slots are checked.

---

## Interactive performance architecture

HiGHS is pinned to npm package version `1.15.1`. The main production solve,
Meta candidate solves, canonical solve, and solo-max bound solves use
`solver_worker.js`. The UI sends a model object; the worker serialises it to
CPLEX LP text and calls the HiGHS WASM module. `solveLP` remains on the main
thread only as a compatibility fallback when workers are unavailable.

HiGHS in WASM is single-threaded, so `solveLPAsync` runs a pool of up to
four workers (`LP_POOL_SIZE`: hardware threads − 1, at most 4), all started
with the first solve so each has HiGHS loaded before a batch needs it. A
solve goes to the first idle worker, else the least loaded. Solves issued
one after another still run one at a time; only callers that issue several
at once gain: the max-rate rebuild, and the Metastorage candidate scan. The
scan solves each candidate on a shallow copy of the model (installing one
replaces only `variables.meta_import` and `constraints.meta_ttv`) and then
picks the best in candidate order, exactly as the one-at-a-time loop did.
A worker error takes the whole pool down to the main-thread fallback.

Two structural caches remove repeated work without caching any user-adjustable
bounds:

- `getCachedBipartiteGraph` keeps a 32-entry LRU keyed by ordered target IDs
  and recipe overrides. Raw and facility limits are deliberately absent because
  they change LP bounds, not graph reachability.
- `getGraphModelIndex` stores immutable sparse non-zero coefficient lists in a
  `WeakMap` per graph. Balance, raw-input, objective, and gas-drain rows walk
  these lists instead of rescanning every recipe for every item.

While a slider is active, summary and usage renderers compare structural keys
and update existing rate, width, count, power, and tooltip nodes. They rebuild
the panel only when the active resources/facilities/segments actually change.
The pointer-up settled solve still performs a complete render and persists the
final state.

`getSolverPerformanceSnapshot()` returns the latest 60 completed samples,
including total, worker compile/solve/round-trip, packer, summary, usage, and
input-lag timings. This is the first place to inspect before changing cadence or
moving another phase across the worker boundary.

---

## Known traps when modifying

- **Adding a recipe to the graph by hand:** use `addRecipeToGraph` inside
  `buildBipartiteGraph` — it maintains all four index maps consistently.
  Skipping any map will cause the graph to be silently incomplete.

- **Changing the augmentation criterion:** anything other than
  `isDisposalOnlyRecipe(cons)` can let in alternate normal producers. They
  form unexpected multi-producer groups that the single-recipe LP didn't
  account for, leading to wrong or missing balance equations.

- **Facility cap = 0:** the `ub_net_X` guard uses `mx === undefined || mx ===
null || !isFinite(mx)` — NOT `!mx`. Zero is a valid upper bound (facility
  cap=0 means the item can't be produced). The `solveMaxForItem` fallback
  likewise uses `>= 0` not `> 0`.

- **Pinned items at rate ≈ 0:** these are excluded from `pinnedIds`. A
  `equal: 0` equality constraint is almost always unintentional (e.g. the
  user dragged a slider to the left edge). Free (`min: 0`) is the safer default.

- **Residual snap threshold (1e-3, or 2e-5 of the item's output):** if you
  tighten it below LP arithmetic noise, you'll see phantom non-zero rates. If you loosen it above real
  minimum production rates, you'll accidentally zero out legitimate results.

- **The `integerOnly` flag is inverted from its name — it now means
  *time-share*.** Flag **off** (default) = dedicated → each recipe gets an
  integer building-count var `b_ri ≥ x_ri` (in `generals`) and the cap is
  `Σ b_ri ≤ cap`, so it binds on whole units while production `x_ri` stays
  continuous (don't force `x_ri` itself integer — that makes a lone fractional
  recipe like 10.978 infeasible). Flag **on** = time-share → no `b` vars, slot
  cap `Σ x_ri ≤ cap`, packer rounds `⌈Σ d⌉`. The `b`-var MIP is added only for
  *capped single-formula* facilities (multi-formula is the packer's job).

---

## Where to look for what

| If you want to …                         | Look at                                                     |
| ---------------------------------------- | ----------------------------------------------------------- |
| Change recipe-pick heuristic             | `selectRecipe` in `solver_pipeline.js`                      |
| Add a new raw resource                   | `rawLimits[]` + `raw_R` constraint loop in `runSolver`      |
| Add a new facility type                  | `facilityLimits[]` + `fac_F` constraint loop in `runSolver` |
| Toggle time-share for a facility         | `f.integerOnly` on the `facilityLimit` entry (UI `⇄` toggle / URL `:i`); applied in `packBins` |
| Debug "why isn't recipe X running?"      | Log `recipeFacilityCounts` after Phase 4                    |
| Debug "why is item X at 0?"             | Check `soloMaxRate[X]`; if 0, a cap is binding              |
| Verify caps hold                         | Phase 5 sanity check (`rawAndFacilityUsage`)                |
| Swap the LP solver                       | `compileLP` / `solveLPAsync` in `solver_pipeline.js` and `solver_worker.js` |
| Change surplus penalty                   | `assets/solver_config.js` → `weights.surplus`               |
| Change machine penalty                   | `assets/solver_config.js` → `weights.machine`               |
| Understand battery display               | `computeSummary` in `endfield_calculator.js`                |
| Change facility/power counting            | `buildPlanAggregates` in `solver_pipeline.js`                |
| Change automatic Metastorage selection    | `_metastorageCandidates` + Phase 3 in `solver_pipeline.js`    |
| Change how outposts pay / the depot / hoard | `_addOutpostBlock` in `solver_pipeline.js`, settings and ledger in `outposts.js` |

---

## Reading order for a newcomer

1. Skim this doc top to bottom.
2. Read `runSolver` end to end in `solver_pipeline.js` — the phase banners match this doc.
3. Read `buildBipartiteGraph` — the structural decisions here shape everything the LP sees.
4. Read `selectRecipe`, `isDismantleRecipe`, `isDisposalOnlyRecipe` — understand why certain recipes are filtered.
5. Read the augmentation pass in `buildBipartiteGraph` — this is where recyclers enter.
6. Glance at `compileLP` + `solveLP` — know what the LP rows look like when handed to HiGHS.
7. Read `solveItemMax` + `solveMaxForItem` — understand how soloMaxRate is computed and cached.
