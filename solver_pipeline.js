/*
 * ═══════════════════════════════════════════════════════════════════════════
 *  ENDFIELD PRODUCTION SOLVER — PIPELINE  (solver_pipeline.js)
 * ═══════════════════════════════════════════════════════════════════════════
 *
 *  This file owns everything that turns user inputs into a solved production
 *  schedule:
 *
 *    1. HiGHS LP adapter   — compileLP / solveLP / setHighsInstance
 *    2. Max-rate cache      — per-item ceiling via mini-LP; invalidated on limit changes
 *    3. Pipeline helpers    — calcRate, recipe selectors
 *    4. Graph builder       — DFS + byproduct-recycler augment + cycle repair
 *    5. Flow analysis       — net item rates and raw/facility usage from a schedule
 *    6. Solver state        — cached last result, throttle handle, timing
 *    7. Solver core         — runSolver (single global LP), updateSlidersInPlace, logS
 *
 *  End-to-end flow inside runSolver
 *  ─────────────────────────────────
 *
 *    production[], rawLimits, facilityLimits
 *                    │
 *     Phase 1 ───────┤  buildBipartiteGraph
 *                    │  DFS from each target → add ALL viable recipes per item
 *                    │  Augment: add FD-byproduct recyclers (e.g. xiranite purifier)
 *                    │  Repair:  inject all viable recipes for cycle-stranded items
 *                    │
 *     Phase 2 ───────┤  Build LP
 *                    │  Variables : x_ri  — facility count for recipe r (≥ 0)
 *                    │              surp_X — surplus absorber for zero-price dead ends
 *                    │  Constraints:
 *                    │    bal_X   net production ≥ 0  (= pinnedRate for fixed items)
 *                    │    raw_R   Σ consumption ≤ rawCap
 *                    │    fac_F   Σ facility counts ≤ facCap
 *                    │    ub_net_X  net production ≤ singleMaxRate[X]  (unbounded guard)
 *                    │  Objective: single-pass weighted
 *                    │    max  value − (MACHINE_PENALTY + POWER_WEIGHT·kW) · Σ x_ri
 *                    │    where value = Σ price(X)×net_rate(X) − SURPLUS_PENALTY·Σ surp_X.
 *                    │    The tiny penalties regularise degenerate optima so rates come
 *                    │    out clean.  (pinAll → just min Σ x_ri.)  Building-count
 *                    │    optimisation lives in the Phase-3 packer, not here.
 *                    │  Building-count MIP: dedicated (NOT time-shared) capped
 *                    │    single-formula facilities get an integer building var
 *                    │    b_ri ≥ x_ri per recipe with Σ b_ri ≤ cap — so the cap binds
 *                    │    on whole units (10+2=12, not ⌈9.84⌉+⌈2.16⌉=13) while
 *                    │    production x_ri stays continuous (a lone 10.978 → b=11 fits).
 *                    │    Time-shared facilities (the integerOnly flag) keep the slot
 *                    │    cap; the packer rounds their shared total (⌈Σx⌉).
 *                    │
 *     Phase 3 ───────┤  Solve via HiGHS (CPLEX LP text → WebAssembly)
 *                    │
 *     Phase 3b ──────┤  Canonicalise: pin solved target outputs, re-solve for
 *                    │  the minimal-facility mix.  Makes the recipe mix (and thus
 *                    │  the Phase-3 bin packing) a deterministic function of the
 *                    │  outputs, so pinning a target at its own value is a no-op.
 *                    │
 *     Phase 4 ───────┤  Extract recipeFacilityCounts from x_ri solution values
 *                    │
 *     Phase 5 ───────┤  Sanity check — abort if LP solution violates any cap by > 0.5
 *                    │
 *     Phase 6 ───────┤  Apply results
 *                    │  Snap LP residuals → 0 (< 1e-3 or < 2e-5 of output)
 *                    │  Write p.rate, mark p.optimized, cache _lastGraph / _lastFacilityCounts
 *                    │  Render summary + usage bars
 *                    │
 *     Phase 3*───────┤  Building packer (packBins, at render time) — turns the LP's
 *                    │  per-recipe slot demands into integer PHYSICAL buildings;
 *                    │  twin-aware MILP for the multi-formula crucibles.  See
 *                    │  PACKER_PIPELINE.md.
 *
 *  Power (battery) consumption is NOT part of the LP.  Battery cost is a
 *  post-solve display subtraction: computeSummary subtracts pb.rate from
 *  netRates[pb.matId].  This keeps the LP constraints clean and lets the
 *  user see the gross vs net split explicitly.
 *
 *  singleMaxRate and the unbounded guard
 *  ────────────────────────────────────
 *  Without raw/facility caps, a self-sustaining production cycle (e.g. the
 *  moss/seed loop) makes the profit objective unbounded — HiGHS returns
 *  "Infeasible or Unbounded".  The fix is to cap every priced item's net
 *  production at the most it could ever be if that item were the only target
 *  (singleMaxRate, computed by a mini-LP).  These ub_net_X constraints bound
 *  the objective without affecting the LP's optimal solution when caps are
 *  present — a cap-constrained optimum is always ≤ the unconstrained
 *  singleMax.  singleMaxRate is computed lazily and cached; _singleMaxDirty causes
 *  a full rebuild only when limits or item list changes.
 *
 *  Globals consumed from endfield_calculator.js (present at call time):
 *    production, rawLimits, facilityLimits, prices, powerBatteries
 *    tempPinnedId
 *    priceOf, prodEntry, isFixed, recipeFor, getSolverWeight
 *    computeSummary, renderProducts, fmt, setSliderFill
 *
 *  Globals consumed from outposts.js:
 *    outpostModel (_addOutpostBlock), summaryMoney (the solve log)
 *
 *  Globals consumed from assets/recipes.js:
 *    recipesByOutput, recipesByInput, recipeById, forcedRawSet, forcedDisposalSet
 *
 *  Globals consumed from assets/items.js:
 *    itemById
 *
 * ═══════════════════════════════════════════════════════════════════════════
 */

/* ═══════════════════════════════════════════════
   § 1  HIGHS LP SOLVER ADAPTER

   The solver pipeline emits LP models as plain JS objects:
     {
       optimize:    string,           // objective variable name
       opType:      'max' | 'min',
       constraints: { name: { max|min|equal: number } },
       variables:   { name: { [constraintOrObj]: coef } },
       generals?:   string[]          // optional: variable names declared as integers
     }

   compileLP serialises this into CPLEX LP format text;  solveLP runs it
   through HiGHS and returns:
     { feasible: bool, result: number, [varName]: value }

   When generals is non-empty, compileLP appends a "General" section before
   "End", turning the solve into a MIP.  HiGHS handles both LP and MIP via
   the same solve() call — no adapter changes needed.

   HiGHS is loaded as a WebAssembly module. index.html awaits the WASM
   promise and calls setHighsInstance(solver) to install it. While _highs
   is null, isHighsReady() returns false and runSolver aborts with a user-
   visible message rather than a JS exception.
═══════════════════════════════════════════════ */

// Resolved HiGHS WebAssembly instance; null until setHighsInstance is called.
let _highs = null;
const _bipartiteGraphCache = new Map();
const _graphModelIndexCache = new WeakMap();

function isHighsReady() { return !!_highs; }

// Queued solve from before HiGHS was ready — drained by setHighsInstance.
let _pendingSolve = null;

// Called by the index.html bootstrap once the HiGHS WASM promise resolves.
// If the app already has production items (e.g. state was restored from
// localStorage before the WASM was ready), invalidate max bounds and let the
// worker-backed global solve refresh them without blocking startup.
function setHighsInstance(h) {
  _highs = h;
  if (typeof production !== 'undefined' && production.length) {
    invalidateMaxCache();
    const pending = _pendingSolve || { inPlace: false, pinAll: !autoSolveOn() };
    _pendingSolve = null;
    runSolver(pending.inPlace, pending.pinAll);
  }
}
// If the HiGHS WASM resolved before this script loaded, the head bootstrap
// stashed the instance in window._highsPending — consume it now.
if (window._highsPending) {
  const pendingHighs = window._highsPending;
  window._highsPending = null;
  // Finish initialising this script's caches/state before the pending solver
  // can trigger a restored-state solve.
  setTimeout(() => setHighsInstance(pendingHighs), 0);
}

// compileLP: serialise an LP model object into CPLEX LP format text.
//
// CPLEX LP format is a whitespace-sensitive text format that HiGHS accepts.
// Layout:
//   Maximize / Minimize
//     obj: <expr>
//   Subject To
//     <name>: <expr> <= / >= / = <bound>
//   End
//
// All variables default to [0, ∞) in CPLEX LP — no Bounds section needed
// because every variable here is either a facility count (x_ri ≥ 0) or a
// surplus absorber (surp_X ≥ 0).
// When model.generals is non-empty, a "General" section is appended so HiGHS
// treats those variables as integers, turning the problem into a MIP.
function compileLP(model) {
  const objName    = model.optimize;
  const opType     = (model.opType || 'max').toLowerCase();
  const objKeyword = opType === 'min' ? 'Minimize' : 'Maximize';

  // Walk all variables once, bucketing each non-zero coefficient into the
  // objective term list or the appropriate constraint term list.
  const constraintTerms = new Map();
  for (const cname of Object.keys(model.constraints)) constraintTerms.set(cname, []);
  const objTerms = [];

  for (const vname of Object.keys(model.variables)) {
    const coefs = model.variables[vname];
    for (const key of Object.keys(coefs)) {
      const c = coefs[key];
      if (!isFinite(c) || c === 0) continue;
      const term = (c < 0 ? '- ' : '+ ') + Math.abs(c) + ' ' + vname;
      if (key === objName) objTerms.push(term);
      else if (constraintTerms.has(key)) constraintTerms.get(key).push(term);
    }
  }

  const stripLeadingPlus = s => s.replace(/^\+\s+/, '');
  const objExpr = objTerms.length ? stripLeadingPlus(objTerms.join(' ')) : '0';

  const cLines = [];
  for (const [cname, bound] of Object.entries(model.constraints)) {
    const terms = constraintTerms.get(cname);
    if (!terms || !terms.length) continue;  // HiGHS rejects empty constraint rows
    const expr = stripLeadingPlus(terms.join(' '));
    if ('max' in bound)        cLines.push('  ' + cname + ': ' + expr + ' <= ' + bound.max);
    else if ('min' in bound)   cLines.push('  ' + cname + ': ' + expr + ' >= ' + bound.min);
    else if ('equal' in bound) cLines.push('  ' + cname + ': ' + expr + ' = '  + bound.equal);
  }

  const generalSection = (model.generals && model.generals.length)
    ? '\nGeneral\n  ' + model.generals.join('\n  ') + '\n'
    : '';
  return objKeyword + '\n  obj: ' + objExpr + '\nSubject To\n' + cLines.join('\n') + generalSection + '\nEnd\n';
}

// solveLP: run a model through HiGHS and return a flat result map.
// HiGHS' solve() returns a HighsSolution object; this adapter reshapes it
// into { feasible, result, [varName]: value } so call sites are insulated
// from HiGHS' internal return shape.
function solveLP(model) {
  if (!_highs) throw new Error('HiGHS not initialised');
  // model.options (e.g. { time_limit: 0.15 }) is forwarded to HiGHS verbatim.
  // A MILP time limit lets the packer return its best-found integer solution
  // promptly rather than spending seconds proving optimality on every frame.
  const lp = compileLP(model);
  let text;
  try {
    text = model.options ? _highs.solve(lp, model.options) : _highs.solve(lp);
  } catch (error) {
    // Same retries as solver_worker.js: HiGHS 1.15.1 now and then fails a
    // MIP with "HiGHS error -1" on one search path that another random seed,
    // or no presolve, gets past.
    for (const extra of [{ random_seed: 7 }, { presolve: 'off' }]) {
      try { text = _highs.solve(lp, { ...(model.options || {}), ...extra }); break; } catch { /* next retry */ }
    }
    if (!text) throw error;
  }
  return _flattenHighsSolution(text);
}

function _flattenHighsSolution(text) {
  // 'Optimal' is the clean case.  Under a MILP time limit HiGHS reports a
  // different status ('Time limit reached') while still returning the best
  // integer incumbent in Columns — accept that too, as long as a primal
  // solution is present and the model wasn't proven Infeasible/Unbounded.
  const feasible = text.Status === 'Optimal'
    || (!!text.Columns && text.ObjectiveValue != null && isFinite(text.ObjectiveValue)
        && text.Status !== 'Infeasible' && text.Status !== 'Unbounded' && text.Status !== 'Empty');
  const out = { feasible, result: text.ObjectiveValue, status: text.Status };
  if (feasible && text.Columns) {
    for (const [name, col] of Object.entries(text.Columns)) out[name] = col.Primal;
  }
  return out;
}

// LPs run in a dedicated worker so dragging, model serialisation, max-bound
// helpers and Meta candidate scans do not monopolise the UI thread.
// Synchronous solveLP remains a compatibility fallback for blocked workers.
// A small pool: HiGHS in WASM is single-threaded, so solves issued together
// (the per-item max rates, the Metastorage candidates) run side by side, one
// per worker. All workers start with the first solve, so each has HiGHS
// loaded before a batch needs it; a solve goes to the first idle worker,
// else the least loaded.
const LP_POOL_SIZE = Math.max(1, Math.min(4, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2) - 1));
const _lpWorkers = [];   // { worker, pending: Map id → { resolve, reject, started } }
let _lpWorkerDisabled = false;
let _lpWorkerRequestId = 0;
let _lastLPWorkerStats = { compileMs: 0, solveMs: 0, roundTripMs: 0, lpBytes: 0 };

function _startLPWorker() {
  const slot = { worker: new Worker('solver_worker.js?v=' + (window.APP_BUILD || '')), pending: new Map() };
  slot.worker.onmessage = event => {
    const { id, solution, error, compileMs, solveMs, lpBytes } = event.data || {};
    const pending = slot.pending.get(id);
    if (!pending) return;
    slot.pending.delete(id);
    if (error) pending.reject(new Error(error));
    else {
      _lastLPWorkerStats = {
        compileMs: Number(compileMs) || 0,
        solveMs: Number(solveMs) || 0,
        roundTripMs: performance.now() - pending.started,
        lpBytes: Number(lpBytes) || 0,
      };
      pending.resolve(_flattenHighsSolution(solution));
    }
  };
  slot.worker.onerror = event => {
    // A worker that fails (blocked CDN import, crash) takes the pool down:
    // its solves fall back to the main thread, and so do later ones.
    const error = new Error(event.message || 'LP worker failed');
    _lpWorkers.forEach(s => {
      s.pending.forEach(pending => pending.reject(error));
      s.pending.clear();
      s.worker.terminate();
    });
    _lpWorkers.length = 0;
    _lpWorkerDisabled = true;
  };
  _lpWorkers.push(slot);
  return slot;
}

function _getLPWorker() {
  if (_lpWorkerDisabled || typeof Worker === 'undefined') return null;
  try {
    while (_lpWorkers.length < LP_POOL_SIZE) _startLPWorker();
    const idle = _lpWorkers.find(s => !s.pending.size);
    if (idle) return idle;
    return _lpWorkers.reduce((a, b) => (b.pending.size < a.pending.size ? b : a));
  } catch (error) {
    _lpWorkerDisabled = true;
    return null;
  }
}

async function solveLPAsync(model) {
  const slot = _getLPWorker();
  if (!slot) return solveLP(model);
  const id = ++_lpWorkerRequestId;
  try {
    return await new Promise((resolve, reject) => {
      slot.pending.set(id, { resolve, reject, started: performance.now() });
      // Structured cloning is substantially cheaper than constructing the LP
      // text here, and lets the worker own both serialisation and HiGHS.
      slot.worker.postMessage({ id, model });
    });
  } catch (error) {
    // Preserve functionality in browsers that block workers/CDN imports.
    return solveLP(model);
  }
}

// solveLexicographic: solve a sequence of objectives in strict priority order.
// (Currently unused — the main LP and the packer both use single weighted
// objectives — but kept as a tested utility for multi-objective solves.)
// Each pass optimises one objective, then pins its achieved optimum (± a tiny
// tolerance) as a constraint so later passes can only break ties — never
// sacrifice a higher-priority objective.  This replaces blended weighted
// penalties (which conflate objectives of different magnitudes) with a clean
// lexicographic order, matching how the reference planner ranks
// rawCost/buildings/power.
//
// objectives: ordered array of
//   { key, op:'max'|'min', capKey?, capDir?:'min'|'max', tol? }
//   key    — the objective variable-coefficient key (e.g. 'value', 'facc').
//   capKey — constraint name used to pin this pass's optimum for later passes.
//            Every variable must already carry a `capKey` coef equal to its
//            `key` coef (the caller mirrors them at model-build time).  Omit on
//            the last objective (nothing left to pin).
//   capDir — 'min' to add `>= optimum - slack` (for a maximised objective),
//            'max' to add `<= optimum + slack` (for a minimised objective).
//   tol    — absolute slack added to the pin.  relTol — slack proportional to
//            |optimum| (so value preservation stays safe across magnitudes).
//
// Returns the final pass's result, or the last feasible result if a later pass
// turns infeasible (defensive — shouldn't happen, the prior optimum is always
// feasible for the next pass; if a slack is mis-tuned we degrade to the
// higher-priority optimum rather than failing).
function solveLexicographic(baseConstraints, variables, generals, objectives, solveFn = solveLP) {
  let constraints = { ...baseConstraints };
  let result = null;
  for (let i = 0; i < objectives.length; i++) {
    const o = objectives[i];
    const r = solveFn({ optimize: o.key, opType: o.op, constraints, variables, generals });
    if (!r || !r.feasible) return result || r;
    result = r;
    if (i < objectives.length - 1 && o.capKey) {
      const star = r.result || 0;
      const slack = (o.tol || 0) + (o.relTol || 0) * Math.abs(star);
      constraints = {
        ...constraints,
        [o.capKey]: o.capDir === 'min' ? { min: star - slack } : { max: star + slack },
      };
    }
  }
  return result;
}


/* ================================================================
   ENDFIELD 1.4 GAS SUSTAIN DATA

   The new gas recipes have two costs that are not ordinary recipe
   inputs in the game data:

     - every PLACED transmuter drains 6 catalyst items/min, even idle;
     - gas-environment recipes require an always-on Gas Dispersing Unit.

   extract_recipes.py now persists the vaporizer facility/consumer recipes and
   gasEnv tags in the generated assets. installGasSustainData() remains a
   compatibility backstop for older assets, adding only missing records before
   endfield_calculator.js builds its indexes. The LP helpers below use integer
   placement variables so catalyst and environment costs follow whole buildings,
   not fractional recipe load.
================================================================ */

const GAS_SUSTAIN_CONFIG = Object.freeze({
  machinesPerVaporizer: 4,
  facilityDrains: new Map([
    ['transmuter_1', { itemId: 'item_liquid_xiranite', ratePerMinute: 6 }],
    ['transmuter_2', { itemId: 'item_gas_xiranite', ratePerMinute: 6 }],
  ]),
  recipeEnvironments: new Map([
    ['gas_reactor_gas_copper_enr2_1', 3],
    ['liquid_purifier_gas_copper_enr_2', 1],
    ['liquid_purifier_gas_xiranite_enr_2', 1],
    ['xiranite_oven_xiranite_powder_2', 1],
  ]),
  vaporizerEnvironments: new Map([
    [1, { itemId: 'item_gas_inert', recipeId: 'vaporize_item_gas_inert' }],
    [2, { itemId: 'item_gas_water', recipeId: 'vaporize_item_gas_water' }],
    [3, { itemId: 'item_gas_acid', recipeId: 'vaporize_item_gas_acid' }],
    [4, { itemId: 'item_gas_xiranite', recipeId: 'vaporize_item_gas_xiranite' }],
  ]),
});

// Source facilities and Metastorage are data-driven in newly generated assets.
// These defaults keep older checked-out assets compatible until
// extract_recipes.py is run again. The source rates match the beta calculator:
// solids use one 30/min Depot Unloader, liquids one 60/min pump, and Inergen
// one 20/min Gas Extractor.
const DEFAULT_RAW_MATERIAL_SOURCES = Object.freeze({
  item_originium_ore: { facilityId: 'unloader_1', ratePerMinute: 30 },
  item_quartz_sand: { facilityId: 'unloader_1', ratePerMinute: 30 },
  item_iron_ore: { facilityId: 'unloader_1', ratePerMinute: 30 },
  item_copper_ore: { facilityId: 'unloader_1', ratePerMinute: 30 },
  item_muck_feces_1: { facilityId: 'unloader_1', ratePerMinute: 30 },
  item_liquid_water: { facilityId: 'pump_1', ratePerMinute: 60 },
  item_liquid_acid: { facilityId: 'pump_2', ratePerMinute: 60 },
  item_gas_inert: { facilityId: 'gas_pump_1', ratePerMinute: 20 },
});

const DEFAULT_METASTORAGE = Object.freeze({
  sourceDomain: 'domain_1',
  destinationDomain: 'domain_2',
  ttvCapPerCycle: 1500,
  cycleSeconds: 3600,
  itemCosts: Object.freeze({
    item_bottled_food_1: 10, item_bottled_food_2: 20, item_bottled_food_3: 50,
    item_bottled_rec_hp_1: 10, item_bottled_rec_hp_2: 20, item_bottled_rec_hp_3: 50,
    item_carbon_enr: 1, item_carbon_enr_powder: 1, item_carbon_mtl: 1,
    item_carbon_powder: 1, item_crystal_enr: 2, item_crystal_enr_powder: 2,
    item_crystal_powder: 1, item_crystal_shell: 1, item_equip_script_1: 10,
    item_equip_script_2: 20, item_equip_script_3: 50, item_glass_bottle: 2,
    item_glass_cmpt: 1, item_glass_enr_bottle: 5, item_glass_enr_cmpt: 2,
    item_iron_bottle: 2, item_iron_cmpt: 1, item_iron_enr: 2,
    item_iron_enr_bottle: 5, item_iron_enr_cmpt: 2, item_iron_enr_powder: 2,
    item_iron_nugget: 1, item_iron_ore: 1, item_iron_powder: 1,
    item_originium_enr_powder: 1, item_originium_ore: 1, item_originium_powder: 1,
    item_plant_bbflower_1: 1, item_plant_bbflower_powder_1: 1,
    item_plant_bbflower_seed_1: 1, item_plant_grass_1: 1, item_plant_grass_2: 1,
    item_plant_grass_powder_1: 1, item_plant_grass_powder_2: 1,
    item_plant_grass_seed_1: 1, item_plant_grass_seed_2: 1, item_plant_moss_1: 1,
    item_plant_moss_2: 1, item_plant_moss_3: 1, item_plant_moss_enr_powder_1: 1,
    item_plant_moss_enr_powder_2: 1, item_plant_moss_powder_1: 1,
    item_plant_moss_powder_2: 1, item_plant_moss_powder_3: 1,
    item_plant_moss_seed_1: 1, item_plant_moss_seed_2: 1, item_plant_moss_seed_3: 1,
    item_proc_battery_1: 20, item_proc_battery_2: 20, item_proc_battery_3: 50,
    item_proc_bomb_1: 5, item_quartz_enr: 2, item_quartz_enr_powder: 2,
    item_quartz_glass: 1, item_quartz_powder: 1, item_quartz_sand: 1,
  }),
});

const DEFAULT_POWER_FUELS = Object.freeze({
  item_proc_battery_1: { powerGeneration: 220, fuelPerMinutePerBank: 1.5 },
  item_proc_battery_2: { powerGeneration: 420, fuelPerMinutePerBank: 1.5 },
  item_proc_battery_3: { powerGeneration: 1100, fuelPerMinutePerBank: 1.5 },
  item_proc_battery_4: { powerGeneration: 1600, fuelPerMinutePerBank: 1.5 },
  item_proc_battery_5: { powerGeneration: 3200, fuelPerMinutePerBank: 1.5 },
});

function gasEnvironmentForRecipe(recipe) {
  const env = recipe?.gasEnv ?? GAS_SUSTAIN_CONFIG.recipeEnvironments.get(recipe?.id);
  return Number.isFinite(Number(env)) && Number(env) > 0 ? Number(env) : 0;
}

// The out-of-band fuel a recipe burns per unit of load: a transmuter's
// catalyst, or (forge layout mode, display only) the share of forge Xiragen a
// forge product carries. `lp` callers build the model: the forge fuel is
// already in it through the layout duty variables, so they must not see it.
function sustainDrainForRecipe(recipe, lp = false) {
  if (!lp && recipe?._forgeDrain) return recipe._forgeDrain;
  return GAS_SUSTAIN_CONFIG.facilityDrains.get(recipe?.facilityId) || null;
}

// Called from index.html after recipes.json is loaded and before the runtime
// recipe/facility lookup tables are constructed.
function installGasSustainData(db) {
  if (!db || typeof db !== 'object') return db;

  const facilities = [...(db.facilities || [])];
  if (!facilities.some(f => f.id === 'vaporizer_1')) {
    facilities.push({
      id: 'vaporizer_1', power: 0, tier: 4, name: 'Gas Dispersing Unit',
      iconFile: 'vaporizer_1.webp', bandwidth: 2,
      beltInPorts: 0, pipeInPorts: 1, beltOutPorts: 0, pipeOutPorts: 0,
      cacheSlots: 1,
    });
  }
  if (!facilities.some(f => f.id === 'unloader_1')) {
    facilities.push({
      id: 'unloader_1', power: 0, tier: 3, name: 'Depot Unloader',
      iconFile: 'unloader_1.webp', bandwidth: 2,
      beltInPorts: 0, pipeInPorts: 0, beltOutPorts: 1, pipeOutPorts: 0,
      cacheSlots: 1,
    });
  }
  if (!facilities.some(f => f.id === 'power_station_1')) {
    facilities.push({
      id: 'power_station_1', power: 0, tier: 2, name: 'Thermal Bank',
      iconFile: 'power_station_1.webp', bandwidth: 2,
      beltInPorts: 2, pipeInPorts: 0, beltOutPorts: 0, pipeOutPorts: 0,
      cacheSlots: 1,
    });
  }

  const recipes = (db.recipes || []).map(recipe => {
    const gasEnv = gasEnvironmentForRecipe(recipe);
    return gasEnv && recipe.gasEnv == null ? { ...recipe, gasEnv } : recipe;
  });
  const recipeIds = new Set(recipes.map(r => r.id));
  GAS_SUSTAIN_CONFIG.vaporizerEnvironments.forEach((entry, env) => {
    if (recipeIds.has(entry.recipeId)) return;
    recipes.push({
      id: entry.recipeId,
      inputs: [{ itemId: entry.itemId, amount: 6 }],
      outputs: [],
      facilityId: 'vaporizer_1',
      craftingTime: 60,
      beltIn: 0, pipeIn: 1, beltOut: 0, pipeOut: 0,
      buffers: [entry.itemId],
      gasEnvSupport: env,
      synthetic: true,
    });
  });

  return {
    ...db,
    facilities,
    recipes,
    rawMaterialSources: db.rawMaterialSources || DEFAULT_RAW_MATERIAL_SOURCES,
    metastorage: db.metastorage || DEFAULT_METASTORAGE,
    powerFuels: db.powerFuels || DEFAULT_POWER_FUELS,
  };
}


/* ═══════════════════════════════════════════════
   § 2  MAX-RATE CACHE

   For each priced item in the graph, we need an upper bound on how fast
   it can be produced (singleMaxRate).  This is computed by a mini-LP that
   maximises net production of just that item against the current
   raw/facility limits.

   Two-level caching strategy
   ──────────────────────────
   _maxCache   (Map)  — memoises solveItemMax results keyed by
                        itemId + recipeId + facLimits fingerprint + rawLimits fingerprint.
                        Cleared by invalidateMaxCache().

   _singleMaxMap (obj)  — a flat { itemId → maxRate } map rebuilt from
                        _maxCache or solveItemMax calls whenever
                        _singleMaxDirty is true. The dirty flag is set by
                        invalidateMaxCache() (called when limits or item
                        list changes). During drag, _singleMaxDirty stays
                        false, so runSolver skips the rebuild entirely
                        and singleMax lookups are O(1) object reads.
═══════════════════════════════════════════════ */

// Primary memoisation map: cache key → max rate (number).
const _maxCache = new Map();

// Flat itemId → maxRate snapshot; rebuilt lazily from _maxCache/_solveItemMax.
let _singleMaxMap = {};
let _singleMaxDirty = true;

// Production entries always carry a recipeId so the UI can show a selected
// recipe.  The first recipe is merely that UI default; treating it as a hard
// graph override silently removes every alternate route (notably the
// Solid-Gas Heavy Xiranite route).  Only a non-default selection represents an
// explicit user override, which also matches the URL encoder's behaviour.
function isExplicitRecipeOverride(entry) {
  if (!entry?.recipeId) return false;
  const defaultId = recipesByOutput?.[entry.id]?.[0]?.id || '';
  return !!defaultId && entry.recipeId !== defaultId;
}

function productionRecipeOverrides(entries = production) {
  return new Map(entries
    .filter(isExplicitRecipeOverride)
    .map(entry => [entry.id, entry.recipeId]));
}

// Cache key: encodes everything that can affect the max rate for an item —
// the item's chosen recipe, every facility limit, and every raw limit.
// Any change to limits triggers invalidateMaxCache(), which clears the map
// and sets _singleMaxDirty so the next runSolver call rebuilds _singleMaxMap.
function _maxCacheKey(id) {
  const p = prodEntry(id);
  const recipeId = isExplicitRecipeOverride(p) ? p.recipeId : '';
  // Include the time-share flag — it changes the effective facility cap model
  // (building-count vs slots), so the max rate differs and must re-cache.
  const facKey = facilityLimits.map(f => f.gameFacilityId + ':' + f.cap + ':' + (f.integerOnly ? 1 : 0)).join(',');
  const rawKey = rawLimits.map(r => r.matId + ':' + r.cap).join(',');
  const depotKey = (typeof depotItems !== 'undefined' ? depotItems : [])
    .map(d => d.matId + ':' + d.ratePerMin).join(',');
  const metaKey = _metastorageEnabled() ? 'meta:1' : 'meta:0';
  return id + '|' + recipeId + '|' + facKey + '|' + rawKey + '|' + depotKey + '|' + metaKey;
}

// Invalidate both caches — called whenever the limit fingerprint changes.
function invalidateMaxCache() { _maxCache.clear(); _singleMaxDirty = true; }

// _addDepotSupply: a pre-crafted stockpile the plan may draw on, at up to the
// user's per-minute rate. Modelled as a supply variable feeding the item's
// balance row and capped by that rate — the same shape as a raw material cap or
// a Metastorage import, so the LP weighs it against producing the item.
//
// The stock quantity deliberately does NOT enter the model: the LP is a
// steady-state rate problem with no time axis, so a finite quantity has no
// meaning in it. Stock drives the time-to-empty readout only.
//
// Shared by the main LP and the per-item max-rate mini-LP so the slider bound
// reflects the same supply the solve gets.
function _addDepotSupply(constraints, variables, targetId = null) {
  if (typeof depotItems === 'undefined' || !Array.isArray(depotItems)) return;
  depotItems.forEach((d, i) => {
    const rate = Number(d.ratePerMin) || 0;
    if (!(rate > 0)) return;
    const balance = `bal_${d.matId}`;
    // No balance row means the item is a raw material (already governed by its
    // raw cap) or absent from this graph. Either way there is nothing to feed.
    if (!constraints[balance]) return;
    const name = `depot_${i}`;
    const capName = `depot_cap_${i}`;
    constraints[capName] = { max: rate };
    variables[name] = { [balance]: 1, [capName]: 1 };
    if (targetId && d.matId === targetId) variables[name].obj = 1;
  });
}

// _addOutpostBlock: where a priced product's value comes from (outposts.js
// holds the settings and the same model for the summary and the charts).
//
// Each outpost earns stock bills into a reserve at a steady rate and pays them
// out for the goods it lists. Selling every T hours, it can pay at most
// min(rate, reserve cap ÷ T) an hour. A product's output is either sold to an
// outpost that lists it (os_k_X) or hoarded in the depot (xs_X); both count
// at its price, and a sale counts (1 + outpost weight) times over, so the
// plan clears the reserves first and hoards second. The outposts buy only
// from the depot, which holds its per-item cap.
//
// With a hoard period of H hours, a product's slot holds the goods waiting for
// the next trip (up to os·60T) and the hoard banked over the period (xs·60H),
// so output past a full slot is lost (the slack in sold_X). Without one, the
// depot only limits sales, and the hoard is unlimited.
//
// The period is the longest the depot banks for. Past the shortest period
// whose plan banks as much (the knee), a longer one only spreads the same
// full slots over slower products, so runSolver plans for the knee instead
// (_setHoardPeriod, _hoardAllFull). Returns what that needs: { T, H, cap,
// items, osByItem }, or null without a hoard period.
//
//   sold_X:  net output(X) − bu_X − Σ_k os_k_X − xs_X ≥ 0
//   bcap_X:  bu_X ≤ battery burn(X)
//   dcap_X:  Σ_k os_k_X · T/H + xs_X ≤ depot cap ÷ 60H    (hoard period)
//            Σ_k os_k_X ≤ depot cap ÷ 60T                 (none)
//   opr_k:   Σ_X price(X) · os_k_X ≤ bills the outpost pays (per minute)
//
// Power batteries are not in the LP: the summary subtracts what they burn from
// the product's rate and sells what is left, or bills a shortfall at the
// price. bu_X is the burn covered from output, worth a little more than a sale
// so output covers the burn first; a shortfall stays possible, as before.
//
// One item per outpost (Advanced Settings): each outpost buys one product at
// most and each product sells to one outpost at most (x, y, z; never a, a, b
// or ab, cd). opz_k_X ∈ {0,1} opens the lane. A plan that leaves any reserve
// short this way is unsolvable: runSolver checks the sales afterwards
// (_outpostsLeftShort) and reports the outpost.
//
//   one_X:    Σ_k opz_k_X ≤ 1
//   onek_k:   Σ_X opz_k_X ≤ 1
//   lane_k_X: os_k_X − (pays_k ÷ price) · opz_k_X ≤ 0
//
// The forge polish (_forgeImproveCopies) keeps the lanes the solve chose.
function _addOutpostBlock(constraints, variables, generals, soldIds, netTermsByItem, drainTermsByItem) {
  const model = typeof outpostModel === 'function' ? outpostModel() : null;
  const info = { T: model?.sellHours, H: model?.hoardHours, cap: model?.depotCap, items: [], osByItem: new Map() };
  const W = 1 + Math.max(0, getSolverWeight('outpost'));
  const outposts = model?.outposts || [];
  const finite = v => Number.isFinite(v) && v < 1e6;
  const hoard = !!model?.hoardHours && finite(model.hoardCapPerMin);
  const capPerMin = hoard ? model.hoardCapPerMin : model?.itemCapPerMin;
  // A sale's share of the slot, against the hoard's: it waits up to T, the
  // hoard builds over H.
  const saleShare = hoard ? model.sellHours / model.hoardHours : 1;
  const burn = new Map((typeof powerBatteries !== 'undefined' ? powerBatteries : [])
    .map(pb => [pb.matId, Math.max(0, Number(pb.rate) || 0)]));
  outposts.forEach(o => {
    constraints[`opr_${o.k}`] = { max: o.paysPerHour / 60 };
    if (model.unique) constraints[`onek_${o.k}`] = { max: 1 };
  });
  soldIds.forEach(iid => {
    const price = priceOf(iid);
    const row = `sold_${iid}`;
    const add = (ri, c) => { variables[`x_${ri}`][row] = (variables[`x_${ri}`][row] || 0) + c; };
    (netTermsByItem.get(iid) || []).forEach(([ri, c]) => add(ri, c));
    (drainTermsByItem.get(iid) || []).forEach(([ri, rate]) => add(ri, -rate));
    constraints[row] = { min: 0 };
    if (burn.get(iid) > 0) {
      constraints[`bcap_${iid}`] = { max: burn.get(iid) };
      variables[`bu_${iid}`] = { [row]: -1, [`bcap_${iid}`]: 1, value: price * (W + 1) };
    }
    const cap = finite(capPerMin) ? `dcap_${iid}` : null;
    if (cap) constraints[cap] = { max: capPerMin };
    if (cap && hoard) { info.items.push(iid); info.osByItem.set(iid, []); }
    variables[`xs_${iid}`] = { [row]: -1, value: price, ...(cap && hoard ? { [cap]: 1 } : {}) };
    const lanes = outposts.filter(o => o.items.has(iid));
    lanes.forEach(o => {
      const os = `os_${o.k}_${iid}`;
      variables[os] = { [row]: -1, ...(cap ? { [cap]: saleShare } : {}), [`opr_${o.k}`]: price, value: price * W };
      if (cap && hoard) info.osByItem.get(iid).push(os);
      if (!model.unique) return;
      const z = `opz_${o.k}_${iid}`, lane = `lane_${o.k}_${iid}`;
      constraints[lane] = { max: 0 };
      variables[os][lane] = 1;
      variables[z] = { [lane]: -(o.paysPerHour / 60) / price, [`one_${iid}`]: 1, [`onek_${o.k}`]: 1 };
      generals.push(z);
    });
    if (model.unique && lanes.length) constraints[`one_${iid}`] = { max: 1 };
  });
  return hoard && info.items.length && info.cap > 0 ? info : null;
}

// Rewrites the dcap rows for a hoard period of H hours (see _addOutpostBlock).
function _setHoardPeriod(constraints, variables, info, H) {
  info.items.forEach(iid => {
    const row = `dcap_${iid}`;
    constraints[row] = { max: info.cap / (60 * H) };
    info.osByItem.get(iid).forEach(os => { variables[os][row] = info.T / H; });
  });
}
// A plan whose every product made fills its slot by H, with something
// hoarded: the most the depot can bank, so the period may be past the knee.
// One slot left part-empty means a longer period would bank more.
function _hoardAllFull(result, info, H) {
  let hoarded = false;
  for (const iid of info.items) {
    const xs = Number(result[`xs_${iid}`]) || 0;
    const os = info.osByItem.get(iid).reduce((s, n) => s + (Number(result[n]) || 0), 0);
    if (xs + os < 1e-6) continue;
    if (os * info.T / H + xs < (info.cap / (60 * H)) * (1 - 1e-4)) return false;
    if (xs > 1e-6) hoarded = true;
  }
  return hoarded;
}
// What a plan sells (stock bills a minute) and banks over H hours.
function _hoardScore(result, info, H) {
  let sales = 0, hoard = 0;
  info.items.forEach(iid => {
    const p = priceOf(iid);
    hoard += p * (Number(result[`xs_${iid}`]) || 0) * 60 * H;
    info.osByItem.get(iid).forEach(n => { sales += p * (Number(result[n]) || 0); });
  });
  return { sales, hoard };
}
// The last knee found, for the model it was found on (the model with its dcap
// rows set to H = 1): `knee` once found, else `below`, a period known to be
// short of it. A drag past the knee then re-solves at the knee, unsearched.
let _hoardKneeMemo = { sig: '', knee: null, below: 0 };
// The hoard chart's height for that same model: the depot value a minute of
// the plan for the shortest period (an hour), the most a plan for any period
// hoards a minute, so the chart keeps one scale as the period changes.
let _hoardPeakMemo = { sig: '', peak: null };

// One item per outpost is a hard rule: after the solve, an outpost its one
// product can't clear makes the plan unsolvable. Returns the first such
// outpost as { name, item, soldTrip, paysTrip }, or null when every reserve
// is cleared (to HiGHS's 6 digits).
function _outpostsLeftShort(result, soldIds) {
  const model = typeof outpostModel === 'function' ? outpostModel() : null;
  if (!model?.unique || !result) return null;
  for (const o of model.outposts) {
    const pays = o.paysPerHour / 60;
    if (!(pays > 0)) continue;
    let paid = 0, best = null, bestV = 0;
    soldIds.forEach(iid => {
      const v = Number(result[`os_${o.k}_${iid}`]) || 0;
      if (v <= 0) return;
      paid += v * priceOf(iid);
      if (v * priceOf(iid) > bestV) { bestV = v * priceOf(iid); best = iid; }
    });
    if (pays - paid > Math.max(1e-4, pays * 1e-4)) {
      const T = model.sellHours * 60;
      return { name: o.name || o.id, item: best, soldTrip: paid * T, paysTrip: pays * T };
    }
  }
  return null;
}

// _addFacilityCaps: build the per-facility cap constraints, shared by the main
// LP and the per-item max-rate mini-LP so both honour the same model.
// Dedicated single-formula capped facilities (time-share off) get an integer
// building-count var b_ri ≥ x_ri per recipe with Σ b_ri ≤ cap; everything else
// caps Σ x_ri ≤ cap (slots).  Pushes any b_ri names into `generals` (→ MIP).
function _addFacilityCaps(constraints, variables, generals, recipeList, placementVarByIndex = new Map()) {
  // Recipe index -> variable that actually consumes one unit of the hard cap.
  // For dedicated facilities this is the whole-building b_ri variable, not
  // fractional recipe activity x_ri.  Returning the map lets the objective use
  // the exact same physical quantity as the ceiling.
  const capUsageVarByIndex = new Map();
  facilityLimits.forEach(f => {
    const fid = f.gameFacilityId;
    const cName = `fac_${fid}`;
    constraints[cName] = { max: f.cap };
    const dedicatedSingle = (facilityTypeById[fid]?.cacheSlots ?? 1) <= 1 && !f.integerOnly;
    recipeList.forEach((r, ri) => {
      if (r.facilityId !== fid) return;
      const placementName = placementVarByIndex.get(ri);
      if (placementName) {
        // Gas-sustain placement variables represent real whole buildings and
        // are authoritative for caps, even when the UI's time-share flag is on.
        variables[placementName][cName] = (variables[placementName][cName] || 0) + 1;
        capUsageVarByIndex.set(ri, placementName);
      } else if (dedicatedSingle) {
        const bName = `b_${ri}`, bcName = `bc_${ri}`;
        if (!variables[bName]) { variables[bName] = {}; generals.push(bName); }
        constraints[bcName] = { max: 0 };                                   // x_ri − b_ri ≤ 0
        variables[`x_${ri}`][bcName] = (variables[`x_${ri}`][bcName] || 0) + 1;
        variables[bName][bcName] = -1;
        variables[bName][cName] = (variables[bName][cName] || 0) + 1;        // Σ b_ri ≤ cap
        capUsageVarByIndex.set(ri, bName);
      } else {
        variables[`x_${ri}`][cName] = (variables[`x_${ri}`][cName] || 0) + 1; // Σ x_ri ≤ cap
        capUsageVarByIndex.set(ri, `x_${ri}`);
      }
    });
  });
  return capUsageVarByIndex;
}

// Fold raw pickup facilities into the same facility-cap rows. This makes a
// pump/unloader limit constrain its supplied throughput instead of appearing as
// an empty recipe-facility row. Whole-placement overflow is still checked after
// packing because several raw item types can fragment across pickups.
function _addSourceFacilityCaps(constraints, variables, recipeList, placementVarByIndex = new Map()) {
  const sources = window.RECIPES_DB?.rawMaterialSources || DEFAULT_RAW_MATERIAL_SOURCES;
  facilityLimits.forEach(limit => {
    const sourceItems = Object.entries(sources).filter(([, cfg]) =>
      cfg.facilityId === limit.gameFacilityId && cfg.ratePerMinute > 0);
    if (!sourceItems.length) return;
    const cName = `fac_${limit.gameFacilityId}`;
    constraints[cName] = { max: limit.cap };
    sourceItems.forEach(([itemId, cfg]) => {
      recipeList.forEach((recipe, ri) => {
        (recipe.inputs || []).forEach(input => {
          if (input.itemId !== itemId) return;
          const pickupCount = calcRate(input.amount, recipe.craftingTime) / cfg.ratePerMinute;
          variables[`x_${ri}`][cName] = (variables[`x_${ri}`][cName] || 0) + pickupCount;
        });
        const drain = sustainDrainForRecipe(recipe, true);
        if (drain?.itemId !== itemId) return;
        variables[`x_${ri}`][cName] = (variables[`x_${ri}`][cName] || 0)
          + drain.ratePerMinute / cfg.ratePerMinute;
      });
    });
  });
}

// Add the 1.4 gas mechanics to an already-created recipe LP.
//
// For every transmuter or gas-environment recipe, p_ri is an integer placed-
// building variable with x_ri <= p_ri. It is what facility caps, power and the
// vaporizer coverage row count, because those follow whole buildings.
//
// Catalyst balance is charged to x_ri, not p_ri. A placed transmuter does drain
// its catalyst continuously, but in-game the drain can be pulse-width modulated
// or batched down to exactly the amount a partially-loaded unit needs, so the
// sustained cost tracks fractional recipe load rather than ceil(load). Charging
// p_ri instead billed a 4.87-load bank of transmuters for 5 whole units of
// catalyst and understated every downstream rate.
//
// Environment rows still use placements and a whole-number vaporizer variable:
//
//   machinesPerVaporizer * x_vaporize - sum(p_env_recipe) >= 0
//
// Returns recipe-index -> placement-variable so facility caps, objectives and
// post-solve building counts all use the identical physical count.
function _addGasSustainConstraints(constraints, variables, generals, recipeList) {
  const placementVarByIndex = new Map();
  const ensurePlacement = ri => {
    if (placementVarByIndex.has(ri)) return placementVarByIndex.get(ri);
    const pName = `p_gas_${ri}`;
    const linkName = `gas_place_${ri}`;
    variables[pName] = variables[pName] || {};
    if (!generals.includes(pName)) generals.push(pName);
    constraints[linkName] = { max: 0 }; // x_ri - p_ri <= 0
    variables[`x_${ri}`][linkName] = (variables[`x_${ri}`][linkName] || 0) + 1;
    variables[pName][linkName] = (variables[pName][linkName] || 0) - 1;
    placementVarByIndex.set(ri, pName);
    return pName;
  };

  recipeList.forEach((recipe, ri) => {
    const drain = sustainDrainForRecipe(recipe, true);
    const gasEnv = gasEnvironmentForRecipe(recipe);
    if (!drain && !gasEnv) return;
    ensurePlacement(ri);
    if (!drain) return;

    const xName = `x_${ri}`;
    const balanceName = `bal_${drain.itemId}`;
    if (constraints[balanceName])
      variables[xName][balanceName] = (variables[xName][balanceName] || 0) - drain.ratePerMinute;

    const rawName = `raw_${drain.itemId}`;
    if (constraints[rawName])
      variables[xName][rawName] = (variables[xName][rawName] || 0) + drain.ratePerMinute;
  });

  const envRecipeIndices = new Map();
  const vaporizerIndexByEnv = new Map();
  recipeList.forEach((recipe, ri) => {
    const env = gasEnvironmentForRecipe(recipe);
    if (env) {
      if (!envRecipeIndices.has(env)) envRecipeIndices.set(env, []);
      envRecipeIndices.get(env).push(ri);
    }
    if (Number(recipe.gasEnvSupport) > 0)
      vaporizerIndexByEnv.set(Number(recipe.gasEnvSupport), ri);
  });

  envRecipeIndices.forEach((indices, env) => {
    const vaporizerIndex = vaporizerIndexByEnv.get(env);
    if (vaporizerIndex == null) return;
    const vaporizerVar = `x_${vaporizerIndex}`;
    if (!generals.includes(vaporizerVar)) generals.push(vaporizerVar);
    const rowName = `gas_env_${env}`;
    constraints[rowName] = { min: 0 };
    variables[vaporizerVar][rowName] = GAS_SUSTAIN_CONFIG.machinesPerVaporizer;
    indices.forEach(ri => {
      const pName = ensurePlacement(ri);
      variables[pName][rowName] = (variables[pName][rowName] || 0) - 1;
    });
  });

  return placementVarByIndex;
}

/* ================================================================
   FORGE LAYOUT MODE (Advanced Settings → Plan forge layouts)

   Instead of one forge-efficiency number, the solver builds Forges of
   Luminance from a catalog of solved layouts (assets/forge_layouts.json,
   exported from forge-array-layouts) and picks whole copies of them.

   In this mode each forge product recipe is a fuel-free converter on the
   virtual `forge_array` facility, one unit = one fully loaded area
   (rollsPerArea items/min, set by syncForgeEfficiency). Per catalog layout k:

     n_k ∈ ℤ≥0   copies built           (forges, facility caps, region space)
     u_k ≥ 0     duty-weighted copies   u_k ≤ n_k
     c_k,t,a ≥ 0 items/min that areas with t stacked projections convert as
                 array type a (L / T / E)

     fuel    Xiragen = consumeRate · forges_k · u_k   (PWM: fuel only the duty)
     areas   Σ_a c_k,t,a / rate(a,t) ≤ count_k,t · u_k   per tier t
     types   Σ forge recipes of type a ≤ Σ_k,t c_k,t,a
     space   copies packed into the regions (_addForgeRegionRows, checked by
             the packer; one copy per region as the fallback)

   rate(a,t) = rollsPerArea · chance: L and T take one projection per tier
   (20/40/60/100 %), an E-Array takes an L plus a T per tier (40/80 %), so
   only areas with 2 or 4 projections can be E. Within one tier, area time
   splits freely between types and products of one type share an area (an
   L area infuses Cuprium and Xiranite alike); the plan view rounds that to
   whole areas.
================================================================ */
const FORGE_ARRAY_FACILITY = 'forge_array';
let _lastForgePlan = null;
let _lastForgeBlock = null;

function forgeWholeFuelOn() {
  return typeof forgeWholeFuel !== 'undefined' && !!forgeWholeFuel;
}

// One item per area, as a solver constraint. Works under PWM too: an area
// counts at its full rate there and the duty only scales the fuel (see
// _addForgeTypeAreas), so whole areas stay linear.
function forgePureOn() {
  return typeof forgePureAreas !== 'undefined' && !!forgePureAreas;
}

function forgeLayoutModeOn() {
  return typeof forgeLayoutMode !== 'undefined' && !!forgeLayoutMode
    && !!window.FORGE_LAYOUTS?.layouts?.length && !!window.RECIPES_DB?.forgeArrays;
}

// Lattice cells a side that a region `tiles` wide holds: 5-tile areas 9
// tiles apart, so 50 → 6 (exactly), 65 → 7, 80 → 9.
function forgeRegionCells(tiles) {
  const { pitch = 9, size = 5 } = window.FORGE_LAYOUTS?.lattice || {};
  return Math.floor((tiles + pitch - size) / pitch);
}

// A layout's footprint: the bounding box, in lattice cells, of its areas and
// forges inside the region it was solved for (forges on the ring outside do
// not count). The catalog's regionShare is this box over the 7 × 7 cells.
// `span` is its longer side: the layout fits a region of at least that many
// cells a side.
const _forgeBoxes = new WeakMap();
function forgeLayoutBox(lay) {
  if (_forgeBoxes.has(lay)) return _forgeBoxes.get(lay);
  const inner = lay.innerCells || window.FORGE_LAYOUTS?.lattice?.innerCells || 7;
  const cells = [...lay.areas, ...lay.forgeList].filter(([x, y]) => x >= 0 && y >= 0 && x < inner && y < inner);
  const xs = cells.map(c => c[0]), ys = cells.map(c => c[1]);
  const box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  box.span = Math.max(box.x1 - box.x0, box.y1 - box.y0) + 1;
  _forgeBoxes.set(lay, box);
  return box;
}

/* One copy per region: the fallback region rule, for when the packing-aware
   copies (_addForgeRegionRows) do not pack after all. Region sizes nest (a
   layout fitting a 50 fits a 65), so copies one to a region fit exactly
   when, for each size s with s' the next smaller one, the copies too big
   for s' are no more than the regions of size s or larger:

     Σ_{k: span_k > s'} n_k ≤ #regions ≥ s                               */
function _forgeRegionRows() {
  const sizes = typeof forgeRegionSizes === 'function' ? forgeRegionSizes() : [65];
  const cells = sizes.map(forgeRegionCells);
  const distinct = [...new Set(cells)].sort((a, b) => b - a);
  return distinct.map((s, i) => ({
    name: `fz_region_${s}`, cells: s, below: distinct[i + 1] || 0,
    max: cells.filter(c => c >= s).length,
  }));
}

/* Packing layouts into a region, cell by cell, so a small build sits in the
   corner of a long diagonal instead of taking a region of its own.

   On the lattice a layout occupies its area cells (inside the region) and its
   forge cells (inside, or on the ring just outside it), and each pole
   projects onto the cell next to its forge. Two layouts fit together when
   they share no cell and neither projects onto a cell of the other (it
   would stack on a foreign area, or hit a forge). Layouts may turn and
   mirror. Cells are bits of a 4-word mask over the region and its ring
   ((N + 2)² ≤ 121 cells), so a fit test is a few ANDs. */
const _FORGE_DIRS = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] };
const _FORGE_DIR_OF = Object.fromEntries(Object.entries(_FORGE_DIRS).map(([d, v]) => [v.join(','), d]));
// The 8 turns and mirrors of the square, applied to a point or direction.
function forgeSym([x, y], s) {
  for (let i = 0; i < s % 4; i++) [x, y] = [-y, x];
  return s >= 4 ? [-x, y] : [x, y];
}
function forgeSymDir(d, s) {
  return _FORGE_DIR_OF[forgeSym(_FORGE_DIRS[d], s).map(v => v || 0).join(',')];
}

function _forgeMask(cells, N) {
  const W = N + 2, m = new Uint32Array(4);
  cells.forEach(([x, y]) => {
    if (x < -1 || y < -1 || x > N || y > N) return;   // projects off the ring: hits nothing
    const i = (y + 1) * W + (x + 1);
    m[i >> 5] |= 1 << (i & 31);
  });
  return m;
}
const _forgeHit = (a, b) => (a[0] & b[0]) | (a[1] & b[1]) | (a[2] & b[2]) | (a[3] & b[3]);
const _forgeOr = (a, b) => Uint32Array.of(a[0] | b[0], a[1] | b[1], a[2] | b[2], a[3] | b[3]);

// Every placement of `lay` in an N × N region: { s, dx, dy, cells, occ, prj,
// inner }: the cells it occupies (as [x, y] and as a mask), the cells it
// projects onto, and how many of its cells lie inside the region (forges on
// the ring do not take region space).
const _forgePlacements = new Map();
function _forgeLayoutPlacements(lay, N) {
  const key = lay.id + '@' + N;
  if (_forgePlacements.has(key)) return _forgePlacements.get(key);
  const out = [], seen = new Set();
  for (let s = 0; s < 8; s++) {
    const A = lay.areas.map(a => forgeSym(a, s));
    const F = lay.forgeList.map(f => forgeSym(f, s));
    const P = lay.poles.map(([x, y, d]) => {
      const [px, py] = forgeSym([x, y], s), [ux, uy] = forgeSym(_FORGE_DIRS[d], s);
      return [px + ux, py + uy];
    });
    const xs = A.map(a => a[0]), ys = A.map(a => a[1]);
    for (let dx = -Math.min(...xs); dx < N - Math.max(...xs); dx++) {
      for (let dy = -Math.min(...ys); dy < N - Math.max(...ys); dy++) {
        const cells = [...A, ...F].map(([x, y]) => [x + dx, y + dy]);
        if (cells.some(([x, y]) => x < -1 || y < -1 || x > N || y > N)) continue;
        const sig = cells.map(c => c.join(',')).sort().join(' ');
        if (seen.has(sig)) continue;
        seen.add(sig);
        out.push({
          s, dx, dy, cells,
          occ: _forgeMask(cells, N),
          prj: _forgeMask(P.map(([x, y]) => [x + dx, y + dy]), N),
          inner: cells.filter(([x, y]) => x >= 0 && y >= 0 && x < N && y < N).length,
        });
      }
    }
  }
  _forgePlacements.set(key, out);
  return out;
}

// A placement for each of `lays` together in one N × N region, or null. The
// search is capped at `budget` placements tried; past it the set counts as
// not fitting, which only ever leaves space unused.
function forgePackRegion(lays, N, budget = 200000) {
  const size = lay => lay.areas.length + lay.forgeList.length;
  // Biggest first; copies of one layout side by side, so each takes a later
  // placement than the one before it (no permutations of identical copies).
  const order = lays.map((lay, i) => ({ lay, i }))
    .sort((a, b) => size(b.lay) - size(a.lay) || (a.lay.id < b.lay.id ? -1 : a.lay.id > b.lay.id ? 1 : 0));
  const placed = new Array(lays.length), at = new Array(lays.length);
  let nodes = 0;
  const go = (k, occ, prj) => {
    if (k === order.length) return true;
    const list = _forgeLayoutPlacements(order[k].lay, N);
    const from = k > 0 && order[k - 1].lay === order[k].lay ? at[k - 1] + 1 : 0;
    for (let j = from; j < list.length; j++) {
      if (++nodes > budget) return false;
      const p = list[j];
      if (_forgeHit(p.occ, occ) || _forgeHit(p.occ, prj) || _forgeHit(p.prj, occ)) continue;
      placed[order[k].i] = p;
      at[k] = j;
      if (go(k + 1, _forgeOr(occ, p.occ), _forgeOr(prj, p.prj))) return true;
    }
    return false;
  };
  return go(0, new Uint32Array(4), new Uint32Array(4)) ? placed : null;
}

/* What the solver needs to know of an N × N region, per layout: whether it
   fits at all, the fewest region cells it can take, how many copies fit
   side by side, and which pairs of layouts cannot share the region. All
   found with the packer, once per region size and layout set. */
const _forgeRegionInfos = new Map();
function _forgeRegionInfo(lays, N) {
  const key = N + ':' + lays.map(l => l.id).join(',');
  if (_forgeRegionInfos.has(key)) return _forgeRegionInfos.get(key);
  const fits = lays.filter(lay => _forgeLayoutPlacements(lay, N).length);
  const cells = new Map(), alone = new Map(), clash = new Set();
  fits.forEach(lay => {
    const least = Math.min(..._forgeLayoutPlacements(lay, N).map(p => p.inner));
    cells.set(lay.id, least);
    let n = 1;
    const most = Math.min(FORGE_REGION_COPIES_MAX, Math.floor(N * N / Math.max(1, least)));
    while (n < most && forgePackRegion(Array(n + 1).fill(lay), N)) n++;
    alone.set(lay.id, n);
  });
  for (let i = 0; i < fits.length; i++) {
    for (let j = i + 1; j < fits.length; j++) {
      if (!forgePackRegion([fits[i], fits[j]], N, 2e6)) clash.add(fits[i].id + '|' + fits[j].id);
    }
  }
  const info = { fits: new Set(fits.map(l => l.id)), cells, alone, clash };
  _forgeRegionInfos.set(key, info);
  return info;
}
// Copies of one layout a region is asked to hold at most: past a few, the
// search for them gets slow and the plans never want them.
const FORGE_REGION_COPIES_MAX = 6;

// Pack copies (`lays`, one layout per copy) into regions `sizes` (tiles),
// in as few regions as will do, the smallest such set first (so the core
// only when the others are not enough). Within a set: biggest copy first,
// each into a region already in use where it still fits beside the others,
// else a fresh one; when a copy has nowhere to go the search backs up and
// tries the earlier copies elsewhere. Returns [{ tiles, cells, members:
// [copy index], places }] for the regions in use, or null when the copies do
// not pack (or each search ran past `budget` region checks). `fewest: false`
// only asks whether they pack at all: one search over every region.
function forgePackCopies(lays, sizes, { budget = 200, fewest = true } = {}) {
  if (!lays.length) return [];
  if (!fewest) return _forgePackInto(lays, sizes, budget, new Map());
  const all = [...sizes].sort((a, b) => a - b);
  const sets = new Map();
  for (let mask = 1; mask < 1 << all.length; mask++) {
    const set = all.filter((_, i) => mask & (1 << i));
    sets.set(set.join(','), set);
  }
  const area = set => set.reduce((s, t) => s + t * t, 0);
  const memo = new Map();
  for (const set of [...sets.values()].sort((a, b) => a.length - b.length || area(a) - area(b))) {
    const packed = _forgePackInto(lays, set, budget, memo);
    if (packed) return packed;
  }
  return null;
}

function _forgePackInto(lays, sizes, budget, memo) {
  const regions = sizes.map(tiles => ({ tiles, cells: forgeRegionCells(tiles) }))
    .sort((a, b) => a.cells - b.cells);
  const size = lay => lay.areas.length + lay.forgeList.length;
  const byId = (a, b) => (lays[a].id < lays[b].id ? -1 : lays[a].id > lays[b].id ? 1 : 0);
  const order = lays.map((_, i) => i).sort((a, b) =>
    forgeLayoutBox(lays[b]).span - forgeLayoutBox(lays[a]).span || size(lays[b]) - size(lays[a]) || byId(a, b));
  const content = regions.map(() => []);
  let checks = 0, over = false;
  // Placements of `members` together in region `ri`, aligned to them, or null.
  const pack = (ri, members) => {
    const sorted = [...members].sort(byId);
    const key = regions[ri].cells + ':' + sorted.map(i => lays[i].id).join(',');
    if (!memo.has(key)) {
      if (++checks > budget) { over = true; return null; }
      memo.set(key, forgePackRegion(sorted.map(i => lays[i]), regions[ri].cells));
    }
    const places = memo.get(key);
    return places && members.map(i => places[sorted.indexOf(i)]);
  };
  const go = j => {
    if (j === order.length) return true;
    const c = order[j], seen = new Set();
    const tries = regions.map((_, ri) => ri)
      .sort((a, b) => (content[b].length > 0) - (content[a].length > 0) || regions[a].cells - regions[b].cells);
    for (const ri of tries) {
      // Regions of one size holding the same copies are interchangeable.
      const sig = regions[ri].cells + ':' + content[ri].map(i => lays[i].id).sort().join(',');
      if (seen.has(sig)) continue;
      seen.add(sig);
      if (!pack(ri, [...content[ri], c])) { if (over) return false; continue; }
      content[ri].push(c);
      if (go(j + 1)) return true;
      content[ri].pop();
      if (over) return false;
    }
    return false;
  };
  if (!go(0)) return null;
  return regions.map((r, ri) => ({ ...r, members: content[ri], places: content[ri].length ? pack(ri, content[ri]) : null }))
    .filter(r => r.members.length)
    .sort((a, b) => b.cells - a.cells);
}

/* Spread a region's packed copies apart. The packer stops at the first
   placement that fits, which crowds the copies into one corner and leaves
   the rest of the region bare. Here each copy in turn moves to the placement,
   among those still fitting beside the others, that is farthest from them:
   the largest gap to its nearest neighbour first, then the largest total
   gap (gap: empty cells between two copies' nearest cells, along the
   wider axis). A move never narrows the smallest gap in the region, so a few
   rounds settle. Display only: which copies share a region is unchanged.
   Returns the new placements, aligned to `lays`. */
function forgeSpreadRegion(lays, N, places, rounds = 8) {
  if (lays.length < 2) return places;
  const placed = [...places];
  const gap = (p, q) => {
    let d = Infinity;
    for (const [ax, ay] of p.cells) {
      for (const [bx, by] of q.cells) {
        const c = Math.max(Math.abs(ax - bx), Math.abs(ay - by));
        if (c < d) d = c;
      }
    }
    return d - 1;
  };
  const score = (i, p) => {
    let min = Infinity, sum = 0;
    placed.forEach((q, j) => {
      if (j === i) return;
      const g = gap(p, q);
      if (g < min) min = g;
      sum += g;
    });
    return [min, sum];
  };
  const better = (a, b) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  for (let round = 0; round < rounds; round++) {
    let moved = false;
    placed.forEach((cur, i) => {
      let occ = new Uint32Array(4), prj = new Uint32Array(4);
      placed.forEach((q, j) => { if (j !== i) { occ = _forgeOr(occ, q.occ); prj = _forgeOr(prj, q.prj); } });
      let best = cur, bestScore = score(i, cur);
      for (const p of _forgeLayoutPlacements(lays[i], N)) {
        if (p === cur || _forgeHit(p.occ, occ) || _forgeHit(p.occ, prj) || _forgeHit(p.prj, occ)) continue;
        const s = score(i, p);
        if (better(s, bestScore)) { best = p; bestScore = s; }
      }
      if (best !== cur) { placed[i] = best; moved = true; }
    });
    if (!moved) break;
  }
  return placed;
}

// Do whole copies (Map catalog index → copies) pack into the regions?
function _forgeCopiesPack(copies) {
  const all = window.FORGE_LAYOUTS?.layouts || [];
  const lays = [...copies].flatMap(([k, n]) => Array(Math.max(0, Math.round(n))).fill(all[k]));
  if (!lays.length) return true;
  return !!forgePackCopies(lays, typeof forgeRegionSizes === 'function' ? forgeRegionSizes() : [65], { fewest: false });
}

// Pack a plan's copies into its regions (forgePackCopies). Returns [{ tiles,
// cells, items: [{ entry, copy, place }] }] for the regions in use, and
// records each copy's region on entry.regionTiles. On a read-only solve,
// which has no region rows, the copies may not pack: then each that fits a
// region alone still gets one where one is left, and the rest get null.
function forgePackPlan(entries, sizes) {
  const copies = entries.flatMap(entry => Array.from({ length: entry.copies }, (_, copy) => ({ entry, copy })));
  const lays = copies.map(c => c.entry.layout);
  const packed = forgePackCopies(lays, sizes);
  let used;
  if (packed) {
    used = packed.map(r => {
      const places = forgeSpreadRegion(r.members.map(i => lays[i]), r.cells, r.places);
      return { tiles: r.tiles, cells: r.cells, items: r.members.map((i, j) => ({ ...copies[i], place: places[j] })) };
    });
  } else {
    const free = sizes.map(tiles => ({ tiles, cells: forgeRegionCells(tiles) })).sort((a, b) => a.cells - b.cells);
    used = [];
    copies.forEach(c => {
      const i = free.findIndex(r => _forgeLayoutPlacements(c.entry.layout, r.cells).length);
      if (i < 0) return;
      const r = free.splice(i, 1)[0];
      used.push({ ...r, items: [{ ...c, place: _forgeLayoutPlacements(c.entry.layout, r.cells)[0] }] });
    });
    used.sort((a, b) => b.cells - a.cells);
  }
  const at = new Map();
  used.forEach(r => r.items.forEach(it => at.set(it.entry, [...(at.get(it.entry) || []), r.tiles])));
  entries.forEach(entry => {
    const tiles = at.get(entry) || [];
    entry.regionTiles = [...tiles, ...Array(entry.copies - tiles.length).fill(null)];
  });
  return used;
}

// Items/min one area converts as array type `info` with `proj` projections
// stacked on it, or 0 when that stack does not form the array.
function forgeAreaRate(info, proj, rolls) {
  const perTier = info?.projectionsPerTier || 1;
  if (!info || proj % perTier) return 0;
  const chance = info.chances[proj / perTier - 1];
  return chance > 0 ? rolls * chance : 0;
}

function _addForgeLayoutBlock(constraints, variables, generals, recipeList, { pinAll = false } = {}) {
  if (!forgeLayoutModeOn()) return null;
  const arrays = window.RECIPES_DB.forgeArrays;
  const rolls = arrays.rollsPerArea;
  const byType = new Map();
  let fuelItem = null, fuelRate = 0, facilities = null;
  recipeList.forEach((r, ri) => {
    const f = r.formation;
    if (!f?.runtime || !f.layoutFuelItem || !arrays.types[f.id]) return;
    if (!byType.has(f.id)) byType.set(f.id, []);
    byType.get(f.id).push(ri);
    fuelItem = f.layoutFuelItem;
    fuelRate = f.xiragenPerForge;
    facilities = { bipolar: f.multiFacility, single: f.singleFacility };
  });
  if (!byType.size) return null;
  const types = [...byType.keys()];
  types.forEach(id => {
    const row = `fz_cap_${id}`;
    constraints[row] = { max: 0 };
    byType.get(id).forEach(ri => {
      const r = recipeList[ri];
      variables[`x_${ri}`][row] = (variables[`x_${ri}`][row] || 0) + calcRate(r.outputs[0].amount, r.craftingTime);
    });
  });
  const bal = `bal_${fuelItem}`, ub = `ub_net_${fuelItem}`;
  const sizes = typeof forgeRegionSizes === 'function' ? forgeRegionSizes() : [65];
  const maxCells = Math.max(0, ...sizes.map(forgeRegionCells));
  const desc ={ rolls, fuelItem, fuelRate, facilities, types, byType, layouts: [] };
  // Single-forge layouts never beat Bipolar ones on items per Xiragen or per
  // region, so they only matter when Bipolars are capped. Leaving them out
  // otherwise halves the integer search.
  const bipolarCapped = facilityLimits.some(f => f.gameFacilityId === facilities.bipolar);
  window.FORGE_LAYOUTS.layouts.forEach((lay, k) => {
    const fid = facilities[lay.kind];
    if (!fid) return;
    if (lay.kind === 'single' && !bipolarCapped) return;
    const span = forgeLayoutBox(lay).span;
    if (span > maxCells) return;                            // fits no region in use
    const n = `fz_n_${k}`, u = `fz_u_${k}`, link = `fz_link_${k}`;
    generals.push(n);
    constraints[link] = { max: 0 };                         // u_k − n_k ≤ 0
    // forgeAreas: the arrays a copy builds, the copy pick's tie-break
    // (its second stage); forgeSpan: its footprint's side, for the one-
    // copy-per-region fallback. No row or objective reads either.
    variables[n] = { [link]: -1, facc: lay.forges, power: lay.forges * (facilityTypeById[fid]?.power || 0),
      forgeAreas: lay.areas.length, forgeSpan: span };
    variables[u] = { [link]: 1 };
    if (!pinAll && constraints[`fac_${fid}`]) variables[n][`fac_${fid}`] = lay.forges;
    // PWM (default): fuel follows the duty. Whole Xiragen: every built forge
    // burns its full consumeRate, so fuel follows the copies.
    const fuel = fuelRate * lay.forges;
    const fuelVar = forgeWholeFuelOn() ? n : u;
    if (constraints[bal]) variables[fuelVar][bal] = -fuel;
    if (constraints[ub]) variables[fuelVar][ub] = -fuel;
    const tierCount = new Map();
    lay.areas.forEach(([, , proj]) => { if (proj > 0) tierCount.set(proj, (tierCount.get(proj) || 0) + 1); });
    const tiers = [];
    [...tierCount.entries()].sort((a, b) => b[0] - a[0]).forEach(([proj, count]) => {
      const row = `fz_t_${k}_${proj}`;
      const cVars = {};
      types.forEach(id => {
        const rate = forgeAreaRate(arrays.types[id], proj, rolls);
        if (!(rate > 0)) return;
        const c = `fz_c_${k}_${proj}_${id}`;
        variables[c] = { [`fz_cap_${id}`]: -1, [row]: 1 / rate };
        cVars[id] = { name: c, rate };
      });
      if (!Object.keys(cVars).length) return;
      constraints[row] = { max: 0 };
      variables[u][row] = -count;
      tiers.push({ proj, count, cVars });
    });
    desc.layouts.push({ k, lay, fid, n, u, tiers, fuel });
  });
  if (!pinAll) {
    _addForgeRegionRows(desc, constraints, variables, generals, sizes);
    if (forgePureOn()) _addForgePurity(desc, constraints, variables, generals, recipeList, arrays, rolls);
    else _addForgeTypeAreas(desc, constraints, variables, generals);
  }
  return desc;
}

/* Region space, packing-aware. Each copy goes to a region r (the 80 × 80
   core, the 65 × 65, the 50 × 50s: forgeRegionSizes), several to a region
   where they fit together. With N_r cells a side:

     x_k,r ∈ ℤ≥0    copies of k in r          n_k ≤ Σ_r x_k,r
     y_k,r ∈ {0,1}  k used in r               x_k,r ≤ most_k,N · y_k,r
     cells                                    Σ_k cells_k,N · x_k,r ≤ N²
     pairs          a, b never fit together   y_a,r + y_b,r ≤ 1

   most (copies of k that fit side by side), cells (the fewest region cells
   a copy takes) and the pairs come from the packer (_forgeRegionInfo). The
   rows are necessary, not sufficient (three layouts can fit pairwise but not
   all together), so whole copies are checked with the packer
   (_forgeCopiesPack) and, if they miss, the solve falls back to one copy per
   region (_forgeOneCopyPerRegion), which always packs. */
function _addForgeRegionRows(desc, constraints, variables, generals, sizes) {
  const lays = desc.layouts.map(L => L.lay);
  desc.layouts.forEach(L => {
    constraints[`fz_rl_${L.k}`] = { max: 0 };
    variables[L.n][`fz_rl_${L.k}`] = 1;
  });
  sizes.forEach((tiles, r) => {
    const N = forgeRegionCells(tiles);
    const info = _forgeRegionInfo(lays, N);
    const here = desc.layouts.filter(L => info.fits.has(L.lay.id));
    const cap = `fz_rc_${r}`;
    constraints[cap] = { max: N * N };
    // Regions of one size are interchangeable: fill them in order.
    const order = r > 0 && sizes[r - 1] === tiles ? `fz_rs_${r}` : null;
    if (order) constraints[order] = { max: 0 };
    here.forEach(L => {
      const x = `fz_x_${L.k}_${r}`, y = `fz_y_${L.k}_${r}`;
      const most = `fz_rm_${L.k}_${r}`, one = `fz_ro_${L.k}_${r}`;
      const cells = info.cells.get(L.lay.id);
      constraints[most] = { max: 0 };
      constraints[one] = { max: 1 };
      variables[x] = { [`fz_rl_${L.k}`]: -1, [cap]: cells, [most]: 1 };
      variables[y] = { [most]: -info.alone.get(L.lay.id), [one]: 1 };
      if (order) {
        variables[x][order] = cells;
        variables[`fz_x_${L.k}_${r - 1}`][order] = -cells;
      }
      generals.push(x, y);
    });
    here.forEach((A, i) => here.slice(i + 1).forEach(B => {
      if (!info.clash.has(A.lay.id + '|' + B.lay.id) && !info.clash.has(B.lay.id + '|' + A.lay.id)) return;
      const row = `fz_rx_${A.k}_${B.k}_${r}`;
      constraints[row] = { max: 1 };
      variables[`fz_y_${A.k}_${r}`][row] = 1;
      variables[`fz_y_${B.k}_${r}`][row] = 1;
    }));
  });
}
// The rows and variables above. (fz_region_*, the fallback's, are not.)
const _forgePackRow = row => /^fz_r[a-z]_/.test(row);
const _forgeRegionVar = name => /^fz_[xy]_/.test(name);
// Integers of the copy choice: copies, and their regions.
const _forgeCopyInt = name => /^fz_[nxy]_/.test(name);
const _forgePacking = model => Object.keys(model.constraints).some(_forgePackRow);

// The model without its packing rows: region space unchecked.
function _forgeNoRegions(model) {
  const constraints = {}, variables = {};
  Object.entries(model.constraints).forEach(([row, bound]) => { if (!_forgePackRow(row)) constraints[row] = bound; });
  Object.entries(model.variables).forEach(([name, coefs]) => {
    if (_forgeRegionVar(name)) return;
    if (!name.startsWith('fz_n_')) { variables[name] = coefs; return; }
    variables[name] = Object.fromEntries(Object.entries(coefs).filter(([row]) => !_forgePackRow(row)));
  });
  return { ...model, constraints, variables, generals: (model.generals || []).filter(g => !_forgeRegionVar(g)) };
}

// The model with one copy per region (_forgeRegionRows) in place of the
// packing rows: fewer plans, but every one of them packs.
function _forgeOneCopyPerRegion(model) {
  const constraints = {}, variables = {};
  Object.entries(model.constraints).forEach(([row, bound]) => { if (!_forgePackRow(row)) constraints[row] = bound; });
  const rows = _forgeRegionRows();
  Object.entries(model.variables).forEach(([name, coefs]) => {
    if (_forgeRegionVar(name)) return;
    if (!name.startsWith('fz_n_')) { variables[name] = coefs; return; }
    const v = {};
    Object.entries(coefs).forEach(([row, coef]) => { if (!_forgePackRow(row)) v[row] = coef; });
    rows.forEach(r => {
      if (!(coefs.forgeSpan > r.below)) return;
      constraints[r.name] ||= { max: r.max };
      v[r.name] = 1;
    });
    variables[name] = v;
  });
  return { ...model, constraints, variables, generals: (model.generals || []).filter(g => !_forgeRegionVar(g)) };
}

// Areas of each projection count across the layouts, and the conversion
// variables of each array type on them. Areas pool by projection count:
// an area's rate depends only on its stack, not on the layout it is in.
function _forgeProjPools(desc) {
  const projs = new Map();   // t → { areas: [[nVar, count]], c: { typeId: [{ name, rate }] } }
  desc.layouts.forEach(L => L.tiers.forEach(t => {
    if (!projs.has(t.proj)) projs.set(t.proj, { areas: [], c: {} });
    const P = projs.get(t.proj);
    P.areas.push([L.n, t.count]);
    Object.entries(t.cVars).forEach(([id, c]) => (P.c[id] ||= []).push(c));
  }));
  return projs;
}

/* Whole areas per array type (one item per area off). The block above caps
   each tier's area TIME, which the LP may split between types (1.2 areas of
   E and 0.8 of L on two areas): unbuildable, and drawn as one area carrying
   more than its 150 rolls a minute. Here each type on each projection count
   gets whole areas, fed at most their full rate; items of one type may still
   share them. Under PWM an area still counts at its full rate: the duty only
   scales the fuel, Xiragen paid for the capacity actually used.

     Σ_k c_k,t,a / rate(a,t) ≤ A_t,a ∈ ℤ≥0
     Σ_a A_t,a ≤ Σ_k count_k,t · n_k                                   */
function _addForgeTypeAreas(desc, constraints, variables, generals) {
  _forgeProjPools(desc).forEach((P, proj) => {
    const areaRow = `fz_tn_${proj}`;
    constraints[areaRow] = { max: 0 };
    P.areas.forEach(([n, count]) => { variables[n][areaRow] = (variables[n][areaRow] || 0) - count; });
    Object.entries(P.c).forEach(([id, cs]) => {
      const capRow = `fz_tc_${proj}_${id}`, A = `fz_ta_${proj}_${id}`;
      constraints[capRow] = { max: 0 };
      cs.forEach(c => { variables[c.name][capRow] = 1 / c.rate; });
      variables[A] = { [capRow]: -1, [areaRow]: 1 };
      generals.push(A);
    });
  });
}

/* One item per area. The block above lets a tier's area time split freely
   between array types and products, which a build cannot do. Here each forge
   recipe instead takes, per projection count t:

     f ∈ ℤ≥0    areas of its own at full feed
     s ∈ {0,1}  one remainder area, y ≤ s of it fed
     m ∈ [0,1)  its remainder on a shared area — 100 % arrays only, where
                nothing comes back unconverted to sort out

     recipe output   = Σ_t rate(a,t) · (f + y + m)
     type a on t     = Σ_k c_k,t,a          (ties the layouts' split to it)
     areas on t      Σ (f + s) + Σ_a mixed_t,a ≤ Σ_k count_k,t · n_k

   An area's rate does not depend on which layout it is in (under PWM too:
   areas count at their full rate and the duty only scales fuel), so areas
   pool by projection count across layouts: the integers stay per recipe and
   tier, not per layout. */
function _addForgePurity(desc, constraints, variables, generals, recipeList, arrays, rolls) {
  _forgeProjPools(desc).forEach((P, proj) => {
    const area = `fz_pa_${proj}`;
    constraints[area] = { max: 0 };
    P.areas.forEach(([n, count]) => { variables[n][area] = (variables[n][area] || 0) - count; });
    desc.types.forEach(id => {
      const rate = forgeAreaRate(arrays.types[id], proj, rolls);
      if (!(rate > 0) || !P.c[id]) return;
      const link = `fz_pt_${proj}_${id}`;
      constraints[link] = { equal: 0 };
      P.c[id].forEach(c => { variables[c.name][link] = -1; });
      let mixRow = null;
      if (rate >= rolls - 1e-9) {
        mixRow = `fz_pmm_${proj}_${id}`;
        constraints[mixRow] = { max: 0 };
        variables[`fz_pmx_${proj}_${id}`] = { [mixRow]: -1, [area]: 1 };
        generals.push(`fz_pmx_${proj}_${id}`);
      }
      desc.byType.get(id).forEach(ri => {
        const out = `fz_po_${ri}`;
        if (!constraints[out]) {
          const r = recipeList[ri];
          constraints[out] = { equal: 0 };
          variables[`x_${ri}`][out] = calcRate(r.outputs[0].amount, r.craftingTime);
        }
        const tag = `${ri}_${proj}`;
        const makes = { [out]: -rate, [link]: rate };
        constraints[`fz_psy_${tag}`] = { max: 0 };
        constraints[`fz_ps1_${tag}`] = { max: 1 };
        variables[`fz_pf_${tag}`] = { ...makes, [area]: 1 };
        variables[`fz_ps_${tag}`] = { [area]: 1, [`fz_psy_${tag}`]: -1, [`fz_ps1_${tag}`]: 1 };
        variables[`fz_py_${tag}`] = { ...makes, [`fz_psy_${tag}`]: 1 };
        generals.push(`fz_pf_${tag}`, `fz_ps_${tag}`);
        if (mixRow) {
          constraints[`fz_pmb_${tag}`] = { max: 1 };
          variables[`fz_pm_${tag}`] = { ...makes, [mixRow]: 1, [`fz_pmb_${tag}`]: 1 };
        }
      });
    });
  });
}

// Read the solved layout plan, and attach each forge product's share of the
// fuel as a display-only drain so flows and the usage views show it.
function _applyForgePlan(desc, result, recipeList) {
  const forgeRecipesAll = Object.values(recipeById).filter(r => r.formation?.runtime);
  forgeRecipesAll.forEach(r => { delete r._forgeDrain; });
  if (!desc || !result?.feasible) { _lastForgePlan = null; return; }
  const arrays = window.RECIPES_DB.forgeArrays;
  const num = name => Math.max(0, Number(result[name]) || 0);
  const plan = {
    facilities: desc.facilities, fuelItem: desc.fuelItem, rolls: desc.rolls, fuelPerForge: desc.fuelRate,
    regions: typeof forgeRegionSizes === 'function' ? forgeRegionSizes() : [], regionsUsed: 0,
    forges: { bipolar: 0, single: 0 }, dutyForges: { bipolar: 0, single: 0 },
    fuel: 0, converted: 0, byType: {}, layouts: [],
    copiesByK: new Map(),   // catalog index → copies, reused by drag frames
    wholeFuel: forgeWholeFuelOn(),
  };
  desc.types.forEach(id => { plan.byType[id] = { code: arrays.types[id].code, used: 0, fuel: 0 }; });
  desc.layouts.forEach(L => {
    // Copies the duty needs. A copy that never runs burns no fuel, so it is
    // left unbuilt rather than shown idle.
    // With whole fuel, copies are what was built and each burns in full.
    const u = num(L.u);
    const copies = plan.wholeFuel
      ? Math.round(num(L.n))
      : (u > 1e-6 ? Math.max(1, Math.ceil(u - 1e-6)) : 0);
    if (!copies) return;
    plan.copiesByK.set(L.k, copies);
    const fuel = L.fuel * (plan.wholeFuel ? copies : u);
    const timeByType = {};
    let areaTime = 0;
    const tiers = L.tiers.map(t => {
      const used = {}, areas = {};
      Object.entries(t.cVars).forEach(([id, c]) => {
        const v = num(c.name);
        if (!(v > 1e-9)) return;
        used[id] = v;
        areas[id] = v / c.rate;
        timeByType[id] = (timeByType[id] || 0) + v / c.rate;
        areaTime += v / c.rate;
        plan.byType[id].used += v;
        plan.converted += v;
      });
      return { proj: t.proj, count: t.count, used, areas };
    });
    Object.entries(timeByType).forEach(([id, time]) => {
      plan.byType[id].fuel += areaTime > 0 ? fuel * time / areaTime : 0;
    });
    plan.forges[L.lay.kind] += L.lay.forges * copies;
    plan.dutyForges[L.lay.kind] += L.lay.forges * u;
    plan.fuel += fuel;
    plan.layouts.push({
      id: L.lay.id, name: L.lay.name, kind: L.lay.kind, forges: L.lay.forges,
      copies, duty: u / copies, fuel, tiers, layout: L.lay,
      regionTiles: [],   // per copy, the region it takes (_forgeAssignRegions)
    });
  });
  _forgeAssignRegions(plan);
  desc.types.forEach(id => {
    const ris = desc.byType.get(id);
    const units = ris.reduce((s, ri) => s + num(`x_${ri}`), 0);
    const rate = units > 1e-9 ? plan.byType[id].fuel / units : 0;
    ris.forEach(ri => {
      const drain = { itemId: desc.fuelItem, ratePerMinute: rate };
      recipeList[ri]._forgeDrain = drain;
      if (recipeById[recipeList[ri].id]) recipeById[recipeList[ri].id]._forgeDrain = drain;
    });
  });
  _lastForgePlan = plan;
}

// Which region each built copy takes, for the plan view (forgePackPlan):
// copies share a region where they fit together. A copy left over (null)
// only shows on a read-only solve, which skips the region rows.
function _forgeAssignRegions(plan) {
  plan.packed = forgePackPlan(plan.layouts, plan.regions);
  plan.regionsUsed = plan.packed.length;
}

// solveItemMax: mini-LP that maximises net production of a single item.
// Builds the same balance/raw/facility constraint structure as the global LP
// but with a single-item objective and no pinned items or batteries.
// Returns the max rate (number ≥ 0) or null on solver failure.
function buildItemMaxModel(targetId, graph) {
  const {
    recipeList,
    netTermsByItem,
    inputTermsByItem,
    drainTermsByItem,
  } = getGraphModelIndex(graph);
  if (!recipeList.length) return null;
  const constraints = {};
  const variables = {};
  const generals = [];
  recipeList.forEach((_, ri) => { variables[`x_${ri}`] = {}; });

  // Balance: net production ≥ 0 for every non-raw item.
  // (Same structure as the global LP's bal_X constraints.)
  graph.itemNodes.forEach((info, iid) => {
    if (info.isRawMaterial) return;
    const cName = `bal_${iid}`;
    const terms = netTermsByItem.get(iid) || [];
    terms.forEach(([ri, coefficient]) => { variables[`x_${ri}`][cName] = coefficient; });
    if (terms.length)
      constraints[cName] = _forcedDisposalBalance(iid, graph) || { min: 0 };
  });

  // Raw material caps (replicate global LP's raw_R constraints).
  rawLimits.forEach(rl => {
    const cName = `raw_${rl.matId}`;
    constraints[cName] = { max: rl.cap };
    (inputTermsByItem.get(rl.matId) || []).forEach(([ri, coefficient]) => {
      variables[`x_${ri}`][cName] = (variables[`x_${ri}`][cName] || 0) + coefficient;
    });
  });

  // Facility caps — same model as the global LP (building-count for dedicated
  // single-formula, slots for time-shared / multi-formula) so the max rate
  // reflects whether the facility is time-shared.
  const gasPlacementVars = _addGasSustainConstraints(constraints, variables, generals, recipeList);
  _addFacilityCaps(constraints, variables, generals, recipeList, gasPlacementVars);
  _addSourceFacilityCaps(constraints, variables, recipeList, gasPlacementVars);
  _addForgeLayoutBlock(constraints, variables, generals, recipeList);
  _addDepotSupply(constraints, variables, targetId);

  // Single-item profit objective: maximise net production of targetId.
  (netTermsByItem.get(targetId) || []).forEach(([ri, coefficient]) => {
    variables[`x_${ri}`].obj = coefficient;
  });
  (drainTermsByItem.get(targetId) || []).forEach(([ri, rate]) => {
    variables[`x_${ri}`].obj = (variables[`x_${ri}`].obj || 0) - rate;
  });

  // The global LP's ub_net_X rows must remain valid when Auto Meta adds an
  // import. A no-transfer solo maximum is too small: for example, 540 ore plus
  // 25 Dense Originium Powder can reproduce a 590-ore plan, but the old guard
  // still capped Battery V at its 540-ore maximum. For bound construction only,
  // expose all graph-relevant Meta items behind one shared TTV budget. Allowing
  // several item types is a deliberate relaxation: it yields a safe finite
  // upper bound while the real solve still selects at most one transfer item.
  if (_metastorageEnabled()) {
    const cfg = _metastorageConfig();
    const budget = Number(cfg?.ttvCapPerCycle) / (Number(cfg?.cycleSeconds) / 60);
    if (budget > 0) {
      const ttvRow = 'max_meta_ttv';
      constraints[ttvRow] = { max: budget };
      Object.entries(cfg?.itemCosts || {}).sort(([a], [b]) => a.localeCompare(b))
        .forEach(([itemId, rawCost], index) => {
          const cost = Number(rawCost);
          const balance = `bal_${itemId}`;
          if (!(cost > 0) || !constraints[balance]) return;
          const name = `max_meta_${index}`;
          variables[name] = { [balance]: 1, [ttvRow]: cost };
          if (itemId === targetId) variables[name].obj = 1;
        });
    }
  }

  // Integrality must match the main solve. This bound is not only a safety
  // guard — it is the slider's maximum, so a bound the main LP cannot reproduce
  // leaves a band at the top of the slider that always solves infeasible.
  // Dropping `generals` here relaxed whole-machine gas placements (p_gas_*) and
  // the vaporizers sustaining them, so a target reaching two machines in one gas
  // environment (Heavy Xiranite Chubby Lung: Forge of the Sky and the Xiran-
  // Cuprium gas reactor both in Inergen) reported a max built from fractional
  // dispersers — 20.71/min against a true 20.44.
  //
  // The cost this once bought is not there: with Meta on the exact bound solves
  // in ~20 ms against ~5 ms relaxed, still under the ~24 ms the Meta-off path
  // already pays. Same conclusion as the main solve's own integrality note.
  return { optimize: 'obj', opType: 'max', constraints, variables, generals };
}

function _itemMaxFromResult(result) {
  if (!result?.feasible || result.result == null) return null;
  // Treat near-zero results as exactly 0 (LP arithmetic noise).
  return result.result > 1e-9 ? result.result : 0;
}

function solveItemMax(targetId, graph) {
  const model = buildItemMaxModel(targetId, graph);
  return model ? _itemMaxFromResult(solveLP(model)) : null;
}

// Memoised by the model itself, so it holds across invalidateMaxCache():
// that clears on any settings change, but most changes leave most items'
// models as they were (toggling a setting back, a limit the item never
// reaches through, a region count its forges do not need).
async function solveItemMaxAsync(targetId, graph) {
  const model = buildItemMaxModel(targetId, graph);
  if (!model) return null;
  const key = JSON.stringify(model);
  if (_itemMaxMemo.has(key)) {
    const v = _itemMaxMemo.get(key);
    _itemMaxMemo.delete(key);   // most recent last
    _itemMaxMemo.set(key, v);
    return v;
  }
  const v = _itemMaxFromResult(await solveForgeAware(model));
  if (v == null) return v;   // a failed solve may not fail next time
  _itemMaxMemo.set(key, v);
  if (_itemMaxMemo.size > 256) _itemMaxMemo.delete(_itemMaxMemo.keys().next().value);
  return v;
}
const _itemMaxMemo = new Map();

// fn over items, at most `limit` at a time; results in item order.
async function _mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

/* Forge layout copies (fz_n_*) are whole numbers, and branching on them
   inside the full model costs ~10x a solve. But fuel follows the continuous
   duty u_k, so a solution with fractional copies keeps its fuel and rates
   when each copy count is rounded up to ceil(u_k) — unless that breaks the
   region budget or a forge facility cap. So:

     1. solve with the copies relaxed (other integers kept);
     2. if ceil(u_k) fits, that IS the optimum: return it with whole copies;
     3. else pick whole copies in a small forge-only MILP (cheapest fuel that
        still delivers step 1's conversions within the limits) and re-solve
        the full model with those copies fixed;
     4. if that fails, fall back to the full exact solve.

   Step 3 can, in principle, miss a better layout choice the full MILP would
   find; steps 1–2 cannot.

   `reuse` (slider drags): a Map k → copies from the last plan. The frame
   solves once with those copies fixed and keeps the answer unless some
   layout runs at full duty (the build is short of capacity), in which case
   it takes the full path. The settled solve on release always re-picks. */
// One item per outpost's lane binaries (_addOutpostBlock), and the model with
// them held at `result`'s choice.
const _outpostLaneInt = g => g.startsWith('opz_');
function _fixOutpostLanes(model, others, result) {
  const constraints = { ...model.constraints }, variables = { ...model.variables };
  others.filter(_outpostLaneInt).forEach(z => {
    const row = `${z}_fix`;
    constraints[row] = { equal: Math.round(Number(result?.[z]) || 0) };
    variables[z] = { ...variables[z], [row]: 1 };
  });
  return { model: { ...model, constraints, variables }, others: others.filter(g => !_outpostLaneInt(g)) };
}
function _fixForgeCopies(model, others, ks, copies) {
  const fixed = { ...model, generals: others, constraints: { ...model.constraints }, variables: { ...model.variables } };
  ks.forEach(k => {
    const row = `fz_fix_${k}`;
    fixed.constraints[row] = { equal: copies.get(k) || 0 };
    fixed.variables[`fz_n_${k}`] = { ...model.variables[`fz_n_${k}`], [row]: 1 };
  });
  return fixed;
}

// `exact: false` (the canonical pass): when the quick whole-area paths miss,
// give up rather than run the exact MILP — the caller keeps its result.
// `polish` (settled solves): when the round-up wins, still try to merge its
// copies into fewer arrays, or one forge more where that pays
// (_forgeImproveCopies); after a pick, the same.
async function solveForgeAware(model, solveFn = solveLPAsync, { reuse = null, exact = true, polish = false } = {}) {
  const layoutInts = (model.generals || []).filter(g => g.startsWith('fz_n_'));
  if (!layoutInts.length) return _solveForgePure(model, solveFn, exact);
  // Region assignments (fz_x_, fz_y_) go with the copies: relaxed in step 1,
  // integer in the pick, continuous (any fractional split) once copies are
  // fixed, as the packer has checked those copies fit.
  const others = model.generals.filter(g => !_forgeCopyInt(g));
  const ks = layoutInts.map(g => +g.slice(5));
  if (reuse?.size) {
    // A drag frame is a preview: one-item-per-area stays relaxed until the
    // settled solve.
    const kept = await solveFn(_fixForgeCopies(model, others.filter(g => !_forgeAreaInt(g)), ks, reuse));
    const saturated = ks.some(k => (reuse.get(k) || 0) > 0
      && (Number(kept?.[`fz_u_${k}`]) || 0) >= (reuse.get(k) || 0) - 1e-6);
    if (kept?.feasible && !saturated) return kept;
  }
  // Whole-area integers (fz_p*, fz_ta_*) relax with the copies; the round-up
  // check, the pick and the fixed re-solve bring them back.
  const relaxed = await solveFn({ ...model, generals: others.filter(g => !_forgeAreaInt(g)) });
  if (!relaxed?.feasible) return relaxed;
  const duty = k => Number(relaxed[`fz_u_${k}`]) || 0;
  const ceil = new Map(ks.map(k => [k, Math.ceil(duty(k) - 1e-6)]));
  // With whole fuel the copies carry the fuel, so rounding them up is not
  // free and step 2 does not apply: go straight to picking whole copies.
  const fuelOnCopies = ks.some(k => Object.keys(model.variables[`fz_n_${k}`] || {}).some(row => row.startsWith('bal_')));
  // Under PWM rounding up is free in fuel but builds forges that stand idle
  // (1.32 copies of a 12-forge layout become 24 forges, 8 of them idle). Take
  // the round-up only when it idles less than one forge; otherwise the pick
  // weighs the idle forges (FORGE_IDLE_WEIGHT) against fuel.
  const idleForges = ks.reduce((s, k) => s + (model.variables[`fz_n_${k}`]?.facc || 0) * (ceil.get(k) - duty(k)), 0);
  if (!fuelOnCopies && idleForges < 1 && _forgeCopiesFit(model, ceil) && _forgeTypeAreasFit(model, relaxed, ceil)) {
    // A sliver of duty (LP degeneracy) would round up to a whole idle copy:
    // re-solve with those layouts left out, keeping the result only if it is
    // still feasible.
    const TINY = 1e-3;
    let best = null, copies = ceil;
    if (ks.some(k => duty(k) > 1e-9 && duty(k) < TINY)) {
      const trimmed = new Map(ks.map(k => [k, duty(k) < TINY ? 0 : ceil.get(k)]));
      const result = await solveFn(_fixForgeCopies(model, others, ks, trimmed));
      if (result?.feasible) { best = result; copies = trimmed; }
    }
    if (!best) {
      ks.forEach(k => { relaxed[`fz_n_${k}`] = ceil.get(k); });
      best = relaxed;
    }
    if (polish) return (await _forgeImproveCopies(model, others, ks, copies, best, solveFn)) || best;
    return best;
  }
  const pick = await _pickPackedCopies(model, relaxed, ks, solveFn);
  if (pick) {
    const result = await _solveForgePure(_fixForgeCopies(model, others, ks, pick), solveFn);
    if (result?.feasible) {
      if (!polish) return result;
      return (await _forgeImproveCopies(model, others, ks, pick, result, solveFn)) || result;
    }
  }
  // The packing rows let through copies the packer cannot place, or the pick
  // found none in its time: solve again with one copy per region.
  if (_forgePacking(model)) return solveForgeAware(_forgeOneCopyPerRegion(model), solveFn, { exact, polish });
  return solveFn(model);
}

// The copy pick, packed. The region integers (fz_x_, fz_y_) make the pick
// several times slower and most picks have room to spare, so pick without
// them first and keep that pick when the packer places it; only when it does
// not, pick with them. Returns copies that pack, or null.
async function _pickPackedCopies(model, relaxed, ks, solveFn) {
  if (!_forgePacking(model)) return _pickForgeCopies(model, relaxed, ks, solveFn);
  const free = await _pickForgeCopies(_forgeNoRegions(model), relaxed, ks, solveFn);
  if (free && _forgeCopiesPack(free)) return free;
  const pick = await _pickForgeCopies(model, relaxed, ks, solveFn);
  return pick && _forgeCopiesPack(pick) ? pick : null;
}

// The model's objective at `result`.
function _forgeObjective(model, result) {
  return Object.entries(model.variables)
    .reduce((s, [name, coefs]) => s + (coefs[model.optimize] || 0) * (Number(result[name]) || 0), 0);
}

// How far _forgeObjective can be off from HiGHS's own: it reads values to
// 6 significant digits, so each term can be off by about 5e-6 of itself. The
// sum of the terms' sizes, not the objective, sets that: with the outpost
// block, sales and costs largely cancel (the Wuling default scores ~20,900
// from terms several times that), and two equal plans read 0.03 apart.
function _forgeObjectiveNoise(model, result) {
  return 1e-5 * Object.entries(model.variables)
    .reduce((s, [name, coefs]) => s + Math.abs((coefs[model.optimize] || 0) * (Number(result[name]) || 0)), 0);
}

/* Settled solves: try small changes to the copies, each re-solved with
   copies fixed (~75 ms), and keep one only when it is no worse.

     merge  two copies → the layout with their forges together and fewer
            arrays (2 × bipolar-1 → bipolar-2, bipolar-1 + bipolar-6 →
            bipolar-7): same forges, same fuel. Kept when the score is no
            lower, the Xiragen no higher and the conversions no lower.
     grow   two copies → the layout with one forge more (bipolar-1 +
            bipolar-6 → bipolar-8). The pick weighs idle forges against
            fuel, not profit, so it can stop one forge short of the better
            plan. Kept only when the score rises and items per Xiragen do
            not drop.

   Merges first, most arrays saved first; after an accepted change the
   candidates are drawn again from the new copies. At most `budget`
   re-solves. The round-up and the pick are the starting point, so this can
   only ever keep or improve them. Replaced a MILP that minimised arrays at
   the pick's fuel, which ran to its 0.5 s cap on every settled solve and
   improved nothing on the reference plans. */
async function _forgeImproveCopies(model, others, ks, copies, best, solveFn, budget = 4) {
  // One item per outpost: these re-solves only move forge copies, so they keep
  // the outpost lanes `best` opened. Left free, the lane binaries made each
  // one ~5x slower (340 ms against 60 on the reference plan).
  if (others.some(_outpostLaneInt)) ({ model, others } = _fixOutpostLanes(model, others, best));
  const lays = window.FORGE_LAYOUTS?.layouts || [];
  const info = k => ({
    kind: lays[k]?.kind,
    forges: model.variables[`fz_n_${k}`]?.facc || 0,
    areas: model.variables[`fz_n_${k}`]?.forgeAreas || 0,
  });
  // Per kind and forge count, the layout with the fewest arrays.
  const byForges = new Map();
  ks.forEach(k => {
    const i = info(k), key = i.kind + ':' + i.forges, had = byForges.get(key);
    if (had == null || info(had).areas > i.areas) byForges.set(key, k);
  });
  const candidates = cur => {
    const units = [...cur].flatMap(([k, n]) => Array(n).fill(k));
    const seen = new Set(), list = [];
    units.forEach((a, i) => units.slice(i + 1).forEach(b => {
      const A = info(a), B = info(b), pair = Math.min(a, b) + ',' + Math.max(a, b);
      if (A.kind !== B.kind || seen.has(pair)) return;
      seen.add(pair);
      [0, 1].forEach(extra => {
        const t = byForges.get(A.kind + ':' + (A.forges + B.forges + extra));
        if (t == null) return;
        const saved = A.areas + B.areas - info(t).areas;
        if (!extra && saved <= 0) return;
        const next = new Map(cur);
        next.set(a, next.get(a) - 1);
        next.set(b, next.get(b) - 1);
        next.set(t, (next.get(t) || 0) + 1);
        list.push({ copies: next, merge: !extra, saved });
      });
    }));
    return list.sort((x, y) => (y.merge - x.merge) || (y.saved - x.saved));
  };
  // Compared to within what HiGHS's 6-digit values can tell apart: a merge
  // that ties is kept whether or not the outposts are modelled (a tolerance
  // of 1e-7 of the objective turned down equal merges by 0.03 of 20,900).
  const tolOf = (cand, base) => Math.max(1e-7, _forgeObjectiveNoise(model, cand), _forgeObjectiveNoise(model, base));
  const near = x => 1e-5 * Math.max(1, Math.abs(x));
  const max = model.opType !== 'min';
  const keep = (cand, base, merge) => {
    const a = _forgeObjective(model, cand), b = _forgeObjective(model, base), tol = tolOf(cand, base);
    const gain = max ? a - b : b - a;
    const u = _forgeFuelUse(model, cand), v = _forgeFuelUse(model, base);
    if (merge) {
      return gain >= -tol && u.fuel <= v.fuel + near(v.fuel)
        && u.converted >= v.converted - near(v.converted);
    }
    const per = x => (x.fuel > 1e-9 ? x.converted / x.fuel : 0);
    return gain > tol && per(u) >= per(v) - near(per(v));
  };
  let cur = copies, curResult = best, tries = 0;
  for (let changed = true; changed && tries < budget;) {
    changed = false;
    for (const c of candidates(cur)) {
      if (!_forgeCopiesFit(model, c.copies)) continue;
      if (tries++ >= budget) break;
      const r = await _solveForgePure(_fixForgeCopies(model, others, ks, c.copies), solveFn, false);
      if (r?.feasible && keep(r, curResult, c.merge)) {
        cur = c.copies;
        curResult = r;
        changed = true;
        break;
      }
    }
  }
  return curResult === best ? null : curResult;
}

// Forge fuel burned (Xiragen/min, from the layouts' balance coefficients)
// and items converted (fz_c_*) in `result`.
function _forgeFuelUse(model, result) {
  let fuel = 0, converted = 0;
  Object.entries(model.variables).forEach(([name, coefs]) => {
    const v = Number(result[name]) || 0;
    if (name.startsWith('fz_c_')) converted += v;
    else if (/^fz_[nu]_/.test(name)) {
      Object.entries(coefs).forEach(([row, coef]) => { if (row.startsWith('bal_') && coef < 0) fuel -= coef * v; });
    }
  });
  return { fuel, converted };
}

/* One item per area with the copies fixed. Its integers (fz_p*) only bind
   through the forge rates, and the solve with them relaxed is a bound that
   whole areas usually meet: HiGHS reaches that bound in tens of ms but takes
   hundreds more to find whole areas for it. So solve relaxed, check the
   rates on whole areas in a small model, and solve exactly only when they
   do not fit. */
async function _solveForgePure(model, solveFn, exact = true) {
  const generals = model.generals || [];
  if (!generals.some(_forgeAreaInt)) return solveFn(model);
  const others = generals.filter(g => !_forgeAreaInt(g));
  const loose = await solveFn({ ...model, generals: others });
  if (!loose?.feasible) return exact ? solveFn(model) : { feasible: false };
  const typesFit = _forgeTypeAreasFit(model, loose);
  if (typesFit && await _forgePureFits(model, loose, solveFn)) return loose;
  // Whole areas per type (no one-item-per-area block) missed only because
  // the relaxed split rounds up past a tier's areas. Round within each tier
  // by largest remainder instead (it always fits: the split's area time is
  // within the tier) and re-solve once with those areas as caps — one LP
  // where the exact solve takes 0.4–0.8 s on PWM plans.
  if (!typesFit && !generals.some(g => g.startsWith('fz_p'))) {
    const caps = _forgeTypeAreasRound(model, loose);
    if (caps) {
      const fixed = { ...model, generals: others, constraints: { ...model.constraints }, variables: { ...model.variables } };
      caps.forEach((a, name) => {
        const row = `fz_tafix_${name.slice(6)}`;
        fixed.constraints[row] = { max: a };
        fixed.variables[name] = { ...model.variables[name], [row]: 1 };
      });
      const capped = await solveFn(fixed);
      if (capped?.feasible) {
        caps.forEach((a, name) => { capped[name] = a; });
        return capped;
      }
    }
  }
  return exact ? solveFn(model) : { feasible: false };
}

// Whole areas per type from a relaxed solve's split: in each tier (fz_tn_
// row) give each type its area time rounded down, then hand the tier's spare
// areas to the largest remainders. Returns Map fz_ta_* → areas, or null.
function _forgeTypeAreasRound(model, result) {
  const val = name => Number(result[name]) || 0;
  const avail = {}, time = {};
  Object.entries(model.variables).forEach(([name, coefs]) => {
    Object.entries(coefs).forEach(([row, coef]) => {
      if (row.startsWith('fz_tn_') && name.startsWith('fz_n_')) avail[row] = (avail[row] || 0) - coef * Math.round(val(name));
      else if (row.startsWith('fz_tc_') && !name.startsWith('fz_ta_')) time[row] = (time[row] || 0) + coef * val(name);
    });
  });
  const byTier = {};
  Object.entries(time).forEach(([capRow, t]) => {
    const tier = `fz_tn_${capRow.split('_')[2]}`;
    (byTier[tier] ||= []).push({ name: `fz_ta_${capRow.slice(6)}`, t: Math.max(0, t) });
  });
  const caps = new Map();
  for (const [tier, list] of Object.entries(byTier)) {
    let left = Math.floor((avail[tier] || 0) + 1e-9);
    list.forEach(e => { e.a = Math.floor(e.t + 1e-6); left -= e.a; });
    if (left < 0) return null;
    list.slice().sort((x, y) => (y.t - y.a) - (x.t - x.a)).forEach(e => {
      if (left > 0 && e.t - e.a > 1e-6) { e.a++; left--; }
    });
    list.forEach(e => caps.set(e.name, e.a));
  }
  return caps;
}

// Integers that put whole areas under the forge conversions: one item per
// area (fz_p*) or whole areas per array type (fz_ta_*).
function _forgeAreaInt(g) {
  return g.startsWith('fz_p') || g.startsWith('fz_ta_');
}

// Whole areas per array type (fz_tc_/fz_tn_ rows): with `result`'s
// conversions, and its copies or `copies`, does each type fit on whole areas
// of each projection count? Rounding each type's area time up is exact here
// (types do not interact except through the count), so no solve is needed.
// Records the area counts on `result`.
function _forgeTypeAreasFit(model, result, copies = null) {
  const val = name => Number(result[name]) || 0;
  const avail = {}, time = {};
  Object.entries(model.variables).forEach(([name, coefs]) => {
    Object.entries(coefs).forEach(([row, coef]) => {
      if (row.startsWith('fz_tn_') && name.startsWith('fz_n_')) {
        const n = copies ? (copies.get(+name.slice(5)) || 0) : Math.round(val(name));
        avail[row] = (avail[row] || 0) - coef * n;
      } else if (row.startsWith('fz_tc_') && !name.startsWith('fz_ta_')) {
        time[row] = (time[row] || 0) + coef * val(name);
      }
    });
  });
  const used = {};
  Object.entries(time).forEach(([capRow, t]) => {
    const areas = Math.max(0, Math.ceil(t - 1e-6));
    const areaRow = `fz_tn_${capRow.split('_')[2]}`;   // fz_tc_<proj>_<type>
    used[areaRow] = (used[areaRow] || 0) + areas;
    result[`fz_ta_${capRow.slice(6)}`] = areas;
  });
  return Object.entries(used).every(([row, a]) => a <= (avail[row] || 0) + 1e-9);
}

// Do `result`'s forge recipe rates fit whole areas on its copies? The
// one-item-per-area block alone, with the rates and area counts as numbers.
// Tiers are left free (fz_pt dropped): the layouts' split follows the areas.
async function _forgePureFits(model, result, solveFn) {
  const constraints = {}, variables = {}, generals = [];
  const val = name => Number(result[name]) || 0;
  const cap = {}, need = {};
  Object.entries(model.variables).forEach(([name, coefs]) => {
    Object.entries(coefs).forEach(([row, coef]) => {
      if (row.startsWith('fz_pa_') && name.startsWith('fz_n_')) cap[row] = (cap[row] || 0) - coef * Math.round(val(name));
      else if (row.startsWith('fz_po_') && !name.startsWith('fz_')) need[row] = (need[row] || 0) + coef * val(name);
    });
  });
  if (!Object.keys(need).length) return true;   // no one-item-per-area block
  Object.entries(cap).forEach(([row, n]) => { constraints[row] = { max: n }; });
  Object.entries(need).forEach(([row, q]) => {
    const tol = Math.max(1e-4, Math.abs(q) * 1e-6);
    constraints[`need_${row}`] = { min: Math.max(0, q - tol) };
    constraints[`needx_${row}`] = { max: q + tol };
  });
  const keep = row => row.startsWith('fz_p') && !row.startsWith('fz_po_') && !row.startsWith('fz_pt_') && !row.startsWith('fz_pa_');
  Object.entries(model.variables).forEach(([name, coefs]) => {
    if (!name.startsWith('fz_p')) return;
    const v = {};
    Object.entries(coefs).forEach(([row, coef]) => {
      if (row.startsWith('fz_pa_') && constraints[row]) v[row] = coef;
      else if (keep(row)) { v[row] = coef; constraints[row] ||= model.constraints[row]; }
      else if (row.startsWith('fz_po_') && constraints[`need_${row}`]) {
        v[`need_${row}`] = -coef;
        v[`needx_${row}`] = -coef;
      }
    });
    variables[name] = v;
    if ((model.generals || []).includes(name)) generals.push(name);
  });
  _addForgeRemainderCuts(constraints, variables, generals);
  // Capped: when the rates do not fit, HiGHS took ~0.4 s to prove it (on the
  // reference plan under PWM) where the exact solve it falls back to takes
  // ~70 ms. No answer in time takes that same fallback. The objective is 0,
  // so a point that fits is Optimal at once; anything else is no answer.
  const r = await solveFn({ optimize: 'none', opType: 'min', constraints, variables, generals, options: { time_limit: 0.1 } });
  return r?.status === 'Optimal';
}

/* The rates an array type makes per area are all multiples of one step
   (L and T: 30, 60, 90, 150; E: 60, 120), so a recipe needing a rate off
   that step has a remainder: a partial area, or a share of a mixed one.
   Saying so (Σ partial + Σ mixed-use ≥ 1) is a cut the relaxation lacks; it
   takes the copy pick from ~700 ms to ~180 ms. Needs `need_fz_po_<ri>` rows
   holding each recipe's rate as a lower bound. */
function _addForgeRemainderCuts(constraints, variables, generals) {
  const gcd = (a, b) => {
    a = Math.round(a * 1000); b = Math.round(b * 1000);
    while (b) [a, b] = [b, a % b];
    return a / 1000;
  };
  const byRecipe = {};
  Object.keys(variables).forEach(name => {
    const m = name.match(/^fz_pf_(\d+)_(\d+)$/);
    if (m) (byRecipe[m[1]] ||= []).push(m[2]);
  });
  Object.entries(byRecipe).forEach(([ri, projs]) => {
    const row = `need_fz_po_${ri}`;
    if (!constraints[row]) return;
    const needRate = constraints[row].min;
    const step = projs.map(t => variables[`fz_pf_${ri}_${t}`][row]).reduce(gcd);
    if (!(step > 0)) return;
    const rem = needRate - step * Math.floor(needRate / step + 1e-9);
    if (!(rem > 1e-4 && step - rem > 1e-4)) return;
    const cut = `fz_pcut_${ri}`;
    constraints[cut] = { min: 1 };
    projs.forEach(t => {
      const tag = `${ri}_${t}`;
      variables[`fz_ps_${tag}`][cut] = 1;
      const m = variables[`fz_pm_${tag}`];
      if (!m) return;
      // Using a mixed area at all needs one to exist: q ≥ m, mixed ≥ q.
      const mixRow = Object.keys(m).find(r => r.startsWith('fz_pmm_'));
      const mx = `fz_pmx_${mixRow.slice(7)}`;
      const q = `fz_pq_${tag}`;
      constraints[`fz_pqm_${tag}`] = { max: 0 };
      constraints[`fz_pqx_${tag}`] = { max: 0 };
      constraints[`fz_pq1_${tag}`] = { max: 1 };
      m[`fz_pqm_${tag}`] = 1;
      variables[mx][`fz_pqx_${tag}`] = -1;
      variables[q] = { [`fz_pqm_${tag}`]: -1, [`fz_pqx_${tag}`]: 1, [`fz_pq1_${tag}`]: 1, [cut]: 1 };
      generals.push(q);
    });
  });
}

// Do whole copies `copies` fit: the rows they are charged to besides fz_link
// (forge facility caps; one copy per region in the fallback), and region
// space by the packer when the model packs?
function _forgeCopiesFit(model, copies) {
  const lhs = {};
  copies.forEach((n, k) => {
    Object.entries(model.variables[`fz_n_${k}`] || {}).forEach(([row, coef]) => {
      if (!model.constraints[row] || row.startsWith('fz_link_') || _forgePackRow(row)) return;
      lhs[row] = (lhs[row] || 0) + coef * n;
    });
  });
  return Object.entries(lhs).every(([row, v]) => !(model.constraints[row].max < v - 1e-6))
    && (!_forgePacking(model) || _forgeCopiesPack(copies));
}

// Step 3: whole copies delivering the relaxed solve's conversions per array
// type for the least fuel, within region space and forge caps. With one item
// per area on, they must also deliver each forge recipe's rate on whole areas
// (the fz_p* block, its recipe rows turned into needs like the types').
async function _pickForgeCopies(model, relaxed, ks, solveFn = solveLPAsync) {
  const pickModel = _forgePickModel(model, relaxed, ks);
  // The Metastorage scan re-runs the main solve, usually with the same forge
  // needs: reuse a pick made for an identical model.
  const key = JSON.stringify(pickModel);
  if (_forgePickMemo.has(key)) return new Map(_forgePickMemo.get(key));
  const r = await solveFn(pickModel);
  if (!r?.feasible) return null;
  const pick = new Map(ks.map(k => [k, Math.round(Number(r[`fz_n_${k}`]) || 0)]));
  _forgePickMemo.set(key, [...pick]);
  if (_forgePickMemo.size > 8) _forgePickMemo.delete(_forgePickMemo.keys().next().value);
  return pick;
}

// The copy pick's model: whole copies (and areas, and regions when `model`
// has them) delivering the relaxed solve's conversions, minimising fuel.
function _forgePickModel(model, relaxed, ks) {
  const constraints = {};
  const variables = {};
  const generals = [];
  const keepRow = row => row.startsWith('fz_link_') || row.startsWith('fz_t_')
    || row.startsWith('fz_region_') || _forgePackRow(row) || (row.startsWith('fac_') && model.constraints[row])
    || (row.startsWith('fz_p') && !row.startsWith('fz_po_'))
    || row.startsWith('fz_tc_') || row.startsWith('fz_tn_');
  const needRow = row => row.startsWith('fz_cap_') || row.startsWith('fz_po_');
  // Conversions each array type, and each forge recipe, delivered in the
  // relaxed solve.
  const need = {};
  Object.entries(model.variables).forEach(([name, coefs]) => {
    if (name.startsWith('fz_')) return;
    Object.entries(coefs).forEach(([row, coef]) => {
      if (needRow(row) && coef > 0) need[row] = (need[row] || 0) + coef * (Number(relaxed[name]) || 0);
    });
  });
  Object.entries(need).forEach(([row, q]) => { constraints[`need_${row}`] = { min: Math.max(0, q - 1e-6) }; });
  const take = (coefs, onFuel) => {
    const v = {};
    Object.entries(coefs).forEach(([row, coef]) => {
      if (keepRow(row)) { v[row] = coef; if (!constraints[row]) constraints[row] = model.constraints[row]; }
      else if (needRow(row) && constraints[`need_${row}`]) v[`need_${row}`] = -coef;
      else if (onFuel && row.startsWith('bal_') && coef < 0) v.fuel = (v.fuel || 0) - coef;
    });
    return v;
  };
  Object.entries(model.variables).forEach(([name, coefs]) => {
    if (_forgeAreaInt(name) || _forgeRegionVar(name)) {   // whole areas (fz_p*, fz_ta_*), regions
      variables[name] = take(coefs, false);
      if ((model.generals || []).includes(name)) generals.push(name);
      return;
    }
    const m = name.match(/^fz_(n|u|c)_(\d+)/);
    if (!m || !ks.includes(+m[2])) return;
    const v = take(coefs, m[1] !== 'c');
    if (m[1] === 'n') {
      v.fuel = (v.fuel || 0) + 1e-3 * (coefs.facc || 0);
      // PWM: the copy's fuel sits on its duty, so a built forge is free in
      // fuel. Charge each copy a share of its full fuel so idle capacity has
      // a price and a remainder goes to a smaller layout when that is close.
      if (!Object.keys(coefs).some(row => row.startsWith('bal_'))) {
        const full = Object.entries(model.variables[`fz_u_${m[2]}`] || {})
          .reduce((s, [row, coef]) => s + (row.startsWith('bal_') && coef < 0 ? -coef : 0), 0);
        v.fuel += FORGE_IDLE_WEIGHT * full;
      }
      generals.push(name);
    }
    variables[name] = v;
  });
  _addForgeRemainderCuts(constraints, variables, generals);
  // A time cap and a gap: the pick is a heuristic step (the fixed re-solve
  // maximises production on whatever copies it gets), and under PWM with
  // the idle weight HiGHS cannot prove its pick inside seconds. The cap was
  // 0.4 s; on the reference plan that stopped a whole-fuel pick at 20 forges
  // where 18 do (proven in 0.3–0.85 s) and a PWM pick at 139 where 125 is
  // found by 0.6 s. So 1 s, with a 0.1 % gap (well under one forge's fuel)
  // to stop early once proven.
  return { optimize: 'fuel', opType: 'min', constraints, variables, generals, options: { time_limit: 1, mip_rel_gap: 1e-3 } };
}
const _forgePickMemo = new Map();
// Under PWM, the share of a copy's full fuel the copy pick charges for
// building it, on top of the fuel its duty burns: an idle forge's price.
let FORGE_IDLE_WEIGHT = 0.25;

// solveMaxForItem: public entry point for per-item max rate.
// Checks _maxCache first; falls back to solveItemMax (or a simple facility-
// count bound when HiGHS isn't loaded yet).
function solveMaxForItem(id) {
  const cacheKey = _maxCacheKey(id);
  if (_maxCache.has(cacheKey)) return _maxCache.get(cacheKey);

  const p = prodEntry(id);
  const r = p ? recipeFor(p) : null;
  if (!r) { _maxCache.set(cacheKey, 1e6); return 1e6; }

  const out = (r.outputs || []).find(o => o.itemId === id);
  const outputRatePerFac = out ? calcRate(out.amount, r.craftingTime) : 0;
  if (outputRatePerFac <= 0) { _maxCache.set(cacheKey, 1e6); return 1e6; }

  let final = 1e6;
  if (isHighsReady()) {
    try {
      // Build a graph rooted at this item only (honours any user recipe override).
      const overrides = isExplicitRecipeOverride(p)
        ? new Map([[id, p.recipeId]])
        : new Map();
      const graph = getCachedBipartiteGraph([id], overrides);
      if (graph.recipeNodes.size) {
        const v = solveItemMax(id, graph);
        // v >= 0 check: cap=0 on the item's facility means v=0 is a valid answer.
        if (typeof v === 'number' && isFinite(v) && v >= 0) final = v;
      }
    } catch (e) {
      // HiGHS error: fall back to simple facility-count ceiling.
      let mx = Infinity;
      facilityLimits.forEach(f => {
        if (f.gameFacilityId === r.facilityId) mx = Math.min(mx, f.cap * outputRatePerFac);
      });
      if (isFinite(mx) && mx >= 0) final = mx;
    }
  } else {
    // HiGHS not yet loaded: approximate with facility count × output rate.
    let mx = Infinity;
    facilityLimits.forEach(f => {
      if (f.gameFacilityId === r.facilityId) mx = Math.min(mx, f.cap * outputRatePerFac);
    });
    if (isFinite(mx) && mx >= 0) final = mx;
  }

  _maxCache.set(cacheKey, final);
  return final;
}

// Fast UI estimate used while the worker-backed exact max bound is pending.
function _approximateItemMax(p) {
  const recipe = p ? recipeFor(p) : null;
  const output = recipe?.outputs?.find(entry => entry.itemId === p.id);
  const perFacility = output ? calcRate(output.amount, recipe.craftingTime) : 0;
  if (!(perFacility > 0)) return 1e6;
  let max = Infinity;
  facilityLimits.forEach(limit => {
    if (limit.gameFacilityId === recipe.facilityId)
      max = Math.min(max, Math.max(0, limit.cap) * perFacility);
  });
  return isFinite(max) ? max : 1e6;
}

function recomputeMax(p) { p.maxRate = _approximateItemMax(p); }

// Hold a production row's rate to its ceiling (p.maxRate), without losing a
// pin. A row the solver is free to set is simply cut down. A pinned row keeps
// what it was pinned at in p.want while the ceiling is below it — a region
// with none of the raw materials a phase needs, a facility limit turned down
// — runs at the ceiling meanwhile, and goes back up to p.want as soon as the
// ceiling allows. So switching limits back and forth leaves pins as they
// were. p.rate is always the rate the plan can use; p.want only records an
// intent, and any edit of the row drops it.
function holdRateToMax(p) {
  const max = p.maxRate;
  if (!(typeof max === 'number' && isFinite(max) && max >= 0)) return;
  const want = p.locked && p.want != null ? p.want : p.rate;
  if (want > max + 1e-9) {
    if (p.locked) p.want = want;
    p.rate = max;
  } else {
    p.rate = want;
    delete p.want;
  }
}

// Invalidate exact bounds and publish cheap estimates for the controls. The
// next runSolver pass replaces them with solveItemMaxAsync results.
function recomputeAllMax() {
  invalidateMaxCache();
  production.forEach(p => { p.maxRate = _approximateItemMax(p); });
}

// recomputeMaxForFacility: called when a facility limit changes.
// Clamps any slider that was above the new ceiling.
function recomputeMaxForFacility(typeId) {
  invalidateMaxCache();
  production.forEach(p => {
    // Give controls an immediate safe estimate. The exact helper LP runs in
    // the worker at the start of runSolver and replaces this value.
    p.maxRate = _approximateItemMax(p);
    holdRateToMax(p);
  });
}

// recomputeMaxForRaw: called when a raw resource limit changes.
// Same clamp logic as recomputeMaxForFacility.
function recomputeMaxForRaw() {
  invalidateMaxCache();
  production.forEach(p => {
    if (p.maxRate === undefined) p.maxRate = _approximateItemMax(p);
    holdRateToMax(p);
  });
}


/* ═══════════════════════════════════════════════
   § 3  PIPELINE HELPERS

   Small pure functions used by the graph builder and LP constructor.
═══════════════════════════════════════════════ */

// calcRate: convert a recipe's "amount per crafting cycle" into items/minute.
// Every rate value in the LP (coefficient and output bound) goes through this.
function calcRate(amount, craftingTime) { return amount / craftingTime * 60; }

// isDismantleRecipe: true when the recipe consumes a filled liquid bottle or
// filled gas canister. These are container-return sinks, not production paths.
// Letting the newly-added gas-canister dismantlers participate as producers
// creates large artificial cycles through every gas recipe and makes the LP
// much more expensive than the stable calculator.
function isDismantleRecipe(r) {
  return (r.inputs || []).some(i =>
    i.itemId.startsWith('item_fbottle_') || i.itemId.startsWith('item_gasjar_')
  );
}

// isDisposalOnlyRecipe: true when EVERY input is a forced-disposal item.
// These recipes are pure byproduct sinks (e.g. liquid_purifier_xiranite_poly
// which converts waste lxp_lowpoly back to useful lxp).  The DFS avoids
// picking them as the primary producer for an item; the augmentation pass
// adds them back as recyclers once the main graph is built.
// The zero-output sink that disposes a forced-disposal liquid (Water Treatment
// Unit: 1 Sewage / 2s, 50 kW, no output). Data-driven — matched by shape, not id.
//
// Excess forced-disposal liquid does NOT vanish in game: an uncleared Sewage
// line backs up and stalls the Cuprium refining that produces it. So the LP
// must pay for a disposal building rather than treating over-production as
// free. Backward DFS cannot reach these recipes (no outputs), so the graph
// builder injects them explicitly, exactly like the `vaporize_*` gas sinks.
function disposalSinkRecipeFor(itemId) {
  if (!forcedDisposalSet.has(itemId)) return null;
  return (recipesByInput[itemId] || []).find(r =>
    !(r.outputs || []).length
    && (r.inputs || []).length === 1
    && r.inputs[0].itemId === itemId) || null;
}

// Balance bound for a forced-disposal liquid: `= 0`, so every unit produced
// must be consumed by a real recipe or burned in a Water Treatment Unit — never
// silently discarded. Returns null (caller falls back to `>= 0`) when the graph
// holds no sink for it, so a missing disposal path degrades to the old
// permissive behaviour instead of an infeasible solve.
function _forcedDisposalBalance(itemId, graph) {
  if (!forcedDisposalSet.has(itemId)) return null;
  const consumers = graph.itemConsumedBy.get(itemId);
  if (!consumers || !consumers.size) return null;
  return { equal: 0 };
}

function isDisposalOnlyRecipe(r) {
  const inps = r.inputs || [];
  if (inps.length === 0) return false;
  return inps.every(i => forcedDisposalSet.has(i.itemId));
}

// Ordinary recipe inputs plus the out-of-band catalyst a transmuter drains.
// The synthetic dependency has amount 0 here — it exists only so the graph
// builder traverses the catalyst's supply chain. Its real 6/min coefficient is
// attached to the recipe-load variable x_ri when the LP rows are built.
//
// Forge layout mode does the same for a forge product's Xiragen: the fuel is
// charged to the layout duty variables (_addForgeLayoutBlock), not the recipe,
// but its supply chain must still be in the graph.
function recipeDependencyInputs(recipe) {
  const inputs = recipe.inputs || [];
  const extra = [];
  const drain = sustainDrainForRecipe(recipe, true);
  if (drain && !inputs.some(input => input.itemId === drain.itemId))
    extra.push({ itemId: drain.itemId, amount: 0, sustain: true });
  const fuel = recipe.formation?.layoutFuelItem;
  if (fuel && !inputs.some(input => input.itemId === fuel) && !extra.some(x => x.itemId === fuel))
    extra.push({ itemId: fuel, amount: 0, sustain: true });
  return extra.length ? [...inputs, ...extra] : inputs;
}

// selectRecipe: recipe selection heuristic.
//
// Filter cascade applied in order:
//   1. Drop dismantle recipes (filled-bottle inputs)
//   2. Drop disposal-only recipes (all-FD inputs; added later as recyclers)
//   3. Prefer single-output recipes (avoids picking multi-output alternates
//      that generate unwanted byproducts as the primary path)
//   4. Within each tier, prefer a recipe whose EVERY input is a forced-raw
//      material — it terminates the DFS immediately and avoids synthetic
//      cycles like "iron_powder → iron_nugget" that have no external entry.
//   5. If visitedPath is provided, prefer non-circular (no input already on
//      the DFS stack) to break tie-loops in multi-input items.
function selectRecipe(recipes, visitedPath) {
  const nonDismantle = recipes.filter(r => !isDismantleRecipe(r));
  const stage1 = nonDismantle.length > 0 ? nonDismantle : recipes;
  const nonDisposal = stage1.filter(r => !isDisposalOnlyRecipe(r));
  const pool = nonDisposal.length > 0 ? nonDisposal : stage1;
  const singleOutput = pool.filter(r => (r.outputs || []).length === 1);

  function pickBest(candidates) {
    const allRaw = candidates.filter(r =>
      (r.inputs || []).length > 0 &&
      (r.inputs || []).every(i => forcedRawSet.has(i.itemId)));
    return allRaw.length > 0 ? allRaw[0] : candidates[0];
  }

  if (singleOutput.length > 0) {
    if (visitedPath && visitedPath.size > 0) {
      const nonCircular = singleOutput.filter(r =>
        !(r.inputs || []).some(i => visitedPath.has(i.itemId)));
      if (nonCircular.length > 0) return pickBest(nonCircular);
    }
    return pickBest(singleOutput);
  }
  if (visitedPath && visitedPath.size > 0) {
    const nonCircular = pool.filter(r =>
      !(r.inputs || []).some(i => visitedPath.has(i.itemId)));
    if (nonCircular.length > 0) return pickBest(nonCircular);
  }
  return pickBest(pool);
}


/* ═══════════════════════════════════════════════
   § 4  GRAPH BUILDER

   buildBipartiteGraph constructs the recipe/item subgraph for the given
   target items. Only recipes that could plausibly contribute to satisfying
   demand for a target are included — the global recipe database (~hundreds)
   is far too large to hand wholesale to the LP.

   Three-step construction:

     Step 1 — DFS from each target.  At each item, add ALL viable recipes
              (non-dismantle, non-disposal-only) and recurse into every
              recipe's inputs.  User recipe overrides limit an item to one
              recipe.  Stop at forcedRawSet items and dead-end items.
              Multiple recipes per item enter the LP as separate variables;
              the power-weighted objective (MACHINE_PENALTY + POWER_WEIGHT ×
              facility_kw) steers the solver toward lower-power paths when
              profit is otherwise equal.

     Step 2 — Augmentation: byproduct recyclers.  Scan every recipe already
              in the graph.  For each forced-disposal output, look up all
              consuming recipes.  Any recipe that (a) has all-FD inputs and
              (b) produces at least one item already in the graph gets added.
              This is how liquid_purifier_xiranite_poly_1 enters: it eats
              lowpoly (FD output of pool_liquid) and produces lxp (already
              in graph).  The all-FD-input restriction is critical — it
              blocks alternate normal producers from sneaking in.
              Repeat until fixpoint (typically 1–2 iterations).

     Step 3 — Post-DFS cycle repair.  Compute which items are reachable from
              raw materials through the current graph.  For any item not yet
              reachable (stuck in a cycle with no raw entry), find a recipe
              NOT already in the graph whose every input is reachable-or-raw
              and inject it.  Repeat until stable.

   Graph shape:
     {
       itemNodes:      Map<itemId, { isRawMaterial: bool }>,
       recipeNodes:    Map<recipeId, recipe>,
       itemConsumedBy: Map<itemId, Set<recipeId>>,
       itemProducedBy: Map<itemId, Set<recipeId>>,
       recipeInputs:   Map<recipeId, Set<itemId>>,
       recipeOutputs:  Map<recipeId, Set<itemId>>,
       targets:        Set<itemId>,
       rawMaterials:   Set<itemId>,
     }
═══════════════════════════════════════════════ */
function buildBipartiteGraph(targetIds, recipeOverrides) {
  const graph = {
    itemNodes: new Map(),
    recipeNodes: new Map(),
    itemConsumedBy: new Map(),
    itemProducedBy: new Map(),
    recipeInputs: new Map(),
    recipeOutputs: new Map(),
    targets: new Set(targetIds),
    rawMaterials: new Set(),
  };
  const visitedItems = new Set();

  // Reactor and Expanded Reactor recipes are facility twins with identical
  // I/O. Phase 1 only needs one variable for each logical recipe; Phase 3's
  // twin pool still has the complete recipe database and chooses the physical
  // Reactor/Expanded placement. Keeping both twins in the LP doubles this
  // entire branch without changing any material balance.
  function collapseMultiFormulaTwins(recipes) {
    const bySignature = new Map();
    recipes.forEach(recipe => {
      const facility = facilityTypeById[recipe.facilityId];
      if (!facility || (facility.cacheSlots ?? 1) <= 1) {
        bySignature.set(`recipe:${recipe.id}`, recipe);
        return;
      }
      const signature = `multi:${_recipeSignature(recipe)}`;
      const current = bySignature.get(signature);
      if (!current) {
        bySignature.set(signature, recipe);
        return;
      }
      const currentFacility = facilityTypeById[current.facilityId];
      const currentPower = currentFacility?.power ?? Number.POSITIVE_INFINITY;
      const recipePower = facility.power ?? Number.POSITIVE_INFINITY;
      if (recipePower < currentPower ||
          (recipePower === currentPower && recipe.id.localeCompare(current.id) < 0))
        bySignature.set(signature, recipe);
    });
    return [...bySignature.values()];
  }

  // addRecipeToGraph: register a recipe and wire up all four index maps.
  // Must be used instead of directly setting graph.recipeNodes — skipping
  // any map corrupts the graph structure silently.
  function addRecipeToGraph(recipe) {
    if (graph.recipeNodes.has(recipe.id)) return;
    graph.recipeNodes.set(recipe.id, recipe);
    graph.recipeInputs.set(recipe.id, new Set());
    graph.recipeOutputs.set(recipe.id, new Set());
    (recipe.outputs || []).forEach(out => {
      graph.recipeOutputs.get(recipe.id).add(out.itemId);
      if (!graph.itemNodes.has(out.itemId))
        graph.itemNodes.set(out.itemId, { isRawMaterial: false });
      if (!graph.itemProducedBy.has(out.itemId))
        graph.itemProducedBy.set(out.itemId, new Set());
      graph.itemProducedBy.get(out.itemId).add(recipe.id);
    });
    recipeDependencyInputs(recipe).forEach(inp => {
      graph.recipeInputs.get(recipe.id).add(inp.itemId);
      if (!graph.itemConsumedBy.has(inp.itemId))
        graph.itemConsumedBy.set(inp.itemId, new Set());
      graph.itemConsumedBy.get(inp.itemId).add(recipe.id);
    });
  }

  // Step 1 — DFS: add ALL viable recipes per item, recurse into their inputs.
  // visitedItems prevents re-entering an item already processed, which also
  // terminates natural production cycles (A→B→A) without needing a path set.
  // User recipe overrides restrict an item to the pinned recipe only.
  function traverse(itemId) {
    if (visitedItems.has(itemId)) return;
    visitedItems.add(itemId);
    const isRaw = forcedRawSet.has(itemId);
    graph.itemNodes.set(itemId, { isRawMaterial: isRaw });
    if (isRaw) { graph.rawMaterials.add(itemId); return; }

    const available = recipesByOutput[itemId] || [];
    if (available.length === 0) {
      // Nothing in the catalogue produces this → a genuine raw material. But
      // when producers do exist and the user switched them all off in the
      // Recipes tab, the item is a dead end, not a resource: leave it non-raw so
      // its balance row drives consumers to zero (surfacing as infeasible)
      // rather than handing the LP a free unlimited source. Same hazard the gas
      // environment injector guards against below.
      if (!(recipesByOutputAll[itemId] || []).length) {
        graph.itemNodes.get(itemId).isRawMaterial = true;
        graph.rawMaterials.add(itemId);
      }
      return;
    }

    const nonDismantle = available.filter(r => !isDismantleRecipe(r));
    const stage1 = nonDismantle.length > 0 ? nonDismantle : available;
    const nonDisposal = stage1.filter(r => !isDisposalOnlyRecipe(r));
    const pool = nonDisposal.length > 0 ? nonDisposal : stage1;

    // User override: restrict to the pinned recipe only (fall back to pool if invalid).
    const recipesToAdd = (recipeOverrides && recipeOverrides.has(itemId))
      ? [recipeById[recipeOverrides.get(itemId)] || pool[0]]
      : collapseMultiFormulaTwins(pool);

    for (const r of recipesToAdd) {
      if (!r) continue;
      addRecipeToGraph(r);
      recipeDependencyInputs(r).forEach(inp => traverse(inp.itemId));
    }
  }

  targetIds.forEach(id => traverse(id));

  // Step 1b - Gas environment support. Vaporizer recipes consume gas but
  // produce nothing, so target-rooted traversal can never discover them.
  // Inject one synthetic consumer for every environment used by a recipe in
  // the graph, then traverse its gas supply chain. Repeat to a fixpoint in case
  // a future gas chain introduces another environment-gated recipe.
  {
    const injectedEnvs = new Set();
    let progressed = true;
    while (progressed) {
      progressed = false;
      const wanted = new Set();
      graph.recipeNodes.forEach(recipe => {
        const env = gasEnvironmentForRecipe(recipe);
        if (env && !injectedEnvs.has(env)) wanted.add(env);
      });
      wanted.forEach(env => {
        const cfg = GAS_SUSTAIN_CONFIG.vaporizerEnvironments.get(env);
        const vaporizer = cfg && recipeById[cfg.recipeId];
        const gasInput = vaporizer?.inputs?.[0];
        if (!vaporizer || !gasInput) return;

        // Do not let traverse() promote an unavailable environment gas into a
        // free raw material. Current 1.4 gases all pass this guard.
        const suppliable = forcedRawSet.has(gasInput.itemId)
          || (recipesByOutput[gasInput.itemId] || []).length > 0;
        if (!suppliable) return;

        injectedEnvs.add(env);
        addRecipeToGraph(vaporizer);
        traverse(gasInput.itemId);
        progressed = true;
      });
    }
  }

  // Step 2 — Augmentation: add FD-byproduct recycler recipes.
  // A recycler recipe satisfies both conditions:
  //   (a) isDisposalOnlyRecipe — ALL its inputs are forced-disposal items.
  //   (b) it produces at least one item already present in the graph.
  // Condition (a) is the critical guard: without it, alternate normal
  // producers (e.g. pool_xiranite_poly_2) would be added and break the
  // LP's balance equations by creating unexpected multi-producer blends.
  let added = true;
  while (added) {
    added = false;
    const snapshot = [...graph.recipeNodes.values()];
    for (const r of snapshot) {
      for (const out of (r.outputs || [])) {
        if (!forcedDisposalSet.has(out.itemId)) continue;
        const consumers = recipesByInput[out.itemId] || [];
        for (const cons of consumers) {
          if (graph.recipeNodes.has(cons.id)) continue;
          if (isDismantleRecipe(cons)) continue;
          if (!isDisposalOnlyRecipe(cons)) continue;
          const useful = (cons.outputs || []).some(o => graph.itemNodes.has(o.itemId));
          if (!useful) continue;
          addRecipeToGraph(cons);
          recipeDependencyInputs(cons).forEach(inp => traverse(inp.itemId));
          added = true;
        }
      }
    }
  }

  // Step 2b — Disposal sinks. Every forced-disposal liquid now in the graph
  // gets its Water Treatment Unit sink, so the LP can pay to clear what the
  // recyclers above cannot absorb. Without this the balance rows below have no
  // legal outlet for excess and the solve would go infeasible.
  graph.itemNodes.forEach((info, iid) => {
    if (info.isRawMaterial) return;
    const sink = disposalSinkRecipeFor(iid);
    if (sink && !graph.recipeNodes.has(sink.id)) addRecipeToGraph(sink);
  });

  // Step 3 — Cycle repair (post-DFS).
  // Compute items reachable from raw materials through current recipes.
  // Any item not yet reachable is trapped in a cycle whose inputs have no
  // raw-material entry point.  Inject a viable alternate recipe (one whose
  // every input is reachable or raw) to break the cycle.  Repeat until
  // the reachable set stabilises.
  {
    const computeReachable = () => {
      const reach = new Set(graph.rawMaterials);
      let changed = true;
      while (changed) {
        changed = false;
        graph.recipeNodes.forEach(r => {
          if (recipeDependencyInputs(r).every(i => reach.has(i.itemId))) {
            (r.outputs || []).forEach(o => {
              if (!reach.has(o.itemId)) { reach.add(o.itemId); changed = true; }
            });
          }
        });
      }
      return reach;
    };

    let reachable = computeReachable();
    let anyAdded = true;
    while (anyAdded) {
      anyAdded = false;
      graph.itemNodes.forEach((info, iid) => {
        if (info.isRawMaterial || reachable.has(iid)) return;
        const viable = (recipesByOutput[iid] || []).filter(r =>
          !isDismantleRecipe(r) &&
          !isDisposalOnlyRecipe(r) &&
          !graph.recipeNodes.has(r.id) &&
          recipeDependencyInputs(r).every(i => reachable.has(i.itemId) || forcedRawSet.has(i.itemId))
        );
        if (!viable.length) return;
        for (const r of viable) {
          addRecipeToGraph(r);
          recipeDependencyInputs(r).forEach(i => traverse(i.itemId));
        }
        anyAdded = true;
      });
      if (anyAdded) reachable = computeReachable();
    }
  }

  return graph;
}

// Disabling a recipe changes reachability, which the cache key does not cover,
// so every cached topology has to go. Called from applyRecipeToggles().
function invalidateGraphCache() { _bipartiteGraphCache.clear(); }

// Graph topology depends only on target IDs and recipe overrides. Resource and
// facility limits alter bounds, never recipe reachability, so slider/toggle
// solves can safely reuse this structure. Keep a small LRU because item-search
// previews may ask for several one-target graphs over a session.
function _bipartiteGraphCacheKey(targetIds, recipeOverrides) {
  // Preserve target order: Prioritize Unsellable and deterministic recipe
  // insertion intentionally follow the production pane's ordering.
  const targets = [...new Set(targetIds || [])];
  const overrides = recipeOverrides
    ? [...recipeOverrides.entries()].sort(([a], [b]) => a.localeCompare(b))
    : [];
  return JSON.stringify([targets, overrides]);
}

function getCachedBipartiteGraph(targetIds, recipeOverrides) {
  const key = _bipartiteGraphCacheKey(targetIds, recipeOverrides);
  if (_bipartiteGraphCache.has(key)) {
    const graph = _bipartiteGraphCache.get(key);
    _bipartiteGraphCache.delete(key);
    _bipartiteGraphCache.set(key, graph);
    return graph;
  }
  const graph = buildBipartiteGraph(targetIds, recipeOverrides);
  _bipartiteGraphCache.set(key, graph);
  while (_bipartiteGraphCache.size > 32)
    _bipartiteGraphCache.delete(_bipartiteGraphCache.keys().next().value);
  return graph;
}

// Sparse coefficient indexes are immutable companions to a cached graph.
// Building them once turns the former item × recipe scans into direct walks of
// the non-zero coefficients used by balance, raw-cap and objective rows.
function getGraphModelIndex(graph) {
  const cached = _graphModelIndexCache.get(graph);
  if (cached) return cached;

  const recipeList = [...graph.recipeNodes.values()];
  const netTermsByItem = new Map();
  const inputTermsByItem = new Map();
  const drainTermsByItem = new Map();
  const itemsConsumed = new Set();
  const pushTerm = (map, itemId, ri, coefficient) => {
    if (Math.abs(coefficient) <= 1e-12) return;
    if (!map.has(itemId)) map.set(itemId, []);
    map.get(itemId).push([ri, coefficient]);
  };

  recipeList.forEach((recipe, ri) => {
    const net = new Map();
    (recipe.outputs || []).forEach(output => {
      const rate = calcRate(output.amount, recipe.craftingTime);
      net.set(output.itemId, (net.get(output.itemId) || 0) + rate);
    });
    (recipe.inputs || []).forEach(input => {
      const rate = calcRate(input.amount, recipe.craftingTime);
      net.set(input.itemId, (net.get(input.itemId) || 0) - rate);
      pushTerm(inputTermsByItem, input.itemId, ri, rate);
      itemsConsumed.add(input.itemId);
    });
    net.forEach((coefficient, itemId) => pushTerm(netTermsByItem, itemId, ri, coefficient));

    const drain = sustainDrainForRecipe(recipe, true);
    if (drain) {
      pushTerm(drainTermsByItem, drain.itemId, ri, drain.ratePerMinute);
      itemsConsumed.add(drain.itemId);
    }
    if (recipe.formation?.layoutFuelItem) itemsConsumed.add(recipe.formation.layoutFuelItem);
  });

  const index = {
    recipeList,
    netTermsByItem,
    inputTermsByItem,
    drainTermsByItem,
    itemsConsumed,
  };
  _graphModelIndexCache.set(graph, index);
  return index;
}


/* ═══════════════════════════════════════════════
   § 5  FLOW ANALYSIS

   Two utility functions that derive useful summaries from a solved
   recipeFacilityCounts map (recipeId → facility count).
═══════════════════════════════════════════════ */

// computeNetRatesFromFlow: from a facility-count map, compute the net
// production rate of every item (outputs minus inputs, items/min).
// Positive net = net producer; negative net = net consumer.
// Used in Phase 6 to read LP results before writing p.rate. Given a `made`
// object, also fills it with each item's gross output (items/min).
function computeNetRatesFromFlow(recipeFacilityCounts, graph, recipePlacementCounts = null, made = null) {
  const net = {};
  recipeFacilityCounts.forEach((fc, rid) => {
    if (fc < 1e-9) return;
    const r = graph.recipeNodes.get(rid);
    if (!r) return;
    (r.outputs || []).forEach(o => {
      const rate = calcRate(o.amount, r.craftingTime) * fc;
      net[o.itemId] = (net[o.itemId] || 0) + rate;
      if (made) made[o.itemId] = (made[o.itemId] || 0) + rate;
    });
    (r.inputs  || []).forEach(i => { net[i.itemId] = (net[i.itemId] || 0) - calcRate(i.amount, r.craftingTime) * fc; });
    const drain = sustainDrainForRecipe(r);
    if (drain)
      net[drain.itemId] = (net[drain.itemId] || 0) - drain.ratePerMinute * fc;
  });
  return net;
}

// rawAndFacilityUsage: aggregate raw material consumption (per raw item) and
// facility usage (per facility type) from a facility-count map.
// Used for the Phase 5 sanity check and the usage-bars UI.
function rawAndFacilityUsage(recipeFacilityCounts, graph, recipePlacementCounts = null) {
  const rawUse = {};
  const facUse = {};
  recipeFacilityCounts.forEach((fc, rid) => {
    if (fc < 1e-9) return;
    const r = graph.recipeNodes.get(rid);
    if (!r) return;
    (r.inputs || []).forEach(i => {
      if (forcedRawSet.has(i.itemId) || (graph.itemNodes.get(i.itemId) || {}).isRawMaterial)
        rawUse[i.itemId] = (rawUse[i.itemId] || 0) + calcRate(i.amount, r.craftingTime) * fc;
    });
    // Catalyst is PWM-able down to the fractional load; buildings are not.
    const drain = sustainDrainForRecipe(r);
    if (drain && (forcedRawSet.has(drain.itemId) || (graph.itemNodes.get(drain.itemId) || {}).isRawMaterial))
      rawUse[drain.itemId] = (rawUse[drain.itemId] || 0) + drain.ratePerMinute * fc;
    facUse[r.facilityId] = (facUse[r.facilityId] || 0)
      + (recipePlacementCounts?.get(rid) ?? (drain ? Math.ceil(fc - 1e-9) : fc));
  });
  const sources = window.RECIPES_DB?.rawMaterialSources || DEFAULT_RAW_MATERIAL_SOURCES;
  Object.entries(rawUse).forEach(([itemId, rate]) => {
    const cfg = sources[itemId];
    if (!cfg || !(cfg.ratePerMinute > 0) || !(rate > 1e-9)) return;
    facUse[cfg.facilityId] = (facUse[cfg.facilityId] || 0)
      + Math.ceil(rate / cfg.ratePerMinute - 1e-9);
  });
  return { rawUse, facUse };
}


/* ═══════════════════════════════════════════════
   § 5b  PHASE 3 — MULTI-FORMULA BUILDING PACKER

   The LP (Phase 2) optimises one variable per recipe: x_ri, the recipe's
   facility count in *slot-equivalents* (how many dedicated buildings it
   would need if it ran alone).  For single-formula facilities (cacheSlots
   = 1) that is also the physical building count.  For *multi-formula*
   facilities (cacheSlots > 1 — the mix_pool crucibles) it is NOT: one
   building can host several recipes at once, each running at one
   building-equivalent in parallel.

   packBins turns slot demands into an integer count of physical buildings
   by solving a small lex MILP over "variants" (a co-located recipe subset on
   a facility, with the rate direction that balances its internal hand-offs):

     variables : x_v ∈ ℤ≥0  (buildings of variant v)
                 u_v ∈ ℝ≥0  (active scale; logical l runs at rateDir_v[l]·u_v)
     capacity  : u_v ≤ x_v
     demand    : Σ_v rateDir_v[l]·u_v = d_l    (strict equality, per logical)
     objective : min Σ_v x_v  →  min Σ_v power(F_v)·x_v   (lex, MIP)

   Twin-aware: each crucible recipe is a "logical" hostable on either the
   5-slot Reactor or 8-slot Expanded twin.  Internal-netting: items produced
   and consumed within a variant are netted (no port) when the rate direction
   balances them, so a whole producer→consumer chain fits one Expanded building.
   Singletons are always feasible → a safe singleton-bin fallback.

   See PACKER_PIPELINE.md for the full model, worked examples, and the two
   remaining scope cuts vs. the upstream reference (3^k regime depth,
   building-unit facility caps).
═══════════════════════════════════════════════ */

// itemIsLiquid: pipe-routed (liquid) vs belt-routed (solid) classification.
function _itemIsLiquid(itemId) { return !!(itemById[itemId] && itemById[itemId].isLiquid); }

// recipeBuffers: the distinct items a recipe occupies in inner slots.
// Prefer the precomputed `buffers` list; fall back to distinct in+out items.
function _recipeBuffers(r) {
  if (Array.isArray(r.buffers) && r.buffers.length) return r.buffers;
  const s = new Set();
  (r.inputs || []).forEach(i => s.add(i.itemId));
  (r.outputs || []).forEach(o => s.add(o.itemId));
  return [...s];
}

// _ceilDemand: round a slot demand up to whole buildings, snapping values
// already integral (within LP noise) so 2.0000001 → 2, not 3.
function _ceilDemand(d) {
  const r = Math.round(d);
  return Math.abs(d - r) < 1e-6 ? r : Math.ceil(d);
}

// _itemNetCoef: per-building net production rate of an item in a recipe
// (output rate − input rate, items/min).  Sign carries the direction.
function _itemNetCoef(r, itemId) {
  let c = 0;
  (r.outputs || []).forEach(o => { if (o.itemId === itemId) c += calcRate(o.amount, r.craftingTime); });
  (r.inputs  || []).forEach(i => { if (i.itemId === itemId) c -= calcRate(i.amount, r.craftingTime); });
  return c;
}

// _classifyInternal: items produced by ≥1 recipe AND consumed by ≥1 recipe
// within the subset are "internal" — the hand-off happens inside the building,
// so it uses no external port (provided the recipes run at balancing rates,
// see _computeRateDirection).  All other items are external.
function _classifyInternal(recipes) {
  const produced = new Set(), consumed = new Set();
  recipes.forEach(r => {
    (r.outputs || []).forEach(o => produced.add(o.itemId));
    (r.inputs  || []).forEach(i => consumed.add(i.itemId));
  });
  const internal = new Set();
  produced.forEach(it => { if (consumed.has(it)) internal.add(it); });
  return internal;
}

// _computeRateDirection: the per-recipe rate ratios that zero every internal
// item's net flow — the strictly-positive null-space ray of the internal-item
// balance matrix (rows = internal items, cols = recipes; entry = net rate).
// Normalised so max component = 1 (capacity stays `u_v ≤ x_v`).  Returns the
// direction vector, or null if no strictly-positive ray exists (the subset
// cannot self-balance its internal hand-offs → not a valid co-location).
// Ported from the reference packer's null-space computation.
function _computeRateDirection(recipes, internal) {
  const n = recipes.length;
  if (n === 0) return null;
  const EPS = 1e-9;

  // One equality row per internal item: Σ_r coef[item][r]·d_r = 0.
  const rows = [];
  internal.forEach(itemId => {
    const row = new Array(n).fill(0);
    let nz = false;
    recipes.forEach((r, i) => { const c = _itemNetCoef(r, itemId); row[i] = c; if (Math.abs(c) > EPS) nz = true; });
    if (nz) rows.push(row);
  });
  if (rows.length === 0) return new Array(n).fill(1); // no internal coupling → independent

  // Reduced row-echelon form, tracking pivot columns.
  const k = rows.length;
  const m = rows.map(r => r.slice());
  const pivotCols = [];
  let row = 0, col = 0;
  while (row < k && col < n) {
    let piv = row, pivAbs = Math.abs(m[piv][col]);
    for (let r = row + 1; r < k; r++) { const v = Math.abs(m[r][col]); if (v > pivAbs) { piv = r; pivAbs = v; } }
    if (pivAbs <= EPS) { col++; continue; }
    if (piv !== row) { const t = m[row]; m[row] = m[piv]; m[piv] = t; }
    for (let r = 0; r < k; r++) {
      if (r === row) continue;
      const f = m[r][col] / m[row][col];
      if (Math.abs(f) <= EPS) continue;
      for (let c = col; c < n; c++) m[r][c] -= f * m[row][c];
    }
    pivotCols.push(col); row++; col++;
  }
  const rank = pivotCols.length;
  if (rank >= n) return null; // only the zero solution

  // Build one null-space vector: first free column = 1, back-substitute pivots.
  const isPivot = new Set(pivotCols);
  const freeCols = [];
  for (let c = 0; c < n; c++) if (!isPivot.has(c)) freeCols.push(c);
  const dir = new Array(n).fill(0);
  dir[freeCols[0]] = 1;
  for (let r = 0; r < rank; r++) {
    const pc = pivotCols[r];
    let sum = 0;
    freeCols.forEach(fc => { sum += m[r][fc] * dir[fc]; });
    dir[pc] = -sum / m[r][pc];
  }

  // Strictly-positive ray required.  Flip an all-negative ray; reject mixed.
  let hasPos = false, hasNeg = false;
  dir.forEach(v => { if (v > EPS) hasPos = true; else if (v < -EPS) hasNeg = true; });
  if (hasPos && hasNeg) return null;
  if (hasNeg) for (let i = 0; i < n; i++) dir[i] = -dir[i];
  const mx = Math.max(...dir.map(v => Math.abs(v)));
  if (mx <= EPS) return null;
  return dir.map(v => Math.abs(v) <= EPS ? 0 : v / mx);
}

// _variantPortsAndSlots: external port demand of a co-located subset running at
// `rateDirection`.  An item's net flow (Σ rateDirection·(out−in)) decides its
// port: net ≈ 0 → fully internal, no port; net > 0 → one out-port; net < 0 →
// one in-port; by medium (liquid → pipe).  No `internal` set needed — items
// balanced by the rate direction simply net to zero.
function _variantPortsAndSlots(recipes, rateDirection) {
  const slots = new Set();
  const net = new Map(); // itemId → net rate under rateDirection
  recipes.forEach((r, i) => {
    const d = rateDirection[i];
    _recipeBuffers(r).forEach(b => slots.add(b));
    (r.outputs || []).forEach(o => net.set(o.itemId, (net.get(o.itemId) || 0) + calcRate(o.amount, r.craftingTime) * d));
    (r.inputs  || []).forEach(inp => net.set(inp.itemId, (net.get(inp.itemId) || 0) - calcRate(inp.amount, r.craftingTime) * d));
  });
  let beltIn = 0, pipeIn = 0, beltOut = 0, pipeOut = 0;
  net.forEach((v, itemId) => {
    if (v > 1e-9) { if (_itemIsLiquid(itemId)) pipeOut++; else beltOut++; }
    else if (v < -1e-9) { if (_itemIsLiquid(itemId)) pipeIn++; else beltIn++; }
  });
  return { slots: slots.size, beltIn, pipeIn, beltOut, pipeOut };
}

// enumerateVariants: every cap-feasible co-located subset of `recipes` on
// `facility`, each paired with one or more rate directions.
//
// Two kinds of direction per subset:
//   • Demand-aligned: the direction proportional to each recipe's slot demand
//     (`demandOf`).  This is the direction the LP actually wants, so a single
//     building of this variant can cover the subset's exact demand — it's what
//     lets the recycler-fed crucible chain (demand 0.8,0.8,0.5 → dir 1,1,0.625)
//     sit in ONE Expanded instead of spilling onto a second crucible.
//   • Balancing regimes: enumerate which "borderline" items (produced AND
//     consumed inside the subset) to net to zero; the rest stay external,
//     handled by net-flow ports.  These give the densest co-locations.
//
// Port caps follow the reference packer exactly: distinct liquids piped IN are
// capped by pipeInPorts, outputs by pipeOutPorts/beltOutPorts, and solid
// belt-in variety is NOT capped (many belts can feed the shared cache).
//
// This is inverted from what the code did before — it capped belt-in and let
// pipe-in run free. The crucible recipes are liquid-heavy, so an uncapped
// pipe-in admitted variants that cannot physically exist, which is how the MILP
// reached a 9 Expanded + 6 Reactor split that scores better under our objective
// than the reference's 10 + 5 yet is not buildable.
//
// Slot usage is monotone in subset size → prune on it; port feasibility is NOT
// monotone, so check it per-subset but keep extending regardless.
const REGIME_ITEM_LIMIT = 10; // ≤1024 regimes per shape

function enumerateVariants(recipes, facility, demandOf) {
  const variants = [];
  const n = recipes.length;
  const slotCap = facility.cacheSlots ?? 1;
  const portsFit = ps =>
    ps.pipeIn  <= (facility.pipeInPorts  ?? Infinity) &&
    ps.beltOut <= (facility.beltOutPorts ?? Infinity) &&
    ps.pipeOut <= (facility.pipeOutPorts ?? Infinity);
  (function rec(start, current) {
    for (let i = start; i < n; i++) {
      const next = current.concat([recipes[i]]);
      const slotSet = new Set();
      next.forEach(r => _recipeBuffers(r).forEach(b => slotSet.add(b)));
      if (slotSet.size > slotCap) continue; // slots monotone → safe to prune branch

      const seen = new Set();
      // addDir: dedup + port-check + keep.  A zero-rate entry means that recipe
      // doesn't run in this variant (a degenerate ray); drop it as it's
      // redundant with the smaller subset and renders as a phantom 0/min bin.
      const addDir = dir => {
        if (!dir || dir.some(d => Math.abs(d) < 1e-9)) return;
        const key = dir.map(d => d.toFixed(6)).join(',');
        if (seen.has(key)) return;
        seen.add(key);
        if (portsFit(_variantPortsAndSlots(next, dir)))
          variants.push({ recipes: next.slice(), rateDirection: dir });
      };

      // Demand-aligned — runs the subset at the LP's demand ratio, so a single
      // building can cover the subset's exact demand.
      if (demandOf) {
        const dem = next.map(r => demandOf(r));
        const maxD = Math.max(...dem);
        if (maxD > 1e-12) addDir(dem.map(d => d / maxD));
      }

      // Full borderline-regime sweep, matching the reference packer: one
      // variant per subset of "produced AND consumed inside the shape" items
      // forced to net zero. Items left out of the subset stay external and pay
      // a port instead. Netting everything is only one of 2^b regimes, and it
      // is not always the port-cheapest — enumerating the rest is what lets a
      // 5-slot Reactor host shapes the fully-netted direction cannot, i.e. the
      // difference between a 13+2 and a 10+5 Expanded/Reactor crucible split.
      //
      // This sweep was previously cut to the fully-netted direction alone
      // because the MILP re-solved on every slider frame. It now runs only on
      // the settled solve (drags use packMultiFormulaFast), so the cost is
      // affordable. REGIME_ITEM_LIMIT still caps the blow-up on any future
      // shape with many borderline items.
      const borderline = [..._classifyInternal(next)];
      if (borderline.length <= REGIME_ITEM_LIMIT) {
        for (let mask = (1 << borderline.length) - 1; mask >= 0; mask--) {
          const internal = new Set();
          borderline.forEach((it, bi) => { if (mask & (1 << bi)) internal.add(it); });
          addDir(_computeRateDirection(next, internal));
        }
      } else {
        addDir(_computeRateDirection(next, new Set(borderline)));
      }
      rec(i + 1, next);
    }
  })(0, []);
  return variants;
}

// _recipeSignature: facility-independent I/O fingerprint.  Two recipes with
// the same signature are interchangeable "twins" — identical inputs, outputs
// and crafting time, differing only in which facility hosts them (e.g.
// pool_liquid_copper_1 on mix_pool_1 vs _2 on mix_pool_2).  Excludes id and
// facilityId so twins collapse to one logical recipe for packing.
function _recipeSignature(r) {
  const ins  = (r.inputs  || []).map(i => `${i.itemId}:${i.amount}`).sort().join(',');
  const outs = (r.outputs || []).map(o => `${o.itemId}:${o.amount}`).sort().join(',');
  return `IN[${ins}]OUT[${outs}]ct=${r.craftingTime}`;
}

// Pick the item/rate represented by a facility-bar segment. Producers display
// their first output; pure consumers (vaporizer/disposal recipes) display their
// first input instead. Keeping this in the solver pipeline lets both the packer
// and the DOM renderer use identical semantics for zero-output recipes.
function _recipeDisplayFlow(recipe, active = 1) {
  if (!recipe) return { itemId: null, rate: 0, direction: 'output' };
  const output = (recipe.outputs || [])[0];
  const flow = output || (recipe.inputs || [])[0];
  return {
    itemId: flow?.itemId || null,
    rate: flow ? calcRate(flow.amount, recipe.craftingTime) * active : 0,
    direction: output ? 'output' : 'input',
  };
}

// _buildTwinPools: signature → Map<facilityId, recipeId> over every
// multi-formula recipe in the database.  Lets the packer host a logical recipe
// on whichever twin facility (Reactor 5-slot vs Expanded 8-slot crucible)
// minimises total buildings, independent of which twin the LP happened to pick.
// Built once — recipe data is static at runtime.
let _twinPoolCache = null;
function _buildTwinPools() {
  if (_twinPoolCache) return _twinPoolCache;
  const map = new Map();
  Object.values(recipeById).forEach(r => {
    const fac = facilityTypeById[r.facilityId];
    if (!fac || (fac.cacheSlots ?? 1) <= 1) return;  // multi-formula only
    const sig = _recipeSignature(r);
    if (!map.has(sig)) map.set(sig, new Map());
    map.get(sig).set(r.facilityId, r.id);
  });
  _twinPoolCache = map;
  return map;
}

// The packing MILP as handed to HiGHS. Shared by the synchronous path and the
// off-thread path so both solve exactly the same model.
function _packModel(constraints, variables, generals) {
  const options = {};
  if (_packMipGap > 0) options.mip_rel_gap = _packMipGap;
  if (_packTimeLimit > 0) options.time_limit = _packTimeLimit;
  return {
    optimize: 'obj', opType: 'min', constraints, variables, generals,
    options: Object.keys(options).length ? options : undefined,
  };
}

// packMultiFormula: twin-aware MILP over ALL multi-formula active recipes.
//
// Recipes are first collapsed into "logical recipes" by I/O signature, summing
// demand across active twins.  Each logical may be hosted on any twin facility.
// A "variant" is (facility F, co-located recipe subset, rateDirection) —
// enumerated with F's own cacheSlots/ports.  Internal hand-offs are netted
// (no port) provided the recipes run at the balancing `rateDirection`, so an
// 8-slot Expanded crucible can host a whole producer→consumer chain a 5-slot
// Reactor can't.  The MILP picks integer building counts per variant:
//
//   x_v ∈ ℤ≥0  buildings of variant v        u_v ∈ ℝ≥0  active scale
//   capacity : u_v ≤ x_v
//   demand   : Σ_v rateDirection_v[l]·u_v = demand_logical   (strict equality)
//   lex      : min Σ x_v (buildings) → min Σ power(F_v)·x_v (power)
//
// The building pass enables the densest packing (favours roomy Expanded); the
// power pass then shifts work onto cheaper Reactor crucibles wherever it does
// not cost an extra building — reproducing the reference's Reactor/Expanded
// split.  Emits results through `sink` (addBin/addBuildings/addLoad/addSeg).
function packMultiFormula(items, solveFn, sink) {
  // 1. Collapse active recipes into logical recipes by signature.
  const twinPools = _buildTwinPools();
  const bySig = new Map();
  items.forEach(({ recipe, demand }) => {
    const sig = _recipeSignature(recipe);
    const hosts = twinPools.get(sig) || new Map([[recipe.facilityId, recipe.id]]);
    if (!bySig.has(sig)) bySig.set(sig, { demand: 0, hosts, rep: recipe });
    bySig.get(sig).demand += demand;
  });
  const logicals = [...bySig.values()];
  const logIndex = new Map(logicals.map((l, i) => [l, i]));
  const repToLogical = new Map(logicals.map(l => [l.rep, l]));

  // 2. Enumerate variants per host facility (subset + balancing rateDirection),
  //    aligning rateDirection to the variant's logicals.  Guarantee singletons.
  const facilities = new Set();
  logicals.forEach(l => l.hosts.forEach((_, fid) => facilities.add(fid)));
  const variants = [];
  facilities.forEach(fid => {
    const fac = facilityTypeById[fid];
    const reps = logicals.filter(l => l.hosts.has(fid)).map(l => l.rep);
    const demandOf = r => { const l = repToLogical.get(r); return l ? l.demand : 0; };
    enumerateVariants(reps, fac, demandOf).forEach(variant =>
      variants.push({
        facilityId: fid, power: fac.power ?? 0,
        logicals: variant.recipes.map(r => repToLogical.get(r)),
        rateDirection: variant.rateDirection,
      }));
  });
  logicals.forEach(l => {
    const hasSingleton = variants.some(v => v.logicals.length === 1 && v.logicals[0] === l);
    if (!hasSingleton) variants.push({ facilityId: l.rep.facilityId, power: facilityTypeById[l.rep.facilityId]?.power ?? 0, logicals: [l], rateDirection: [1] });
  });

  // 3. Build the MILP.  See _packModel for the solver options.  Objective is a
  //    single weighted "obj" = buildings +
  //    ε·power per building: integer building counts dominate (ε·max_power ≪ 1),
  //    power only breaks ties — same result as a lex buildings→power pass but in
  //    ONE solve instead of two (matters on every slider frame).
  const POW_TIEBREAK = 1e-4;
  const constraints = {};
  const variables = {};
  const generals = [];
  logicals.forEach((l, li) => { constraints[`dem_${li}`] = { equal: l.demand }; });
  variants.forEach((v, vi) => {
    const x = `x_${vi}`, u = `u_${vi}`, cap = `cap_${vi}`;
    generals.push(x);
    constraints[cap] = { max: 0 };                       // u_v − x_v ≤ 0
    variables[x] = { [cap]: -1, obj: 1 + POW_TIEBREAK * v.power };
    variables[u] = { [cap]: 1 };
    v.logicals.forEach((l, k) => { const li = logIndex.get(l); variables[u][`dem_${li}`] = (variables[u][`dem_${li}`] || 0) + v.rateDirection[k]; });
  });

  // 4. Solve: minimise buildings (power as tiebreak).  Under a time limit HiGHS
  //    returns its best integer incumbent, which for a packing model is found
  //    quickly — the remaining time would only prove optimality.
  const model = _packModel(constraints, variables, generals);
  let res = null;
  try {
    res = solveFn(model);
  } catch (e) { sink.warnings.push(`packMultiFormula: solver error: ${e}`); }

  // 5. Bail without emitting so the caller can fall back to the fast packer,
  //    which beats the old singleton-per-logical fallback in every case.
  if (!res || !res.feasible) {
    sink.warnings.push('packMultiFormula: MILP infeasible — used fast packer');
    return false;
  }

  // Debug: set window._DEBUG_PACK=true in the console, then re-solve, to dump
  // the per-recipe slot demands the packer received and the variants it chose.
  if (typeof window !== 'undefined' && window._DEBUG_PACK) {
    console.group('[pack debug] multi-formula');
    console.log('logical demands:', logicals.map(l => ({ recipe: l.rep.id, demand: +l.demand.toFixed(4), hosts: [...l.hosts.keys()] })));
    const chosen = [];
    variants.forEach((v, vi) => {
      const x = Math.round(res[`x_${vi}`] || 0), u = res[`u_${vi}`] || 0;
      if (x > 0 && u > 1e-9) chosen.push({ fac: v.facilityId, buildings: x, u: +u.toFixed(4), dir: v.rateDirection.map(d => +d.toFixed(3)), recipes: v.logicals.map(l => l.rep.id) });
    });
    console.log('chosen variants:', chosen);
    const perFac = {};
    chosen.forEach(c => { perFac[c.fac] = (perFac[c.fac] || 0) + c.buildings; });
    console.log('buildings per facility:', perFac);
    console.groupEnd();
  }

  // 6. Emit a bin per active variant.  Recipe l's active rate in variant v is
  //    rateDirection_v[l] · u_v (building-equivalents).
  variants.forEach((v, vi) => {
    const raw = res[`x_${vi}`];
    const bc = (typeof raw === 'number' && raw > 1e-6) ? Math.round(raw) : 0;
    if (bc <= 0) return;
    const u = res[`u_${vi}`] || 0;
    if (u < 1e-9) return;
    sink.emit(v.facilityId, v.logicals.map((l, k) => ({ logical: l, active: v.rateDirection[k] * u })), bc);
  });
  return true;
}

// Fast deterministic multi-formula packer.
//
// The exact variant MIP above is useful as a reference, but its subset search
// is exponential and its integer solve can consume seconds on reactor-heavy
// plans. This path keeps the useful behaviours (shared bins, twin facilities,
// building-count first and power second) with bounded work:
//   - compare demand-aligned, equal-layer and internally-balanced allocations;
//   - keep only a small beam of the best groups at each group size;
//   - allocate the best saving, subtract it, and repeat.
//
// As requested for this calculator, liquid input count is NOT constrained.
// `_fastPackingOption` checks cache slots, belt input and output ports only.
function _fastPackingOption(logicals, actives) {
  if (!logicals.length || logicals.length !== actives.length) return null;
  const maxActive = Math.max(...actives);
  if (!(maxActive > 1e-9)) return null;

  let commonHosts = null;
  logicals.forEach(logical => {
    const ids = new Set(logical.hosts.keys());
    commonHosts = commonHosts == null
      ? ids
      : new Set([...commonHosts].filter(fid => ids.has(fid)));
  });
  if (!commonHosts?.size) return null;

  const rateDirection = actives.map(value => value / maxActive);
  let best = null;
  [...commonHosts].sort().forEach(facilityId => {
    const facility = facilityTypeById[facilityId];
    if (!facility) return;
    const recipes = logicals.map(logical =>
      recipeById[logical.hosts.get(facilityId)] || logical.rep);
    const ports = _variantPortsAndSlots(recipes, rateDirection);
    // Same cap set as enumerateVariants: pipe-in capped, belt-in uncapped.
    const fits = ports.slots <= (facility.cacheSlots ?? 1)
      && ports.pipeIn <= (facility.pipeInPorts ?? Infinity)
      && ports.beltOut <= (facility.beltOutPorts ?? Infinity)
      && ports.pipeOut <= (facility.pipeOutPorts ?? Infinity);
    if (!fits) return;
    const buildingCount = _ceilDemand(maxActive);
    const option = {
      facilityId,
      buildingCount,
      powerCost: buildingCount * (facility.power || 0),
    };
    if (!best
      || option.buildingCount < best.buildingCount
      || (option.buildingCount === best.buildingCount && option.powerCost < best.powerCost)
      || (option.buildingCount === best.buildingCount && option.powerCost === best.powerCost
        && option.facilityId < best.facilityId)) best = option;
  });
  return best;
}

function _fastSingletonOption(logical, active) {
  const option = _fastPackingOption([logical], [active]);
  if (option) return option;
  // Defensive fallback for malformed recipe metadata: match the former exact
  // packer's singleton fallback rather than dropping facility usage.
  const facilityId = logical.rep.facilityId;
  const buildingCount = _ceilDemand(active);
  return {
    facilityId,
    buildingCount,
    powerCost: buildingCount * (facilityTypeById[facilityId]?.power || 0),
  };
}

function _compareFastCandidates(a, b) {
  if (a.buildingSaving !== b.buildingSaving)
    return b.buildingSaving - a.buildingSaving;
  if (Math.abs(a.powerSaving - b.powerSaving) > 1e-9)
    return b.powerSaving - a.powerSaving;
  if (Math.abs(a.allocatedTotal - b.allocatedTotal) > 1e-9)
    return b.allocatedTotal - a.allocatedTotal;
  if (a.logicals.length !== b.logicals.length)
    return b.logicals.length - a.logicals.length;
  const ak = a.logicals.map(l => l.rep.id).sort().join('|');
  const bk = b.logicals.map(l => l.rep.id).sort().join('|');
  return ak.localeCompare(bk);
}

function _fastCandidateForGroup(logicals, remaining) {
  if (logicals.length < 2) return null;
  const demands = logicals.map(logical => remaining.get(logical) || 0);
  if (demands.some(value => !(value > 1e-9))) return null;
  const patterns = [];
  const seen = new Set();
  const addPattern = values => {
    if (!values || values.some(value => !(value > 1e-9))) return;
    const key = values.map(value => value.toFixed(7)).join(',');
    if (seen.has(key)) return;
    seen.add(key);
    patterns.push(values);
  };

  // Cover each remaining demand in one shared stack when the ports fit.
  addPattern(demands.slice());

  // Equal layers are important for power: e.g. demands [3, 3.1] can run three
  // shared Expanded buildings and leave the 0.1 tail for a cheaper Reactor.
  const common = Math.min(...demands);
  addPattern(new Array(logicals.length).fill(common));
  const wholeCommon = Math.floor(common + 1e-9);
  if (wholeCommon >= 1 && wholeCommon < common - 1e-7)
    addPattern(new Array(logicals.length).fill(wholeCommon));

  // Balanced internal hand-offs reproduce the useful dense-chain cases from
  // the reference packer without enumerating all internal/external regimes.
  const reps = logicals.map(logical => logical.rep);
  const direction = _computeRateDirection(reps, _classifyInternal(reps));
  if (direction?.every(value => value > 1e-9)) {
    const scale = Math.min(...direction.map((value, i) => demands[i] / value));
    addPattern(direction.map(value => value * scale));
    const wholeScale = Math.floor(scale + 1e-9);
    if (wholeScale >= 1 && wholeScale < scale - 1e-7)
      addPattern(direction.map(value => value * wholeScale));
  }

  let best = null;
  patterns.forEach(actives => {
    const option = _fastPackingOption(logicals, actives);
    if (!option) return;
    let singletonBuildings = 0;
    let singletonPower = 0;
    logicals.forEach((logical, i) => {
      const singleton = _fastSingletonOption(logical, actives[i]);
      singletonBuildings += singleton.buildingCount;
      singletonPower += singleton.powerCost;
    });
    const candidate = {
      logicals,
      actives,
      option,
      buildingSaving: singletonBuildings - option.buildingCount,
      powerSaving: singletonPower - option.powerCost,
      allocatedTotal: actives.reduce((sum, value) => sum + value, 0),
    };
    if (candidate.buildingSaving < 0) return;
    if (candidate.buildingSaving === 0 && candidate.powerSaving <= 1e-9) return;
    if (!best || _compareFastCandidates(candidate, best) < 0) best = candidate;
  });
  return best;
}

function _enumerateFastPackingCandidates(activeLogicals, remaining) {
  const candidates = [];
  const BEAM_WIDTH = 96;
  const MAX_GROUP_SIZE = Math.min(8, activeLogicals.length);
  let frontier = activeLogicals.map((_, index) => ({ indices: [index], candidate: null }));

  for (let size = 2; size <= MAX_GROUP_SIZE && frontier.length; size++) {
    const nextByKey = new Map();
    frontier.forEach(entry => {
      const last = entry.indices[entry.indices.length - 1];
      for (let next = last + 1; next < activeLogicals.length; next++) {
        const indices = entry.indices.concat(next);
        const logicals = indices.map(index => activeLogicals[index]);
        const candidate = _fastCandidateForGroup(logicals, remaining);
        if (!candidate) continue;
        const key = indices.join(',');
        nextByKey.set(key, { indices, candidate });
        candidates.push(candidate);
      }
    });
    frontier = [...nextByKey.values()]
      .sort((a, b) => _compareFastCandidates(a.candidate, b.candidate))
      .slice(0, BEAM_WIDTH);
  }
  return candidates;
}

function packMultiFormulaFast(items, sink) {
  const twinPools = _buildTwinPools();
  const bySignature = new Map();
  items.forEach(({ recipe, demand }) => {
    const signature = _recipeSignature(recipe);
    const hosts = twinPools.get(signature) || new Map([[recipe.facilityId, recipe.id]]);
    if (!bySignature.has(signature))
      bySignature.set(signature, { demand: 0, hosts, rep: recipe });
    bySignature.get(signature).demand += demand;
  });

  const logicals = [...bySignature.values()]
    .filter(logical => logical.demand > 1e-9)
    .sort((a, b) => a.rep.id.localeCompare(b.rep.id));
  const remaining = new Map(logicals.map(logical => [logical, logical.demand]));
  const safetyLimit = logicals.length * 3 + 8;
  let iterations = 0;

  while (iterations++ < safetyLimit) {
    const active = logicals.filter(logical => (remaining.get(logical) || 0) > 1e-9);
    if (active.length < 2) break;
    const candidates = _enumerateFastPackingCandidates(active, remaining);
    if (!candidates.length) break;
    candidates.sort(_compareFastCandidates);
    const chosen = candidates[0];
    sink.emit(
      chosen.option.facilityId,
      chosen.logicals.map((logical, i) => ({ logical, active: chosen.actives[i] })),
      chosen.option.buildingCount,
    );
    chosen.logicals.forEach((logical, i) => {
      const next = Math.max(0, (remaining.get(logical) || 0) - chosen.actives[i]);
      remaining.set(logical, next < 1e-8 ? 0 : next);
    });
  }

  // Anything not profitably shareable is emitted as a singleton stack on its
  // lowest-power compatible twin.
  logicals.forEach(logical => {
    const active = remaining.get(logical) || 0;
    if (!(active > 1e-9)) return;
    const option = _fastSingletonOption(logical, active);
    sink.emit(option.facilityId, [{ logical, active }], option.buildingCount);
  });
  if (iterations >= safetyLimit)
    sink.warnings.push('packMultiFormulaFast: safety limit reached; remaining demand used singleton bins');
}

// packBins: Phase 3 entry point.  Resolves the LP's per-recipe slot demands
// into integer PHYSICAL buildings for every facility:
//   • single-formula (cacheSlots ≤ 1) — one recipe per building, ⌈demand⌉ each.
//   • multi-formula (the crucibles)   — bounded deterministic greedy packing,
//     co-locating recipes and choosing the Reactor/Expanded split.
//
// solveFn is injectable (defaults to the HiGHS adapter) so the combinatorial
// core is unit-testable without the WASM solver.
//
// `lite` remains in the signature for callers, but the bounded packer is cheap
// enough to run live so reactor counts no longer freeze or lag behind a drag.
//
// Returns:
//   facilityBuildings : Map<facilityId, number>          integer buildings
//   facilityLoad      : Map<facilityId, number>          slot-units (for cap bar)
//   facilitySegments  : Map<facilityId, [{itemId,contrib,rate,direction}]>
//                       bar segments (zero-output recipes show their input)
//   bins              : [{ facilityId, recipeIds[], buildingCount, active: Map }]
//   recipeAlloc       : Map<recipeId, binIndex[]>
//   warnings          : string[]
function packBins(recipeFacilityCounts, graph, solveFn = solveLP, lite = false, exactResult = null) {
  const facilityBuildings = new Map();
  const facilityLoad = new Map();
  const facilitySegments = new Map();
  const bins = [];
  const recipeAlloc = new Map();
  const warnings = [];

  const addBin = (facilityId, recipeIds, buildingCount, active) => {
    const bi = bins.length;
    bins.push({ facilityId, recipeIds: recipeIds.slice().sort(), buildingCount, active });
    recipeIds.forEach(id => {
      if (!recipeAlloc.has(id)) recipeAlloc.set(id, []);
      recipeAlloc.get(id).push(bi);
    });
    return bi;
  };
  const addBuildings = (fid, n) => facilityBuildings.set(fid, (facilityBuildings.get(fid) || 0) + n);
  const addLoad = (fid, amt) => facilityLoad.set(fid, (facilityLoad.get(fid) || 0) + amt);
  const addSeg = (fid, itemId, contrib, rate, direction = 'output') => {
    if (!facilitySegments.has(fid)) facilitySegments.set(fid, []);
    facilitySegments.get(fid).push({ itemId, contrib, rate, direction });
  };

  // sink.emit: record one variant/bin's contribution across all bookkeeping.
  // `logicalActives` is [{logical, active}] — each logical (a {rep,hosts} group)
  // mapped to this facility's own recipe id, with its active rate in
  // building-equivalents (rateDirection·u).
  const sink = {
    warnings,
    emit(fid, logicalActives, buildingCount) {
      addBuildings(fid, buildingCount);
      const recipeIds = [];
      const active = new Map();
      logicalActives.forEach(({ logical, active: a }) => {
        const rid = logical.hosts.get(fid) || logical.rep.id;
        recipeIds.push(rid);
        active.set(rid, a);
        addLoad(fid, a);
        const display = _recipeDisplayFlow(logical.rep, a);
        addSeg(fid, display.itemId, a, display.rate, display.direction);
      });
      addBin(fid, recipeIds, buildingCount, active);
    },
  };

  // Group active recipes (count > 0) by facility.
  const byFacility = new Map();
  recipeFacilityCounts.forEach((count, rid) => {
    if (!(count > 1e-9)) return;
    const r = (graph && graph.recipeNodes.get(rid)) || recipeById[rid];
    if (!r) return;
    // Forge layout mode: the array facility is virtual; buildPlanAggregates
    // adds the layout plan's physical forges instead.
    if (facilityTypeById[r.facilityId]?.virtual) return;
    if (!byFacility.has(r.facilityId)) byFacility.set(r.facilityId, []);
    byFacility.get(r.facilityId).push({ recipe: r, demand: count });
  });

  // Single-formula building count depends on the facility's time-share flag
  // (the repurposed `integerOnly` flag on its facilityLimit):
  //   • off (default) — one recipe per unit: Σ_r ⌈demand_r⌉ (dedicated buildings).
  //   • on            — time-sharing: ⌈Σ_r demand_r⌉ (one unit runs several
  //                     recipes by time-slicing, so a 9.84 + 2.16 split is 12
  //                     units, not 13).
  // Multi-formula facilities (crucibles) co-locate via the twin-aware packer
  // and ignore the flag.
  const timeShare = fid => {
    if (typeof facilityLimits === 'undefined') return false;
    const f = facilityLimits.find(x => x.gameFacilityId === fid);
    return !!(f && f.integerOnly);
  };
  const addSingleBin = (fid, recipe, demand) => {
    addLoad(fid, demand);
    const display = _recipeDisplayFlow(recipe, demand);
    addSeg(fid, display.itemId, demand, display.rate, display.direction);
  };
  const multiFormula = [];
  byFacility.forEach((list, fid) => {
    const cacheSlots = facilityTypeById[fid]?.cacheSlots ?? 1;
    if (cacheSlots > 1) { list.forEach(x => multiFormula.push(x)); return; }
    if (timeShare(fid)) {
      const total = list.reduce((s, x) => s + x.demand, 0);
      const b = _ceilDemand(total);
      addBuildings(fid, b);
      const active = new Map();
      list.forEach(({ recipe, demand }) => { addSingleBin(fid, recipe, demand); active.set(recipe.id, demand); });
      addBin(fid, list.map(x => x.recipe.id), b, active);
    } else {
      list.forEach(({ recipe, demand }) => {
        const b = _ceilDemand(demand);
        addBuildings(fid, b);
        addSingleBin(fid, recipe, demand);
        addBin(fid, [recipe.id], b, new Map([[recipe.id, demand]]));
      });
    }
  });
  // Multi-formula packing: exact MILP once the sliders settle, greedy while
  // dragging. Both produce the same item rates — the recipe demands are already
  // fixed by Phase 2 — so a drag stays live and exact on the numbers that
  // matter, and only the building/power split is refined on settle.
  //
  // `exactResult` lets the caller supply an already-solved MILP result (from
  // refineExactPackAsync, solved on the worker) so this call only emits bins and
  // never blocks. Without it, `lite` picks greedy vs. a synchronous exact solve.
  if (multiFormula.length) {
    const emitted = exactResult
      ? packMultiFormula(multiFormula, () => exactResult, sink)
      : (!lite && isHighsReady() && packMultiFormula(multiFormula, solveFn, sink));
    if (!emitted) packMultiFormulaFast(multiFormula, sink);
  }

  return {
    facilityBuildings, facilityLoad, facilitySegments, bins, recipeAlloc, warnings,
    multiFormula,
  };
}

// The packing MILP for an already-collected multi-formula recipe list, without
// solving it. Built by running the normal path with a capturing "solver" — the
// enumeration is under a millisecond, so rebuilding it is cheaper than
// restructuring packMultiFormula around a resumable model.
function packMultiFormulaModel(items) {
  if (!items?.length) return null;
  let captured = null;
  packMultiFormula(items, model => { captured = model; return null; }, { warnings: [], emit() {} });
  return captured;
}

// Solve the exact packing MILP on the worker and return a full packBins result.
// Nothing here touches the main thread except the (sub-millisecond) emit.
async function refineExactPackAsync(recipeFacilityCounts, graph, multiFormula) {
  const model = packMultiFormulaModel(multiFormula);
  if (!model) return null;
  const res = await solveLPAsync(model);
  if (!res?.feasible) return null;
  return packBins(recipeFacilityCounts, graph, solveLP, false, res);
}


/* ================================================================
   § 5c  CANONICAL PLAN AGGREGATES

   One pass produces every figure shown by the Resource & Facility Usage
   panel. Keeping flows, source pickups, packed buildings, and power in one
   object prevents the graphs from drifting apart. A drag frame calls the
   bounded packer exactly once, so Crucible placement remains live.

   `ceilMode=false` follows the beta calculator's theoretical view: a bin is
   the mean activity of the recipes sharing it. `ceilMode=true` uses the whole
   physical building count. Source pickups follow the same fractional/ceiled
   rule. Reactor/Expanded port-type limits are deliberately absent — this
   function consumes this project's unrestricted packBins output as-is.
================================================================ */

function buildPlanAggregates(
  recipeFacilityCounts,
  graph,
  recipePlacementCounts = null,
  options = {},
) {
  const {
    getScale = () => 1,
    ceilMode = false,
    lite = false,
    metastorageImport = null,
    batteries = [],
  } = options;
  const generated = {};
  const consumed = {};
  const imported = {};
  const rawUse = {};
  const scaledCounts = new Map();
  const add = (obj, key, value) => {
    if (!key || !(value > 1e-12)) return;
    obj[key] = (obj[key] || 0) + value;
  };

  recipeFacilityCounts?.forEach((fc, rid) => {
    if (!(fc > 1e-9)) return;
    const recipe = graph?.recipeNodes.get(rid) || recipeById?.[rid];
    if (!recipe) return;
    const scale = Number(getScale(recipe)) || 0;
    const active = fc * Math.max(0, scale);
    if (!(active > 1e-9)) return;
    scaledCounts.set(rid, active);
    (recipe.outputs || []).forEach(output => {
      add(generated, output.itemId, calcRate(output.amount, recipe.craftingTime) * active);
    });
    (recipe.inputs || []).forEach(input => {
      const rate = calcRate(input.amount, recipe.craftingTime) * active;
      add(consumed, input.itemId, rate);
      const node = graph?.itemNodes.get(input.itemId);
      if (forcedRawSet.has(input.itemId) || node?.isRawMaterial) add(rawUse, input.itemId, rate);
    });

    // Transmuter catalyst drain follows fractional activity, not placements:
    // a partially-loaded bank can be pulse-width modulated or batched down to
    // exactly the catalyst its load needs.
    const drain = sustainDrainForRecipe(recipe);
    if (drain) {
      const rate = drain.ratePerMinute * active;
      add(consumed, drain.itemId, rate);
      const node = graph?.itemNodes.get(drain.itemId);
      if (forcedRawSet.has(drain.itemId) || node?.isRawMaterial) add(rawUse, drain.itemId, rate);
    }
  });

  if (metastorageImport?.itemId && metastorageImport.ratePerMinute > 1e-9) {
    add(imported, metastorageImport.itemId, metastorageImport.ratePerMinute);
    add(generated, metastorageImport.itemId, metastorageImport.ratePerMinute);
  }

  let packed = {
    facilityBuildings: new Map(), facilityLoad: new Map(),
    facilitySegments: new Map(), bins: [], recipeAlloc: new Map(), warnings: [],
  };
  if (scaledCounts.size) {
    const started = performance.now();
    try {
      // Never solve the packing MILP inline — it costs over a second on a
      // settled plan and would freeze the UI on pointer-up. Render the greedy
      // pack immediately (same item rates, only the building/power split
      // differs), and use the exact result once refineExactPackAsync has landed
      // it on the worker. _exactPackCache is keyed on the demands it was solved
      // for, so a stale drag frame can never show another plan's bins.
      const key = _exactPackKey(scaledCounts);
      _lastPackScaledCounts = scaledCounts;
      packed = (!lite && _exactPackCache && _exactPackCache.key === key)
        ? _exactPackCache.packed
        : packBins(scaledCounts, graph, solveLP, true);
      _lastPackKey = key;
      // A plan with no multi-formula recipes has nothing to refine — the greedy
      // result is already exact, so don't schedule a pointless worker round-trip.
      _lastPackExact = packed === _exactPackCache?.packed
        || !packed.multiFormula?.length;
    } finally {
      _lastPackMs = performance.now() - started;
    }
  } else {
    _lastPackMs = 0;
    _lastPackScaledCounts = null;
    _lastPackKey = null;
    _lastPackExact = true;
  }

  const facilityLoad = new Map(packed.facilityLoad);
  const facilityPhysical = new Map(packed.facilityBuildings);
  const facilityEffective = new Map();
  const facilitySegments = new Map(packed.facilitySegments);
  const binsByFacility = new Map();
  const addMap = (map, key, value) => map.set(key, (map.get(key) || 0) + value);

  for (const bin of packed.bins) {
    if (!binsByFacility.has(bin.facilityId)) binsByFacility.set(bin.facilityId, []);
    binsByFacility.get(bin.facilityId).push(bin);
    const activities = bin.active instanceof Map ? [...bin.active.values()] : [];
    const recipeCount = Math.max(1, activities.length || bin.recipeIds?.length || 1);
    const activitySum = activities.length
      ? activities.reduce((sum, value) => sum + value, 0)
      : bin.buildingCount;
    const effective = ceilMode ? bin.buildingCount : activitySum / recipeCount;
    addMap(facilityEffective, bin.facilityId, effective);
  }

  // Forge layout mode: the physical forges come from the layout plan (whole
  // copies), not from the forge products' load. One bin per forge type, its
  // segments the products made, split by output.
  const forgePlan = forgeLayoutModeOn() ? _lastForgePlan : null;
  if (forgePlan) {
    const forgeRows = [...scaledCounts.entries()]
      .map(([rid, active]) => ({ rid, active, recipe: graph?.recipeNodes.get(rid) || recipeById?.[rid] }))
      .filter(x => x.recipe && facilityTypeById[x.recipe.facilityId]?.virtual);
    const totalItems = forgeRows.reduce((s, x) => s + calcRate(x.recipe.outputs[0].amount, x.recipe.craftingTime) * x.active, 0);
    ['bipolar', 'single'].forEach(kind => {
      const fid = forgePlan.facilities[kind];
      const physical = forgePlan.forges[kind];
      if (!fid || !physical) return;
      const duty = forgePlan.dutyForges[kind];
      addMap(facilityPhysical, fid, physical);
      addMap(facilityLoad, fid, duty);
      addMap(facilityEffective, fid, ceilMode ? physical : duty);
      const share = (forgePlan.forges.bipolar + forgePlan.forges.single) > 0
        ? physical / (forgePlan.forges.bipolar + forgePlan.forges.single) : 0;
      const segs = [];
      const active = new Map();
      forgeRows.forEach(x => {
        const items = calcRate(x.recipe.outputs[0].amount, x.recipe.craftingTime) * x.active;
        const contrib = totalItems > 0 ? physical * items / totalItems : 0;
        segs.push({ itemId: x.recipe.outputs[0].itemId, contrib, rate: items * share, direction: 'output' });
        active.set(x.rid, contrib);
      });
      facilitySegments.set(fid, [...(facilitySegments.get(fid) || []), ...segs]);
      if (!binsByFacility.has(fid)) binsByFacility.set(fid, []);
      binsByFacility.get(fid).push({ facilityId: fid, recipeIds: forgeRows.map(x => x.rid), buildingCount: physical, active });
    });
  }

  const rawSources = window.RECIPES_DB?.rawMaterialSources || DEFAULT_RAW_MATERIAL_SOURCES;
  Object.entries(rawUse).forEach(([itemId, demand]) => {
    const source = rawSources[itemId];
    if (!source || !(source.ratePerMinute > 0) || !(demand > 1e-9)) return;
    const fid = source.facilityId;
    const fractional = demand / source.ratePerMinute;
    const physical = Math.ceil(fractional - 1e-9);
    const effective = ceilMode ? physical : fractional;
    addMap(facilityLoad, fid, fractional);
    addMap(facilityPhysical, fid, physical);
    addMap(facilityEffective, fid, effective);
    if (!facilitySegments.has(fid)) facilitySegments.set(fid, []);
    facilitySegments.get(fid).push({
      itemId, contrib: fractional, rate: demand, direction: 'source',
    });
  });

  // Existing battery rows are actual Thermal Bank fuel rates. Count their
  // banks and sustained generation using the same constants as the beta.
  const powerFuels = window.RECIPES_DB?.powerFuels || DEFAULT_POWER_FUELS;
  let totalPowerGeneration = 0;
  batteries.forEach(entry => {
    const fuel = powerFuels[entry.matId];
    const rate = Math.max(0, Number(entry.rate) || 0);
    if (!fuel || !(rate > 1e-9) || !(fuel.fuelPerMinutePerBank > 0)) return;
    const banks = rate / fuel.fuelPerMinutePerBank;
    const physical = Math.ceil(banks - 1e-9);
    addMap(facilityLoad, 'power_station_1', banks);
    addMap(facilityPhysical, 'power_station_1', physical);
    addMap(facilityEffective, 'power_station_1', ceilMode ? physical : banks);
    if (!facilitySegments.has('power_station_1')) facilitySegments.set('power_station_1', []);
    facilitySegments.get('power_station_1').push({
      itemId: entry.matId, contrib: banks, rate, direction: 'power',
    });
    totalPowerGeneration += banks * fuel.powerGeneration;
  });

  let totalFacilities = 0;
  let totalPowerConsumption = 0;
  facilityEffective.forEach((count, fid) => {
    totalFacilities += count;
    totalPowerConsumption += count * (facilityTypeById?.[fid]?.power || 0);
  });

  const resourceFlows = {};
  const resourceIds = new Set([
    ...Object.keys(generated), ...Object.keys(consumed), ...Object.keys(imported),
  ]);
  resourceIds.forEach(itemId => {
    const production = generated[itemId] || 0;
    const consumption = consumed[itemId] || 0;
    const importRate = imported[itemId] || 0;
    resourceFlows[itemId] = {
      generated: production,
      localGenerated: Math.max(0, production - importRate),
      consumed: consumption,
      imported: importRate,
      net: production - consumption,
      raw: rawUse[itemId] || 0,
    };
  });

  return {
    scaledCounts,
    rawUse,
    resourceFlows,
    facilityLoad,
    facilityPhysical,
    facilityEffective,
    facilitySegments,
    binsByFacility,
    packed,
    totalFacilities,
    totalPowerConsumption,
    totalPowerGeneration,
    netPower: totalPowerGeneration - totalPowerConsumption,
    metastorageImport,
  };
}


/* ═══════════════════════════════════════════════
   § 6  SOLVER STATE

   Variables shared between runSolver, computeSummary (in
   endfield_calculator.js), and the usage-bar renderer.
═══════════════════════════════════════════════ */

// Last solved graph and facility counts — stored so computeSummary can
// render usage bars without re-solving (used on every slider drag).
let _lastGraph = null;
let _lastFacilityCounts = null;
let _lastPlacementCounts = null; // whole placements for gas sustain recipes
let _lastSolvedRates = null; // production rates at the time of the last LP solve
let _lastPackMs = 0;         // wall time of the most recent packBins call (for the log)
let _lastPlanAggregates = null; // shared resource/facility/power render model
let _lastMetastorageImport = null; // winning settled/drag import and actual rate
let _lastMetastorageItem = null;   // candidate reused on the drag fast path
let _lastMetastorageMs = 0;
// Exact-packer tuning, read by packMultiFormula on the settled path.
//
// The MILP is the reference implementation's model (integer buildings, lex
// buildings→power) and normally solves in milliseconds on plans this size. The
// time limit is a guard against a pathological instance, not an expected cost:
// it runs synchronously on the main thread, so a long solve would freeze the
// UI. HiGHS returns its best integer incumbent when the limit trips, which for
// a packing model is already good — the remaining time only proves optimality.
// With the port caps matching the reference (pipe-in capped, belt-in not) the
// MILP terminates with a proven optimum in ~0.9 s on the reference plan, so the
// time limit is a guard against a pathological instance rather than an expected
// cost — it runs synchronously on the main thread, where a long solve would
// freeze the UI. HiGHS returns its best incumbent if the limit ever trips.
//
// Keep the gap at 0: it terminates anyway, and a non-zero gap only accepts a
// worse early incumbent (1e-3 returns 11 Expanded + 4 Reactor instead of 10+5).
let _packTimeLimit = 2;   // seconds
let _packMipGap = 0;

// Exact-pack handoff. buildPlanAggregates renders the greedy pack synchronously
// and publishes the demands it packed; runSolver then solves the exact MILP on
// the worker and stores it here, keyed by those demands, before re-rendering.
let _lastPackScaledCounts = null;
let _lastPackKey = null;
let _lastPackExact = true;
let _exactPackCache = null;   // { key, packed }

function _exactPackKey(scaledCounts) {
  const parts = [];
  scaledCounts.forEach((v, rid) => parts.push(rid + ':' + v.toFixed(6)));
  return parts.sort().join('|');
}
// True while a solve is an in-place slider drag; passed through aggregate
// options for compatibility and diagnostics.
let _solverDragging = false;

// Latest-only adaptive drag scheduler state. RAF aligns visible updates with a
// paint; the timer keeps synchronous fallback work from consuming every frame.
let _solverRafId = null;
let _solverThrottleTimer = null;
let _pendingInteractiveSolve = null;
let _lastInteractiveSolveStart = 0;
let _lastInteractiveSolveMs = 60;
let _solverRunGeneration = 0;
let _interactiveSolveActive = false;
const _solverPerformanceSamples = [];

function getSolverPerformanceSnapshot() {
  const samples = _solverPerformanceSamples.map(sample => ({ ...sample }));
  const average = key => samples.length
    ? samples.reduce((sum, sample) => sum + (Number(sample[key]) || 0), 0) / samples.length
    : 0;
  return {
    count: samples.length,
    latest: samples.at(-1) || null,
    averages: {
      totalMs: average('totalMs'),
      workerRoundTripMs: average('workerRoundTripMs'),
      packMs: average('packMs'),
      summaryMs: average('summaryMs'),
      usageMs: average('usageMs'),
    },
    samples,
  };
}
window.getSolverPerformanceSnapshot = getSolverPerformanceSnapshot;

// performance.now() of the most recent slider input that triggered a solve.
// Used to compute end-to-end input→render lag in the timing log.
let _lastInputT = 0;

function _metastorageConfig() {
  return window.RECIPES_DB?.metastorage || DEFAULT_METASTORAGE;
}

function _metastorageEnabled() {
  return typeof autoMetaTransfer !== 'undefined' && !!autoMetaTransfer;
}

// Same relevance screen as beta: only balanced graph items that are consumed
// or targeted can improve the plan. Raw/manual source items are excluded.
function _metastorageCandidates(graph, productionSet) {
  const costs = _metastorageConfig()?.itemCosts || {};
  return Object.keys(costs).filter(itemId => {
    const node = graph.itemNodes.get(itemId);
    if (!node || node.isRawMaterial || forcedRawSet.has(itemId)) return false;
    return productionSet.has(itemId) || (graph.itemConsumedBy.get(itemId)?.size || 0) > 0;
  }).sort();
}

function _installMetastorageVariable(
  itemId,
  variables,
  constraints,
  effectivePriceByItem,
) {
  delete variables.meta_import;
  if (!itemId) return null;
  const cfg = _metastorageConfig();
  const cost = Number(cfg?.itemCosts?.[itemId]);
  const budget = Number(cfg?.ttvCapPerCycle) / (Number(cfg?.cycleSeconds) / 60);
  const balance = `bal_${itemId}`;
  if (!(cost > 0) || !(budget > 0) || !constraints[balance]) return null;
  constraints.meta_ttv = { max: budget };
  const effectivePrice = effectivePriceByItem.get(itemId) || 0;
  variables.meta_import = {
    [balance]: 1,
    meta_ttv: cost,
    value: effectivePrice,
    facc: 0,
    power: 0,
    profit: effectivePrice,
  };
  const upper = `ub_net_${itemId}`;
  if (constraints[upper]) variables.meta_import[upper] = 1;
  // A sold product's import earns through its sales (_addOutpostBlock).
  const sold = `sold_${itemId}`;
  if (constraints[sold]) variables.meta_import[sold] = 1;
  return { itemId, cost, budget, cycleSeconds: Number(cfg.cycleSeconds) || 3600 };
}

function _metastorageSolveMetrics(result, variables, recipeList, meta) {
  let rawCost = 0;
  let buildings = 0;
  let power = 0;
  const rawDemand = {};
  const addRaw = (itemId, rate) => { rawDemand[itemId] = (rawDemand[itemId] || 0) + rate; };
  Object.entries(variables).forEach(([name, coefs]) => {
    const amount = Number(result?.[name]) || 0;
    buildings += (coefs.facc || 0) * amount;
    power += (coefs.power || 0) * amount;
  });
  recipeList.forEach((recipe, ri) => {
    const active = Number(result?.[`x_${ri}`]) || 0;
    (recipe.inputs || []).forEach(input => {
      if (!forcedRawSet.has(input.itemId)) return;
      const rate = calcRate(input.amount, recipe.craftingTime) * active;
      addRaw(input.itemId, rate);
      // Match beta raw-cost ordering: effectively unlimited pump liquids do
      // not make an otherwise better recipe lose the tie-break.
      if (input.itemId === 'item_liquid_water' || input.itemId === 'item_liquid_acid') return;
      rawCost += rate;
    });
    const drain = sustainDrainForRecipe(recipe, true);
    if (drain && forcedRawSet.has(drain.itemId)) {
      const rate = drain.ratePerMinute * active;
      addRaw(drain.itemId, rate);
      if (drain.itemId !== 'item_liquid_water' && drain.itemId !== 'item_liquid_acid')
        rawCost += rate;
    }
  });
  const sources = window.RECIPES_DB?.rawMaterialSources || DEFAULT_RAW_MATERIAL_SOURCES;
  Object.entries(rawDemand).forEach(([itemId, rate]) => {
    const cfg = sources[itemId];
    const facility = cfg ? facilityTypeById?.[cfg.facilityId] : null;
    if (cfg?.ratePerMinute > 0 && facility)
      power += rate / cfg.ratePerMinute * (facility.power || 0);
  });
  return {
    objective: Number(result?.result) || 0,
    rawCost,
    buildings,
    power,
    ttv: meta ? (Number(result?.meta_import) || 0) * meta.cost : 0,
  };
}

function _isBetterMetastorageSolve(candidate, incumbent, opType) {
  const primaryDiff = candidate.objective - incumbent.objective;
  const primaryTol = 1e-7 * Math.max(1, Math.abs(candidate.objective), Math.abs(incumbent.objective));
  if (Math.abs(primaryDiff) > primaryTol)
    return opType === 'max' ? primaryDiff > 0 : primaryDiff < 0;
  for (const key of ['rawCost', 'buildings', 'power', 'ttv']) {
    const diff = candidate[key] - incumbent[key];
    if (Math.abs(diff) > 1e-7 * Math.max(1, Math.abs(candidate[key]), Math.abs(incumbent[key])))
      return diff < 0;
  }
  return false;
}

// runSolverThrottled: coalesce slider input and adapt solve cadence to the last
// solve duration. Called with inPlace=true to avoid a full production rebuild.
// Cancel queued/stale work immediately when a control changes. A Meta scan
// checks the generation after every yielded candidate and exits without
// applying stale results.
function cancelScheduledSolverWork() {
  _solverRunGeneration++;
  _pendingInteractiveSolve = null;
  if (_solverRafId) cancelAnimationFrame(_solverRafId);
  if (_solverThrottleTimer) clearTimeout(_solverThrottleTimer);
  _solverRafId = null;
  _solverThrottleTimer = null;
}

function _scheduleInteractiveSolve() {
  if (_interactiveSolveActive || _solverRafId || _solverThrottleTimer || !_pendingInteractiveSolve) return;
  // The worker keeps HiGHS off the UI thread, so update near animation speed
  // without ever queueing stale solves. The latest pending pointer position is
  // picked up as soon as the preceding solve finishes.
  const startGap = Math.min(180, Math.max(65, _lastInteractiveSolveMs * 1.35));
  const wait = Math.max(0, _lastInteractiveSolveStart + startGap - performance.now());
  if (wait > 1) {
    _solverThrottleTimer = setTimeout(() => {
      _solverThrottleTimer = null;
      _scheduleInteractiveSolve();
    }, wait);
    return;
  }
  _solverRafId = requestAnimationFrame(async () => {
    _solverRafId = null;
    const request = _pendingInteractiveSolve;
    _pendingInteractiveSolve = null;
    if (!request) return;
    const started = performance.now();
    _lastInteractiveSolveStart = started;
    _interactiveSolveActive = true;
    try {
      await runSolver(request.inPlace, request.pinAll);
      _lastInteractiveSolveMs = Math.max(1, performance.now() - started);
    } finally {
      _interactiveSolveActive = false;
      _scheduleInteractiveSolve();
    }
  });
}

// Repeated input replaces the pending request; it never queues a row of
// obsolete LP solves behind the pointer.
function runSolverThrottled(inPlace, pinAll = false) {
  _pendingInteractiveSolve = { inPlace, pinAll };
  _scheduleInteractiveSolve();
}

// _dragging: set during active slider drag.  Reserved for future use;
// currently no-op but keeps the flag available for optimisations.
let _dragging = false;


/* ═══════════════════════════════════════════════
   § 7  SOLVER CORE

   logS           — append a timestamped message to the solver log box.
   updateSlidersInPlace — refresh slider values from p.rate without
                    rebuilding the production list DOM.
   runSolver      — the single global LP.

   runSolver phases (matching the SOLVER_PIPELINE.md diagram):
     Phase 1 — Build bipartite graph (DFS + augment + cycle repair)
     Phase 2 — Construct LP model (balance, raw caps, facility caps,
                ub_net bounds, profit objective, surplus penalty)
     Phase 3 — Solve via HiGHS
     Phase 4 — Extract recipeFacilityCounts from x_ri values
     Phase 5 — Sanity check cap violations
     Phase 6 — Apply: snap residuals, write p.rate, render
═══════════════════════════════════════════════ */

// logS: append a line to the solver log, a fixed-height box at the foot of
// the sidebar. type: 'ok' | 'err' | 'warn' | '' (plain). `detail` is the
// hover text, for numbers that matter to us more than to players (timings).
// A solve marks the box for reset rather than clearing it, so the last run's
// lines stay until the new run has something to say: no blank flash.
function logS(msg, type = '', detail = '') {
  const box = document.getElementById('solver-log');
  if (!box) return;
  if (box.dataset.reset) { box.textContent = ''; delete box.dataset.reset; }
  const d = document.createElement('div');
  d.className = 'log-line' + (type ? ' log-' + type : '');
  if (detail) d.title = detail;
  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const text = document.createElement('span');
  text.className = 'log-msg';
  text.textContent = msg;
  d.append(time, text);
  box.appendChild(d); box.scrollTop = box.scrollHeight;
}

// The warning beside Auto-solve: a failed solve otherwise only shows in the
// log at the sidebar's foot, out of sight. Shown while Auto-solve is on.
// level: 'err' (no plan: infeasible, over a limit, solver error) or 'warn'
// (a plan, but short of what was asked).
let _solveProblem = null;
function setSolveProblem(msg, level = 'err') {
  _solveProblem = msg ? { msg, level } : null;
  renderSolveProblem();
}
function renderSolveProblem() {
  const el = document.getElementById('solve-warn');
  if (!el) return;
  const on = !!_solveProblem && document.getElementById('auto-solve-toggle')?.checked !== false;
  el.hidden = !on;
  el.classList.toggle('is-warn', on && _solveProblem.level === 'warn');
  el.title = on ? `${_solveProblem.msg} Click to see the solver log.` : '';
}
function showSolverLog() {
  const box = document.getElementById('solver-log');
  if (!box) return;
  box.scrollIntoView({ block: 'end', behavior: 'smooth' });
  const line = box.querySelector('.log-err, .log-warn');
  if (line) box.scrollTop = line.offsetTop - box.offsetTop - 4;
  box.classList.remove('log-flash'); void box.offsetWidth; box.classList.add('log-flash');
}

// updateSlidersInPlace: rewrite slider + display values from p.rate without
// rebuilding the full production-list DOM.  Called by runSolver(inPlace=true)
// during continuous slider drag so that non-fixed items reflect the LP result
// while the dragged item's slider stays under pointer control.
// Reads p.rate directly (not computeNetRatesFromFlow) so values always match
// the Phase 6 snapped result.
function updateSlidersInPlace() {
  const productionById = new Map(production.map(entry => [entry.id, entry]));
  document.querySelectorAll('.prod-item-row').forEach(row => {
    const p = productionById.get(row.dataset.prodId); if (!p) return;
    if (isFixed(p)) return; // fixed items own their own slider; leave it alone
    const net = Math.max(0, p.rate || 0);
    const slider = row.querySelector('.prod-slider');
    const display = row.querySelector('.prod-rate-display');
    if (slider) { slider.value = net.toFixed(6); setSliderFill(slider); }
    if (display) display.value = net.toFixed(3);
  });
}

// runSolver: single global LP — one variable per recipe, one balance
// constraint per non-raw item.  No SCC detection; the LP handles cycles
// implicitly.  No free-disposal special cases; every item gets the same
// net_production >= 0 constraint.
//
// inPlace=true:  update sliders in-place (called during slider drag via
//                runSolverThrottled); avoids full DOM rebuild.
// inPlace=false: full renderProducts() rebuild (called after state changes).
async function runSolver(inPlace = false, pinAll = false) {
  const solveGeneration = ++_solverRunGeneration;
  const _t0 = performance.now();
  const box = document.getElementById('solver-log');
  if (box) box.dataset.reset = '1';
  if (!production.length) { logS('Add a production target to start.'); setSolveProblem(null); return; }
  if (!isHighsReady()) { _pendingSolve = { inPlace, pinAll }; return; }
  // Forge recipes follow the forge-efficiency setting (endfield_calculator.js);
  // bring them up to date before any graph is built from them.
  if (typeof syncForgeEfficiency === 'function') syncForgeEfficiency();
  // Likewise the Forge of the Sky recipes, for "Treat Xiranite from Forge as raw resource".
  if (typeof syncXiraniteAsRaw === 'function') syncXiraniteAsRaw();

  // ─── Phase 1: Build graph ────────────────────────────────────────────
  // Collect all production item IDs (deduped) and any user recipe overrides,
  // then build the bipartite graph via DFS + augmentation + cycle repair.
  const allIds = [...new Set(production.map(p => p.id))];
  const recipeOverrides = productionRecipeOverrides();
  const graph = getCachedBipartiteGraph(allIds, recipeOverrides);
  if (!graph.recipeNodes.size) {
    const msg = 'No enabled recipe makes these targets.';
    logS(msg, 'err'); setSolveProblem(msg); return;
  }
  const graphIndex = getGraphModelIndex(graph);
  const _t1 = performance.now();

  // ─── Phase 1b: Pinned items ──────────────────────────────────────────
  // Fixed items (locked or tempPinnedId) produce at a user-set rate.
  // They get an equal: constraint instead of min: 0.
  // Exception: a fixed item at rate ≈ 0 is excluded from pinnedIds so the
  // LP treats it as free — locking/dragging to exactly 0 is almost always
  // unintentional and a equal: 0 equality just wastes a LP slot.
  // If the rate exceeds the computed maxRate (e.g. due to step rounding),
  // cap the equality target at maxRate so the LP stays feasible.
  // trulyFixedIds: user-locked items → get equal: constraints (unchanged).
  // pinnedIds: also includes all >0 items when pinAll=true → get equal: constraints.
  // trulyFixedIds always carries into pinAll so locked-at-0 items keep equal:0
  // and don't get produced as free co-products during the read-only solve.
  const trulyFixedIds = new Set(production.filter(isFixed).map(p => p.id));
  const pinnedIds = pinAll
    ? new Set([...production.filter(p => (p.rate || 0) > 1e-9).map(p => p.id), ...trulyFixedIds])
    : trulyFixedIds;
  const pinnedRates = new Map(production.filter(p => pinnedIds.has(p.id)).map(p => {
    const rawRate = Math.max(0, p.rate || 0);
    const mx = p.maxRate;
    return [p.id, (mx && isFinite(mx) && rawRate > mx) ? mx : rawRate];
  }));

  const productionSet = new Set(production.map(p => p.id));

  // ─── Phase 1c: singleMaxRate ───────────────────────────────────────────
  // Pre-compute per-item maximum rates via mini-LPs for every priced graph
  // item.  These become ub_net_X constraints in Phase 2 that prevent the LP
  // becoming Unbounded when self-sustaining cycles (e.g. the moss/seed loop)
  // exist without any raw or facility caps.
  //
  // _singleMaxDirty is set by invalidateMaxCache() and cleared here after a
  // full rebuild.  During drag, the flag stays false, so this block is skipped
  // entirely — single=0.0ms in the timing log confirms the fast path.
  if (_singleMaxDirty) {
    _singleMaxMap = {};
    const todo = [];
    for (const [iid, info] of graph.itemNodes) {
      if (info.isRawMaterial) continue;
      if (!productionSet.has(iid)) continue;
      const ck = _maxCacheKey(iid);
      if (_maxCache.has(ck)) {
        _singleMaxMap[iid] = _maxCache.get(ck);
        continue;
      }
      todo.push([iid, ck]);
    }
    // Side by side, one item per LP worker. Each item checks the generation
    // before it starts, so a newer solve stops the batch at the next item
    // instead of queueing behind all of them.
    const values = await _mapLimit(todo, LP_POOL_SIZE, ([iid]) =>
      solveGeneration === _solverRunGeneration ? solveItemMaxAsync(iid, graph) : null);
    if (solveGeneration !== _solverRunGeneration) return;
    todo.forEach(([iid, ck], i) => {
      const v = values[i];
      const final = (typeof v === 'number' && isFinite(v) && v >= 0) ? v : 1e6;
      _singleMaxMap[iid] = final;
      _maxCache.set(ck, final);
    });
    production.forEach(p => {
      const max = _singleMaxMap[p.id];
      if (!(typeof max === 'number' && isFinite(max) && max >= 0)) return;
      p.maxRate = max;
      // The exact ceiling: cut the row to it, or let a pin back up to what it
      // was set to, and solve with whichever rate that leaves.
      holdRateToMax(p);
      if (pinnedRates.has(p.id)) pinnedRates.set(p.id, Math.min(Math.max(0, p.rate || 0), max));
    });
    _singleMaxDirty = false;
  }
  const singleMaxRate = _singleMaxMap;
  const _t2 = performance.now();

  // ─── Phase 2: Build LP ───────────────────────────────────────────────
  // One variable x_ri per recipe (facility count, ≥ 0 by default in CPLEX LP).
  const {
    recipeList,
    netTermsByItem,
    inputTermsByItem,
    drainTermsByItem,
    itemsConsumed,
  } = graphIndex;
  const constraints = {};
  const variables = {};
  const generals = []; // x_ri names to declare as integers (MIP); populated by integerOnly facilities
  recipeList.forEach((_, ri) => { variables[`x_${ri}`] = {}; });

  // Balance constraints: net_production(item) >= 0 for every non-raw item.
  // Pinned items use equality at their locked rate so the LP honours them.
  // The net production of item X for recipe r is:
  //   output_rate(r, X) − input_rate(r, X)    [per facility per minute]
  graph.itemNodes.forEach((info, iid) => {
    if (info.isRawMaterial) return;
    const cName = `bal_${iid}`;
    const terms = netTermsByItem.get(iid) || [];
    terms.forEach(([ri, coefficient]) => {
      variables[`x_${ri}`][cName] = coefficient;
    });
    if (!terms.length) return;
    constraints[cName] = pinnedIds.has(iid)
      ? { equal: pinnedRates.get(iid) || 0 }
      : _forcedDisposalBalance(iid, graph) || { min: 0 };
  });

  // Depot stockpiles are added for pinAll solves too: they add supply rather
  // than restrict it, so leaving them out would make a plan that legitimately
  // draws on the depot look infeasible.
  _addDepotSupply(constraints, variables);

  // Raw material caps and facility caps are skipped for pinAll solves —
  // we only want facility counts for the given rates; limits would cause
  // infeasibility when resources are fully saturated.
  if (!pinAll) {
    // Raw material caps: Σ consumption across all recipes <= user-set cap.
    rawLimits.forEach(rl => {
      const cName = `raw_${rl.matId}`;
      constraints[cName] = { max: rl.cap };
      (inputTermsByItem.get(rl.matId) || []).forEach(([ri, coefficient]) => {
        variables[`x_${ri}`][cName] = (variables[`x_${ri}`][cName] || 0) + coefficient;
      });
    });

    // Facility caps.  For most facilities the cap limits Σ slot-equivalents
    // (Σ x_ri ≤ cap).  For DEDICATED single-formula facilities (not time-shared)
    // the cap instead limits whole BUILDINGS via integer b_ri ≥ x_ri with
    // Σ b_ri ≤ cap (production x_ri stays continuous).  Shared with the per-item
    // max-rate mini-LP so the slider max reflects the same model.  See
    // _addFacilityCaps.
  }

  // Gas sustain is part of every solve, including pinAll: those solves still
  // need the catalyst chain and environment facilities required by the pinned
  // rates. Raw coefficients attach when raw-cap rows exist; facility caps reuse
  // the returned whole-building placement variables.
  const gasPlacementVars = _addGasSustainConstraints(constraints, variables, generals, recipeList);
  let cappedFacilityUsageVars = new Map();
  if (!pinAll) {
    cappedFacilityUsageVars = _addFacilityCaps(
      constraints, variables, generals, recipeList, gasPlacementVars,
    );
    _addSourceFacilityCaps(constraints, variables, recipeList, gasPlacementVars);
  }
  // Forge layouts are part of every solve, pinAll included: they are what
  // converts and fuels the forge products. Space and facility caps are left
  // out of pinAll like the other caps.
  _lastForgeBlock = _addForgeLayoutBlock(constraints, variables, generals, recipeList, { pinAll });

  // Upper bounds on net production for every priced graph item.
  // Without these, a self-sustaining cycle (no raw/facility cap) makes the
  // profit objective unbounded.  singleMaxRate[X] is the tightest bound from
  // mini-LP or facility ceiling; mx === undefined/null/Infinity means no
  // meaningful bound so we skip the constraint entirely.
  // Note: mx=0 IS a valid bound (facility cap=0) and must NOT be skipped.
  // Skipped entirely for pinAll: all non-zero items already have equal: constraints.
  graph.itemNodes.forEach((info, iid) => {
    if (pinAll) return;
    if (info.isRawMaterial) return;
    if (pinnedIds.has(iid)) return; // pinned items are already equality-constrained
    const mx = singleMaxRate[iid];
    if (mx === undefined || mx === null || !isFinite(mx)) return;
    const cName = `ub_net_${iid}`;
    const terms = netTermsByItem.get(iid) || [];
    let hasCoef = terms.length > 0;
    terms.forEach(([ri, coefficient]) => {
      variables[`x_${ri}`][cName] = coefficient;
    });
    (drainTermsByItem.get(iid) || []).forEach(([ri, rate]) => {
      variables[`x_${ri}`][cName] = (variables[`x_${ri}`][cName] || 0) - rate;
      hasCoef = true;
    });
    if (hasCoef) constraints[cName] = { max: mx };
  });

  // Value objective: Σ price(item) × net_production(item) over production targets only.
  // Intermediate items are not sold even if a price is set for them.
  // Pinned items contribute a constant (price × pinnedRate) — omitting them
  // from the objective coefficients is safe because argmax is unaffected by
  // constants.  This "value" form is lex-pass 1 (maximise); buildings and power
  // are minimised in later passes rather than blended in as penalties here.
  const TARGET_WEIGHT = getSolverWeight('target');
  // Stand-in price for targets when the list carries no revenue at all. Only
  // has to dwarf the summed machine/power penalty of a whole plan (order 10^2
  // for the largest builds), so 10^6 leaves four orders of headroom while
  // staying well under priority mode's 10^9 big-M and its conditioning cost.
  const DEGENERATE_TARGET_WEIGHT = 1e6;
  // When "Prioritize Unsellable" is on, assign exponentially decreasing weights to
  // zero-price production targets in pane order so each dominates all lower-ranked
  // targets and profit (1e9 >> max_profit; ratio 1000 >> max_rate per item).
  // These big-M weights are incompatible with the lex value-preservation slack,
  // so priority mode keeps the original single-pass weighted objective below.
  const usePriority = !pinAll && typeof prioritizeUnsellableOn === 'function' && prioritizeUnsellableOn();
  const priorityWeightMap = new Map();
  if (usePriority) {
    let rank = 0;
    production.forEach(p => {
      if (priceOf(p.id) <= 0 && productionSet.has(p.id) && !pinnedIds.has(p.id)) {
        priorityWeightMap.set(p.id, 1e9 / Math.pow(1000, rank++));
      }
    });
  }
  // Degenerate objective: nothing in the list has a price, so there is no
  // revenue for output to be traded against. The machine/power terms exist only
  // to break ties between equally profitable plans, but with no revenue present
  // they become the entire objective and start deciding the answer — a target
  // stops short of its maximum because the last sliver of output costs more in
  // penalty than TARGET_WEIGHT pays. Whether it stops is then a property of a
  // hand-tuned constant rather than of the game.
  //
  // Raising `target` or lowering `machine`/`power` globally would only move the
  // threshold: a big enough step (33 machines at once, in the case this was
  // found on) defeats any fixed pair, and both distort lists that DO have
  // priced items. So the weight is lifted only in the case where nothing is
  // being traded off — every target keeps an equal weight, preserving their
  // relative balance, at a level the penalties cannot outweigh. Mixed lists are
  // untouched: there the trade-off is real and the penalties should have a say.
  const noPricedTarget = !production.some(p => priceOf(p.id) > 0);
  const targetWeight = (noPricedTarget && TARGET_WEIGHT > 0)
    ? DEGENERATE_TARGET_WEIGHT
    : TARGET_WEIGHT;

  // Priced targets earn through the outposts and the depot rather than
  // straight off their output (_addOutpostBlock). Pinned ones too: their
  // output is fixed, but where it sells still takes up outpost reserves.
  // With Model outposts off (outposts.js) every target earns at its price.
  const soldIds = new Set();
  if (!pinAll && outpostsOn) graph.itemNodes.forEach((info, iid) => {
    if (info.isRawMaterial || !productionSet.has(iid) || !(priceOf(iid) > 0)) return;
    if ((netTermsByItem.get(iid) || []).length) soldIds.add(iid);
  });
  const hoardInfo = soldIds.size
    ? _addOutpostBlock(constraints, variables, generals, soldIds, netTermsByItem, drainTermsByItem)
    : null;

  const effectivePriceByItem = new Map();
  graph.itemNodes.forEach((info, iid) => {
    if (info.isRawMaterial) return;
    if (pinnedIds.has(iid)) return;
    if (soldIds.has(iid)) { effectivePriceByItem.set(iid, 0); return; }
    const pr = priceOf(iid);
    const effectivePrice = (pr > 0 && productionSet.has(iid)) ? pr
      : priorityWeightMap.has(iid) ? priorityWeightMap.get(iid)
      : (productionSet.has(iid) && targetWeight > 0 ? targetWeight : 0);
    effectivePriceByItem.set(iid, effectivePrice);
    if (effectivePrice <= 0) return;
    (netTermsByItem.get(iid) || []).forEach(([ri, coefficient]) => {
      variables[`x_${ri}`].value = (variables[`x_${ri}`].value || 0) + effectivePrice * coefficient;
    });
    (drainTermsByItem.get(iid) || []).forEach(([ri, rate]) => {
      variables[`x_${ri}`].value = (variables[`x_${ri}`].value || 0) - effectivePrice * rate;
    });
  });

  // Surplus penalty for zero-price dead-end items.
  //
  // Items produced by the LP with no downstream consumer AND no price are
  // pure waste (e.g. copper_nugget when only sewage is needed from copper
  // smelting).  Without penalty, the LP may waste raw materials generating
  // them.  A surplus variable absorbs net production; its coefficient in the
  // objective is -SURPLUS_PENALTY, nudging the LP to avoid overproducing.
  //
  // Dead-end criteria: not a production target, not priced, not consumed by
  // any recipe in the graph.  The balance constraint is promoted from >= 0
  // to = 0 so the surplus variable is the only escape valve.
  const SURPLUS_PENALTY = getSolverWeight('surplus');
  const MACHINE_PENALTY = getSolverWeight('machine');
  const POWER_WEIGHT    = getSolverWeight('power');

  // facc and power must charge the same physical variable that consumes a hard
  // facility ceiling.  In particular, a capped dedicated facility uses the
  // integer b_ri building variable rather than fractional x_ri activity.  This
  // makes scarce whole Forge slots visible to both the main tie-break and the
  // canonical route solve, so work can move to an uncapped alternative.
  recipeList.forEach((r, ri) => {
    // Forge layout mode: forge products run on the virtual array facility;
    // their buildings are the layout copies, which carry their own facc.
    if (facilityTypeById[r.facilityId]?.virtual) return;
    const physicalName = cappedFacilityUsageVars.get(ri)
      || gasPlacementVars.get(ri)
      || `x_${ri}`;
    const v = variables[physicalName];
    v.facc = 1;
    v.power = facilityTypeById[r.facilityId]?.power ?? 0;
  });

  graph.itemNodes.forEach((info, iid) => {
    if (info.isRawMaterial) return;
    if (pinnedIds.has(iid)) return;
    if (productionSet.has(iid)) return;   // production targets are never treated as waste
    if (priceOf(iid) > 0) return;         // priced items: value objective already governs them
    if (itemsConsumed.has(iid)) return;   // consumed downstream: not a pure dead end
    const cName = `bal_${iid}`;
    if (!constraints[cName]) return;
    constraints[cName] = { equal: 0 };   // promote >= 0 to = 0
    const sv = `surp_${iid}`;
    variables[sv] = { [cName]: -1, value: -SURPLUS_PENALTY };
  });

  if (window._DEBUG_LP) {
    console.group('[LP debug]');
    console.log('variables:', Object.keys(variables).length, 'constraints:', Object.keys(constraints).length);
    console.log('model:', JSON.stringify({ constraints, variables }, null, 2));
    console.groupEnd();
  }

  // ─── Phase 3: Solve ──────────────────────────────────────────────────
  // pinAll — read-only solve: just minimise total facility count (Σ facc).
  // otherwise — single-pass weighted objective:
  //     max  value − (MACHINE_PENALTY + POWER_WEIGHT·kW) · Σ x_r
  // The tiny machine/power penalties regularise the LP: they break degenerate
  // value-optima toward fewer/cheaper facilities CONSISTENTLY, so production
  // rates come out clean (e.g. exactly 3, not 2.993).  A strict lexicographic
  // value→buildings→power solve leaves those ties to HiGHS and produced
  // cosmetic rate remainders.  The crucible BUILDING-count optimisation that
  // motivated lexicographic lives in the Phase-3 packer instead, independent
  // of this objective.  (The packer now uses a single weighted buildings+power
  // solve too, so `solveLexicographic` is currently unused — kept as a utility.)
  let result;
  let hoardSig = '', hoardPlanH = hoardInfo?.H ?? null;
  let selectedMeta = null;
  let metaCandidatesEvaluated = 0;
  const mainObjective = pinAll ? 'facc' : 'profit';
  const mainOpType = pinAll ? 'min' : 'max';
  // Gas placements stay integer during a drag. They used to be relaxed for the
  // live preview, but the relaxation is not a cosmetic approximation: fractional
  // transmuter placements mean a fractional catalyst bill, which is a different
  // problem, and the free targets settle on a different optimum. On the
  // reference plan a drag showed Heavy Xiranite 24.842 and Xiranite 0.000 where
  // the settled answer is 24.000 and 15.520 — the other sliders visibly snapped
  // on pointer-up.
  //
  // Re-measured, the integrality is affordable: the worker solves the exact MIP
  // in ~48 ms against ~5 ms relaxed. The settled solve's several-hundred-ms
  // `solvePhase` is the Metastorage candidate scan, not this. The drag is
  // latest-only scheduled, so ~40 ms extra per frame costs frames, not
  // correctness, and every number on screen is now the real one.
  const solveGenerals = generals;
  // Forge layout mode: a drag frame keeps the last plan's layout copies
  // (re-picked on release), like the Metastorage drag fast path below.
  const forgeReuse = inPlace ? _lastForgePlan?.copiesByK : null;
  const solveMain = (relaxed = false) => solveForgeAware({
    optimize: mainObjective,
    opType: mainOpType,
    constraints,
    variables,
    generals: relaxed ? [] : solveGenerals,
  }, solveLPAsync, { reuse: relaxed ? null : forgeReuse, polish: !relaxed && !inPlace });
  try {
    if (!pinAll) {
      Object.keys(variables).forEach(name => {
        const v = variables[name];
        v.profit = (v.value || 0)
          - MACHINE_PENALTY * (v.facc || 0)
          - POWER_WEIGHT * (v.power || 0);
      });
    }

    // Hoard period: plan for the knee when it is known for this model.
    if (hoardInfo && !pinAll) {
      _setHoardPeriod(constraints, variables, hoardInfo, 1);
      hoardSig = JSON.stringify([constraints, variables, solveGenerals]);
      const m = _hoardKneeMemo;
      if (m.sig === hoardSig && m.knee && m.knee < hoardInfo.H) hoardPlanH = m.knee;
      _setHoardPeriod(constraints, variables, hoardInfo, hoardPlanH);
    }

    const allMetaCandidates = _metastorageEnabled()
      ? _metastorageCandidates(graph, productionSet)
      : [];
    const dragCandidate = inPlace && _lastMetastorageItem && allMetaCandidates.includes(_lastMetastorageItem)
      ? _lastMetastorageItem
      : null;
    const metaStart = performance.now();

    if (dragCandidate) {
      // Fast path: keep the last settled route and let its continuous import
      // variable fall to zero if it no longer helps. One LP solve, no scan.
      selectedMeta = _installMetastorageVariable(
        dragCandidate, variables, constraints, effectivePriceByItem,
      );
      result = await solveMain();
      if (solveGeneration !== _solverRunGeneration) return;
      metaCandidatesEvaluated = 1;
    } else {
      delete variables.meta_import;
      result = await solveMain();
      if (solveGeneration !== _solverRunGeneration) return;
      const exactBaselineResult = result;
      const exactBaselineMetrics = result?.feasible
        ? _metastorageSolveMetrics(result, variables, recipeList, null)
        : null;

      // Settled solve: beta-style deterministic candidate enumeration. Rank
      // routes with the continuous relaxation (roughly an order of magnitude
      // faster on gas-heavy graphs), then run the exact MIP once for the winner
      // and compare it against the already-exact no-transfer baseline.
      // A transfer can be what makes a locked target set feasible at all, so a
      // failed no-transfer baseline must not suppress candidate enumeration.
      // (The old gate made Auto Meta silently useless in exactly that case.)
      if (!inPlace && (result?.feasible || allMetaCandidates.length)) {
        const solveStamp = document.getElementById('solve-stamp');
        if (solveStamp && allMetaCandidates.length)
          solveStamp.textContent = `Optimising Meta transfer (0/${allMetaCandidates.length})...`;
        let relaxedBestMetrics = null;
        let relaxedBestMeta = null;
        if (allMetaCandidates.length) {
          const relaxedBaseline = await solveMain(true);
          if (solveGeneration !== _solverRunGeneration) return;
          if (relaxedBaseline?.feasible)
            relaxedBestMetrics = _metastorageSolveMetrics(
              relaxedBaseline, variables, recipeList, null,
            );
        }
        // Candidates solve side by side across the LP pool, each on its own
        // shallow copy of the model: installing a candidate only replaces
        // variables.meta_import and constraints.meta_ttv, so the copies share
        // everything else untouched. The best is then chosen in candidate
        // order, exactly as the one-at-a-time loop did. Each lane checks the
        // generation before it starts, so a newer solve stops the scan.
        let done = 0;
        const scanned = await _mapLimit(allMetaCandidates, LP_POOL_SIZE, async itemId => {
          if (solveGeneration !== _solverRunGeneration) return null;
          const vars = { ...variables }, cons = { ...constraints };
          const meta = _installMetastorageVariable(itemId, vars, cons, effectivePriceByItem);
          if (!meta) return null;
          const candidateResult = await solveForgeAware({
            optimize: mainObjective, opType: mainOpType, constraints: cons, variables: vars, generals: [],
          }, solveLPAsync);
          done++;
          if (solveStamp && solveGeneration === _solverRunGeneration)
            solveStamp.textContent = `Optimising Meta transfer (${done}/${allMetaCandidates.length})...`;
          return { meta, vars, candidateResult };
        });
        if (solveGeneration !== _solverRunGeneration) return;
        for (const entry of scanned) {
          if (!entry) continue;
          const { meta, vars, candidateResult } = entry;
          metaCandidatesEvaluated++;
          if (!candidateResult?.feasible) continue;
          const metrics = _metastorageSolveMetrics(
            candidateResult, vars, recipeList, meta,
          );
          if (!relaxedBestMetrics || _isBetterMetastorageSolve(metrics, relaxedBestMetrics, mainOpType)) {
            relaxedBestMetrics = metrics;
            relaxedBestMeta = meta;
          }
        }
        // Let input queued during the last synchronous candidate invalidate the
        // scan before stale results are applied to the visible plan.
        if (allMetaCandidates.length) {
          await new Promise(resolve => setTimeout(resolve, 0));
          if (solveGeneration !== _solverRunGeneration) return;
        }
        if (relaxedBestMeta) {
          selectedMeta = _installMetastorageVariable(
            relaxedBestMeta.itemId, variables, constraints, effectivePriceByItem,
          );
          const exactCandidate = await solveMain();
          if (solveGeneration !== _solverRunGeneration) return;
          const exactCandidateMetrics = exactCandidate?.feasible
            ? _metastorageSolveMetrics(
              exactCandidate, variables, recipeList, selectedMeta,
            )
            : null;
          if (exactCandidateMetrics && (!exactBaselineMetrics || _isBetterMetastorageSolve(
            exactCandidateMetrics, exactBaselineMetrics, mainOpType,
          ))) {
            result = exactCandidate;
          } else {
            result = exactBaselineResult;
            selectedMeta = null;
            delete variables.meta_import;
          }
        } else {
          result = exactBaselineResult;
          selectedMeta = null;
          delete variables.meta_import;
        }
        if (selectedMeta) {
          _installMetastorageVariable(
            selectedMeta.itemId, variables, constraints, effectivePriceByItem,
          );
        } else {
          delete variables.meta_import;
        }
      }
    }
    _lastMetastorageMs = performance.now() - metaStart;

    // Hoard period past the knee: every slot fills by the period, so look for
    // the shortest period that banks as much and plan for it. The search
    // bisects on the relaxed LP (no whole buildings, though One item per
    // outpost keeps its lanes: a few ms a probe, and its hoard never shrinks
    // with a longer period), trying each Metastorage
    // transfer too, as the transfer that fills the slots soonest need not be
    // the one picked at the period. The exact solve then confirms the knee,
    // a step later if whole buildings need it, or the plan stays at the
    // period. Once found, the memo skips all of this.
    if (hoardInfo && !pinAll && result?.feasible && hoardPlanH === hoardInfo.H) {
      const H = hoardInfo.H;
      const m = _hoardKneeMemo.sig === hoardSig ? _hoardKneeMemo : { sig: hoardSig, knee: null, below: 0 };
      _hoardKneeMemo = m;
      if (!(m.knee && m.knee >= H) && H > m.below) {
        if (!_hoardAllFull(result, hoardInfo, H)) m.below = H;
        else {
          // A relaxed probe at h, with transfer `itemId` (null: none).
          const laneInts = solveGenerals.filter(_outpostLaneInt);
          const relaxedAt = async (itemId, h) => {
            _setHoardPeriod(constraints, variables, hoardInfo, h);
            const vars = { ...variables }, cons = { ...constraints };
            if (itemId) { if (!_installMetastorageVariable(itemId, vars, cons, effectivePriceByItem)) return null; }
            else { delete vars.meta_import; delete cons.meta_ttv; }
            const r = await solveForgeAware({
              optimize: mainObjective, opType: mainOpType, constraints: cons, variables: vars, generals: laneInts,
            }, solveLPAsync);
            return r?.feasible ? r : null;
          };
          const same = (r, h, base) => {
            if (!r) return false;
            const s = _hoardScore(r, hoardInfo, h);
            return s.sales >= base.sales - Math.max(1e-3, base.sales * 1e-5) && s.hoard >= base.hoard * (1 - 1e-4);
          };
          const prevMeta = selectedMeta?.itemId || null;
          const options = [null, ...allMetaCandidates];
          let win = prevMeta;   // the transfer that fills every slot by `hi`
          const top = await relaxedAt(win, H);
          if (solveGeneration !== _solverRunGeneration) return;
          let lo = Math.max(1, m.below), hi = H;
          if (top) {
            const base = _hoardScore(top, hoardInfo, H);
            while (hi - lo > Math.max(0.5, hi * 0.002)) {
              const mid = (lo + hi) / 2;
              let ok = same(await relaxedAt(win, mid), mid, base);
              if (solveGeneration !== _solverRunGeneration) return;
              if (!ok) {
                const rest = options.filter(o => o !== win);
                const rs = await _mapLimit(rest, LP_POOL_SIZE, o =>
                  solveGeneration === _solverRunGeneration ? relaxedAt(o, mid) : null);
                if (solveGeneration !== _solverRunGeneration) return;
                const k = rs.findIndex(r => same(r, mid, base));
                if (k >= 0) { win = rest[k]; ok = true; }
              }
              if (ok) hi = mid; else lo = mid;
            }
          }
          const install = id => {
            if (id) selectedMeta = _installMetastorageVariable(id, variables, constraints, effectivePriceByItem);
            else { delete variables.meta_import; selectedMeta = null; }
          };
          install(win);
          // The exact plan at the relaxed knee, or a little past it (a settled
          // solve runs the full, polished solve; a drag frame the quick one).
          const exactBase = _hoardScore(result, hoardInfo, H);
          let knee = H, kept = null;
          for (const h of [hi, hi * 1.01, hi * 1.03, hi * 1.08]) {
            if (!(h < H)) break;
            _setHoardPeriod(constraints, variables, hoardInfo, h);
            let r = inPlace
              ? await solveForgeAware({ optimize: mainObjective, opType: mainOpType, constraints, variables, generals: solveGenerals },
                solveLPAsync, { reuse: forgeReuse, polish: false })
              : await solveMain();
            if (solveGeneration !== _solverRunGeneration) return;
            if (!r?.feasible) r = null;
            if (same(r, h, exactBase)) { knee = h; kept = r; break; }
          }
          m.knee = knee;
          m.below = lo;
          if (kept) {
            hoardPlanH = knee;
            _setHoardPeriod(constraints, variables, hoardInfo, knee);
            result = kept;
          } else {
            install(prevMeta);
            _setHoardPeriod(constraints, variables, hoardInfo, H);
          }
        }
      }
    }

    // The chart's height, once a model: the relaxed LP at an hour (a few ms a
    // probe), each Metastorage transfer tried, as the knee search does.
    if (hoardInfo && !pinAll && result?.feasible && _hoardPeakMemo.sig !== hoardSig) {
      const H0 = 1, laneInts = solveGenerals.filter(_outpostLaneInt);
      _setHoardPeriod(constraints, variables, hoardInfo, H0);
      const rs = await _mapLimit([null, ...allMetaCandidates], LP_POOL_SIZE, async itemId => {
        if (solveGeneration !== _solverRunGeneration) return null;
        const vars = { ...variables }, cons = { ...constraints };
        if (itemId) { if (!_installMetastorageVariable(itemId, vars, cons, effectivePriceByItem)) return null; }
        else { delete vars.meta_import; delete cons.meta_ttv; }
        const r = await solveForgeAware({
          optimize: mainObjective, opType: mainOpType, constraints: cons, variables: vars, generals: laneInts,
        }, solveLPAsync);
        return r?.feasible ? r : null;
      });
      _setHoardPeriod(constraints, variables, hoardInfo, hoardPlanH);
      if (solveGeneration !== _solverRunGeneration) return;
      const peak = Math.max(0, ...rs.filter(Boolean).map(r => _hoardScore(r, hoardInfo, H0).hoard / (60 * H0)));
      _hoardPeakMemo = { sig: hoardSig, peak: peak > 0 ? peak : null };
    }
  } catch (e) {
    const msg = 'The solver ran into an error.';
    logS(msg, 'err', String(e)); setSolveProblem(msg); return;
  }
  if (!result?.feasible) {
    const msg = 'No solution: these targets don\'t fit the current limits. Lower a pinned rate or raise a limit.';
    logS(msg, 'err'); setSolveProblem(msg);
    if (typeof markInfeasibleItem === 'function') markInfeasibleItem(_lastChangedProdId);
    return;
  }
  if (typeof markInfeasibleItem === 'function') markInfeasibleItem(null);
  // The summary and the charts fill the slots over the period the plan used.
  if (!pinAll && typeof setOutpostHoardKnee === 'function')
    setOutpostHoardKnee(hoardInfo && hoardPlanH < hoardInfo.H ? hoardPlanH : null);
  if (!pinAll && typeof setOutpostHoardPeak === 'function')
    setOutpostHoardPeak(hoardInfo && _hoardPeakMemo.sig === hoardSig ? _hoardPeakMemo.peak : null);
  // One item per outpost: every outpost cleared by its one product, or no plan.
  const short = soldIds.size ? _outpostsLeftShort(result, soldIds) : null;
  if (short) {
    const c = typeof _opCompact === 'function' ? _opCompact : fmt;
    const msg = short.item
      ? `${short.name} can't be cleared by one product: best is ${itemById[short.item]?.name || short.item} at ${c(short.soldTrip)} of ${c(short.paysTrip)} a trip.`
      : `${short.name} can't be cleared by one product: none of the products it buys is made.`;
    logS(msg, 'err'); setSolveProblem(msg);
    return;
  }
  const _tSolve = performance.now();

  // ─── Phase 3b: Canonicalise the recipe mix (determinism) ─────────────
  // The weighted solve's optimal vertex isn't unique — alternate recipe mixes
  // can hit the same target outputs, and adding a (even non-binding) pin
  // constraint makes HiGHS land on a different one, reshuffling the Phase-3
  // bins.  Pin the solved target OUTPUTS exactly and re-solve for the minimal-
  // facility mix: this makes the recipe combination — and therefore the bin
  // packing — a deterministic function of the outputs, so pinning a target at
  // its own value no longer changes anything.  Outputs are pinned, so displayed
  // rates are unchanged (no drift).
  // Skipped for pinAll, and during in-place slider drag (inPlace) — the extra
  // MIP isn't worth it mid-drag; determinism only needs to hold once settled.
  if (!pinAll && !inPlace) {
    const canon = { ...constraints };
    // Drop the unboundedness guards: they're only needed while MAXIMISING
    // value, and they differ between inputs (a pinned target skips its
    // ub_net_X).  Removing them makes the canon model identical regardless of
    // which target carried the pin → identical mix → identical bins.
    Object.keys(canon).forEach(k => { if (k.startsWith('ub_net_')) delete canon[k]; });
    // Pin every production target's net output at its solved value.
    const pinnedRows = [];
    graph.itemNodes.forEach((info, iid) => {
      if (info.isRawMaterial || !productionSet.has(iid)) return;
      const cName = `bal_${iid}`;
      if (!canon[cName]) return;
      let net = 0;
      Object.entries(variables).forEach(([name, coefs]) => {
        const c = coefs[cName];
        if (c) net += c * (result[name] || 0);
      });
      canon[cName] = { equal: net > 1e-9 ? net : 0 };
      pinnedRows.push(cName);
    });
    // Canonical objective: minimise the SAME facility + surplus penalties the
    // weighted solve uses (machine + power·kW per facility, surplus penalty per
    // dead-end).  With outputs pinned the value term is constant, so this is
    // exactly the weighted solve's mix-selection — but now a pin-INDEPENDENT
    // function of the outputs (no value coefs, which differ by pin).  The 1e-6
    // floor keeps facilities minimised even if both penalties are configured 0.
    Object.keys(variables).forEach(name => {
      const v = variables[name];
      v.canonobj = (1e-6 + MACHINE_PENALTY) * (v.facc || 0)
        + POWER_WEIGHT * (v.power || 0);
      if (name.startsWith('surp_')) v.canonobj = SURPLUS_PENALTY;
      if (name === 'meta_import') v.canonobj += 1e-8 * (selectedMeta?.cost || 1);
    });
    try {
      // Forge layouts: stay within the main result's whole copies. They
      // already deliver the pinned outputs, and fewer always fit the region
      // and caps; copies this mix no longer runs are dropped from the plan.
      let canonVars = variables;
      let canonGenerals = solveGenerals;
      if (_lastForgeBlock) {
        canonVars = { ...variables };
        canonGenerals = solveGenerals.filter(g => !_forgeCopyInt(g));
        // With whole fuel the copies carry fuel, so they stay exactly as built.
        _lastForgeBlock.layouts.forEach(L => {
          const row = `fz_fix_${L.k}`;
          const built = Math.round(Number(result[L.n]) || 0);
          canon[row] = forgeWholeFuelOn() ? { equal: built } : { max: built };
          canonVars[L.n] = { ...variables[L.n], [row]: 1 };
        });
        // The main solve is a MILP (copies fixed, whole areas), and HiGHS
        // accepts it within a tolerance that scales with the rows: on forge
        // plans its balance rows miss by ~3e-4. Pinned exactly at those
        // outputs, this solve then has no feasible point and the mix stays
        // unpinned. Pin within ±1e-4 instead: invisible at three decimals.
        const PIN_TOL = 1e-4;
        const pinned = new Set(pinnedRows);
        pinnedRows.forEach(row => {
          const at = canon[row].equal;
          canon[row] = { min: at - PIN_TOL };
          canon[`${row}__hi`] = { max: at + PIN_TOL };
        });
        Object.entries(canonVars).forEach(([name, coefs]) => {
          let hi = null;
          Object.entries(coefs).forEach(([row, c]) => { if (pinned.has(row)) (hi ||= { ...coefs })[`${row}__hi`] = c; });
          if (hi) canonVars[name] = hi;
        });
      }
      // No exact MILP here: when the quick whole-area paths miss, the
      // weighted result stands (determinism only, not worth a second).
      const r2 = await solveForgeAware({ optimize: 'canonobj', opType: 'min', constraints: canon, variables: canonVars, generals: canonGenerals }, solveLPAsync, { exact: false });
      if (solveGeneration !== _solverRunGeneration) return;
      if (r2 && r2.feasible) result = r2;
    } catch (e) { /* keep the weighted result */ }
  }
  const _t3 = performance.now();

  // Forge layout plan (layout mode): copies, duty, area use, fuel shares.
  _applyForgePlan(_lastForgeBlock, result, recipeList);

  // ─── Phase 4: Extract results ────────────────────────────────────────
  // Map each recipe's x_ri solution value to a facility count.
  // Values below 1e-9 are LP noise — treat as zero.
  const recipeFacilityCounts = new Map();
  const recipePlacementCounts = new Map();
  recipeList.forEach((r, ri) => {
    const v = result[`x_${ri}`];
    recipeFacilityCounts.set(r.id, typeof v === 'number' && v > 1e-9 ? v : 0);
    const placementName = gasPlacementVars.get(ri);
    const placed = placementName ? result[placementName]
      : Number(r.gasEnvSupport) > 0 ? v
      : null;
    if (typeof placed === 'number' && placed > 1e-9)
      recipePlacementCounts.set(r.id, Math.round(placed));
  });
  const metaRate = selectedMeta ? Math.max(0, Number(result.meta_import) || 0) : 0;
  _lastMetastorageImport = selectedMeta && metaRate > 1e-9 ? {
    itemId: selectedMeta.itemId,
    ratePerMinute: metaRate,
    ttvCostPerItem: selectedMeta.cost,
    ttvUsedPerMinute: metaRate * selectedMeta.cost,
    ttvBudgetPerMinute: selectedMeta.budget,
    cycleSeconds: selectedMeta.cycleSeconds,
    sourceDomain: _metastorageConfig().sourceDomain,
  } : null;
  _lastMetastorageItem = _lastMetastorageImport?.itemId || null;

  // ─── Phase 5: Sanity check ───────────────────────────────────────────
  // Skipped for pinAll: limits were removed from the LP intentionally.
  if (!pinAll) {
    const { rawUse, facUse } = rawAndFacilityUsage(recipeFacilityCounts, graph, recipePlacementCounts);
    let violation = null;
    rawLimits.forEach(rl => {
      if ((rawUse[rl.matId] || 0) > rl.cap + 0.5 && !violation)
        violation = `${itemById[rl.matId]?.name || rl.matId} uses ${fmt(rawUse[rl.matId] || 0)} of its ${fmt(rl.cap)}/min limit.`;
    });
    facilityLimits.forEach(f => {
      if ((facUse[f.gameFacilityId] || 0) > f.cap + 0.5 && !violation)
        violation = `${facilityTypeById[f.gameFacilityId]?.name || f.gameFacilityId} needs ${fmt(facUse[f.gameFacilityId] || 0)} of its ${fmt(f.cap)} limit.`;
    });
    if (violation) { logS(`Over a limit: ${violation}`, 'err'); setSolveProblem(`Over a limit: ${violation}`); return; }
  }
  // Solved, but a pin the limits hold below its rate (holdRateToMax) is just
  // as easy to miss: say so, as a warning rather than an error.
  const held = production.filter(p => p.locked && p.want != null && p.want > p.rate + 1e-9);
  if (held.length) {
    const what = held.length === 1 ? `${itemById[held[0].id]?.name || held[0].id} is` : `${held.length} pinned targets are`;
    const msg = `${what} held below the pinned rate by the current limits.`;
    logS(msg, 'warn'); setSolveProblem(msg, 'warn');
  } else setSolveProblem(null);

  // ─── Phase 6: Apply ──────────────────────────────────────────────────
  // Cache the solved graph and counts for computeSummary / usage bars.
  _lastGraph = graph;
  _lastFacilityCounts = recipeFacilityCounts;
  _lastPlacementCounts = recipePlacementCounts;
  _lastSolvedRates = null; // cleared now; set after p.rate is written below

  _lastSolvedRates = Object.fromEntries(production.map(p => [p.id, p.rate]));

  if (pinAll) {
    // Read-only solve: just update summaries, don't touch production state.
    logS('Checked the set rates against the limits', 'ok');
    _solverDragging = inPlace;
    computeSummary();
    _solverDragging = false;
    if (typeof refreshForgePlanIfOpen === 'function') refreshForgePlanIfOpen();
    return;
  }

  // Compute net rates from the LP solution, then write p.rate.
  // Snap LP residuals below 1e-3 to exactly 0: LP arithmetic can leave tiny
  // positive values (e.g. 3.7e-7) for items the solver chose not to produce.
  // Snapping ensures sliders and the summary table always agree — without this,
  // an item "at 0" might show 0.001 on the slider during drag.
  // HiGHS also reports its values to 6 significant digits, so an item the
  // plan makes in bulk and uses up nets to rounding noise in proportion to
  // its throughput: 658/min of Xiranite made and used left 0.0015/min "sold".
  // A net within RESIDUAL_SHARE of what is made is that noise, also 0.
  const RESIDUAL_SHARE = 2e-5;
  const made = {};
  const netRates = computeNetRatesFromFlow(recipeFacilityCounts, graph, recipePlacementCounts, made);
  if (_lastMetastorageImport) {
    const { itemId, ratePerMinute } = _lastMetastorageImport;
    netRates[itemId] = (netRates[itemId] || 0) + ratePerMinute;
    made[itemId] = (made[itemId] || 0) + ratePerMinute;
  }
  production.forEach(p => {
    if (isFixed(p)) return;
    const raw = Math.max(0, netRates[p.id] || 0);
    p.rate = raw < Math.max(1e-3, (made[p.id] || 0) * RESIDUAL_SHARE) ? 0 : raw;
    p.optimized = true;
  });
  _lastSolvedRates = Object.fromEntries(production.map(p => [p.id, p.rate]));

  // Log income, the outpost bill and the net, as the summary shows them.
  const { incomeHr, billHr, netHr } = summaryMoney();
  logS(`Income ${fmt(incomeHr)}/hr · outposts ${fmt(billHr)}/hr · net ${netHr >= 0 ? '+' : ''}${fmt(netHr)}/hr`);
  if (_metastorageEnabled()) {
    const metaText = _lastMetastorageImport
      ? `imports ${itemById[_lastMetastorageImport.itemId]?.name || _lastMetastorageImport.itemId} at ${uvTrimZeros(_lastMetastorageImport.ratePerMinute.toFixed(3))}/min`
      : 'not needed';
    logS(`Metastorage ${metaText}`, '', `${metaCandidatesEvaluated} candidate solve(s)`);
  }
  const _stamp = document.getElementById('solve-stamp');
  if (_stamp) _stamp.textContent = `Solved ${new Date().toLocaleTimeString()} · Net ${netHr >= 0 ? '+' : ''}${fmt(netHr)}/hr`;

  // During an in-place drag, update the same aggregate/facility views without
  // rebuilding the production-list DOM.
  _solverDragging = inPlace;
  computeSummary();
  _solverDragging = false;
  if (inPlace) updateSlidersInPlace(); else renderProducts();
  if (typeof refreshForgePlanIfOpen === 'function') refreshForgePlanIfOpen();
  const _t4 = performance.now();
  const _lag = _lastInputT ? (_t4 - _lastInputT).toFixed(1) : '—';
  const perfSample = {
    live: !!inPlace,
    recipes: graph.recipeNodes.size,
    items: graph.itemNodes.size,
    totalMs: _t4 - _t0,
    graphMs: _t1 - _t0,
    maxBoundsMs: _t2 - _t1,
    solvePhaseMs: _tSolve - _t2,
    canonicalMs: _t3 - _tSolve,
    workerCompileMs: _lastLPWorkerStats.compileMs,
    workerSolveMs: _lastLPWorkerStats.solveMs,
    workerRoundTripMs: _lastLPWorkerStats.roundTripMs,
    lpBytes: _lastLPWorkerStats.lpBytes,
    packMs: _lastPackMs,
    summaryMs: typeof _lastSummaryRenderMs === 'number' ? _lastSummaryRenderMs : 0,
    usageMs: typeof _lastUsageRenderMs === 'number' ? _lastUsageRenderMs : 0,
    inputLagMs: _lastInputT ? _t4 - _lastInputT : null,
  };
  _solverPerformanceSamples.push(perfSample);
  if (_solverPerformanceSamples.length > 60) _solverPerformanceSamples.shift();

  // Settled solve: the render above used the greedy pack so pointer-up is
  // instant. Refine it to the exact MILP on the worker and re-render only the
  // building/power views — item rates are already final and do not move.
  // Guarded by solveGeneration, so re-grabbing the slider mid-refine discards
  // the result instead of repainting over the newer drag.
  if (!inPlace && !_lastPackExact && _lastPackScaledCounts?.size) {
    const refineKey = _lastPackKey;
    const refineCounts = _lastPackScaledCounts;
    const refineMulti = _lastPlanAggregates?.packed?.multiFormula;
    if (refineMulti?.length) {
      refineExactPackAsync(refineCounts, graph, refineMulti).then(exact => {
        if (!exact || solveGeneration !== _solverRunGeneration) return;
        _exactPackCache = { key: refineKey, packed: exact };
        computeSummary();
        logS('Buildings re-packed exactly', '', `pack ${_lastPackMs.toFixed(1)} ms, off-thread`);
      }).catch(() => {});
    }
  }
  // Phase breakdown: graph build, singleMax (skipped on drag), main LP solve,
  // canonicalise (skipped on drag), Phase-3 packer (inside render), DOM render.
  const ms = v => v.toFixed(1);
  logS(`Solved in ${((_t4 - _t0) / 1000).toFixed(2)} s · ${graph.recipeNodes.size} recipes`, 'ok',
    `Milliseconds: graph ${ms(_t1 - _t0)} · max bounds ${ms(_t2 - _t1)} · LP ${ms(_tSolve - _t2)}`
    + ` (Metastorage ${ms(_lastMetastorageMs)}) · canonical ${ms(_t3 - _tSolve)} · pack ${ms(_lastPackMs)}`
    + ` · summary ${ms(perfSample.summaryMs)} · usage ${ms(perfSample.usageMs)} · render ${ms(_t4 - _t3 - _lastPackMs)}`
    + ` · input lag ${_lag}\n${graph.recipeNodes.size} recipes, ${graph.itemNodes.size} items`);
}
