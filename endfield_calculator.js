/* ═══════════════════════════════════════════════
   GAME DATA  (from assets/items.js + assets/recipes.js)
═══════════════════════════════════════════════ */
const itemsDB        = window.ITEMS_DB || [];
const recipesDB      = (window.RECIPES_DB && window.RECIPES_DB.recipes)    || [];
const gameFacilities = (window.RECIPES_DB && window.RECIPES_DB.facilities) || [];
const recipeNamesDB  = (window.RECIPES_DB && window.RECIPES_DB.recipeNames)|| {};
const forcedRawSet   = new Set((window.RECIPES_DB && window.RECIPES_DB.forcedRawMaterials) || []);
const forcedDisposalSet = new Set((window.RECIPES_DB && window.RECIPES_DB.forcedDisposalItems) || []);
const rawMaterialSourcesDB = (window.RECIPES_DB && window.RECIPES_DB.rawMaterialSources) || {};
const powerFuelsDB = (window.RECIPES_DB && window.RECIPES_DB.powerFuels) || {};

const recipeById       = Object.fromEntries(recipesDB.map(r => [r.id, r]));
// Retired recipes are placeholders that keep share-link indices stable (see
// extract_recipes.py): they stay in recipesDB, which the URL indexes, but
// never reach the graph, the Recipes tab or a pin.
const liveRecipesDB    = recipesDB.filter(r => !r.retired);
const facilityTypeById = Object.fromEntries(gameFacilities.map(f => [f.id, f]));
const itemById         = Object.fromEntries(itemsDB.map(i => [i.id, i]));

// Index maps for compact base36 URL encoding
const itemIdxById   = new Map(itemsDB.map((it, i) => [it.id, i]));
const facIdxById    = new Map(gameFacilities.map((f, i) => [f.id, i]));
const recipeIdxById = new Map(recipesDB.map((r, i) => [r.id, i]));

// Recipes the user switched off in the Recipes tab. Everything is enabled by
// default, so this set holds only the exceptions and stays empty for most users.
let disabledRecipes = new Set();
function isRecipeEnabled(id) { return !disabledRecipes.has(id); }

function _indexRecipesBy(key, list) {
  const m = {};
  list.forEach(r => {
    (r[key] || []).forEach(io => {
      if (!m[io.itemId]) m[io.itemId] = [];
      m[io.itemId].push(r);
    });
  });
  return m;
}

// *All maps index the full catalogue, whatever the user has switched off. They
// exist so the graph builder can tell "nothing in the game produces this" (a
// genuine raw material) apart from "the user switched off every producer" (a
// dead end, which must not become a free source). Everything else reads the
// filtered maps below. They are only rebuilt when a setting rewrites what a
// recipe takes in (reindexRecipes).
let recipesByOutputAll = _indexRecipesBy('outputs', liveRecipesDB);
let recipesByInputAll  = _indexRecipesBy('inputs',  liveRecipesDB);

// itemId -> [recipe, ...] that produce / consume it, enabled recipes only.
let recipesByOutput = recipesByOutputAll;
let recipesByInput  = recipesByInputAll;

// Rebuild the filtered indexes after disabledRecipes changes. Callers must also
// drop the graph and bound caches — see applyRecipeToggles().
function rebuildRecipeIndexes() {
  if (!disabledRecipes.size) {
    recipesByOutput = recipesByOutputAll;
    recipesByInput  = recipesByInputAll;
    return;
  }
  const enabled = liveRecipesDB.filter(r => isRecipeEnabled(r.id));
  recipesByOutput = _indexRecipesBy('outputs', enabled);
  recipesByInput  = _indexRecipesBy('inputs',  enabled);
}

// After a recipe's own inputs or outputs were replaced (syncXiraniteAsRaw).
function reindexRecipes() {
  recipesByOutputAll = _indexRecipesBy('outputs', liveRecipesDB);
  recipesByInputAll  = _indexRecipesBy('inputs',  liveRecipesDB);
  rebuildRecipeIndexes();
}

// Replace the whole set — used by the state loaders (localStorage, URL,
// snapshots), which run their own re-render and solve afterwards. Unknown ids
// are dropped so a link made against different recipe data cannot disable
// something arbitrary.
function setDisabledRecipes(list) {
  disabledRecipes = new Set((Array.isArray(list) ? list : []).filter(id => recipeById[id] && !recipeById[id].retired));
  rebuildRecipeIndexes();
  invalidateGraphCache();
}

// itemId -> true if it can be a production target
// (has at least one recipe, not forced-raw, asTarget !== false)
function isTargetItem(id) {
  const it = itemById[id];
  if (!it || it.asTarget === false) return false;
  if (forcedRawSet.has(id)) return false;
  return (recipesByOutput[id] || []).length > 0;
}

/* ═══════════════════════════════════════════════
   PRICES  (profiles loaded from assets/price.json)
   A profile is one region's outpost buy list; the first bundled one is the
   default. `prices` is always the live map of the active profile, so priceOf()
   and the solver never need to know profiles exist. Each profile keeps its own
   edits, persisted as a diff against the bundled values (priceOverrides), so
   swapping back and forth loses nothing and a later change to price.json still
   reaches every item the user has not touched.
═══════════════════════════════════════════════ */
let priceProfiles  = [];   // [{ id, name, prices }] as bundled
let profilePrices  = {};   // { profileId: { itemId: number } } — live, possibly edited
let priceProfileId = '';
let prices = {};           // === profilePrices[priceProfileId]

async function loadPrices() {
  try {
    const r = await fetch('assets/price.json?v=' + (window.APP_BUILD || ''));
    if (r.ok) {
      const data = await r.json();
      priceProfiles = (data.profiles || []).map(p => ({
        id: p.id,
        name: p.name || p.id,
        prices: Object.fromEntries(Object.entries(p.prices || {}).map(([k, v]) => [k, Number(v) || 0])),
        // The region's outposts and depot cap (OUTPOSTS, outposts.js).
        outposts: Array.isArray(p.outposts) ? p.outposts : [],
        depotItemCap: Number(p.depotItemCap) || 0,
      }));
    }
  } catch (e) {}
}
function priceOf(id) { return prices[id] ?? 0; }

function defaultPriceProfileId() { return priceProfiles[0]?.id || ''; }
function bundledPrices(profileId) { return priceProfiles.find(p => p.id === profileId)?.prices || {}; }

// What the user changed in a profile: a number for an added or re-priced item,
// null for a bundled item they removed.
function priceOverrides(profileId) {
  const base = bundledPrices(profileId), live = profilePrices[profileId] || base;
  const diff = {};
  Object.entries(live).forEach(([id, v]) => { if (base[id] !== v) diff[id] = v; });
  Object.keys(base).forEach(id => { if (!(id in live)) diff[id] = null; });
  return diff;
}
function applyPriceOverrides(profileId, overrides) {
  const map = { ...bundledPrices(profileId) };
  Object.entries(overrides || {}).forEach(([id, v]) => {
    if (v === null) delete map[id];
    else if (Number.isFinite(Number(v))) map[id] = Number(v);
  });
  profilePrices[profileId] = map;
}
function selectPriceProfile(profileId) {
  priceProfileId = priceProfiles.some(p => p.id === profileId) ? profileId : defaultPriceProfileId();
  prices = profilePrices[priceProfileId] ||= { ...bundledPrices(priceProfileId) };
  syncRegionAccent();
  renderRegionToggles();
}

/* ═══════════════════════════════════════════════
   REGION
   A price profile and the raw-limit preset with the same id are one region
   (rawLimitProfiles in recipes.json, which also carries its colour). The
   active price profile is the region the workspace is on; the region toggle
   (top bar, Prices dialog: setRegion) switches it, and with it the whole
   side pane (see REGION PROFILES). The Products header and the Prices dialog
   wear the region's colour. Editing a raw limit by hand does not change the
   region: the Raw Resource Limits tag just reads Custom.
═══════════════════════════════════════════════ */
function regionProfile(id) {
  return (window.RECIPES_DB?.rawLimitProfiles || []).find(p => p.id === id);
}
function regionRawLimits(region) {
  return Object.entries(region.limits)
    .filter(([matId]) => itemById[matId])   // skip anything the blacklist removed
    .map(([matId, cap]) => ({ matId, cap }));
}
function rawLimitsAre(region) {
  const want = regionRawLimits(region);
  return want.length === rawLimits.length
    && want.every(w => rawLimits.some(r => r.matId === w.matId && Number(r.cap) === w.cap));
}

// Publishes the region colour as --region-now (and the one it replaces as
// --region-was), then sweeps the new colour across everything that wears it.
// The page is first painted in the colour last shown here (index.html reads
// REGION_COLOR_KEY; the stylesheet's default is Wuling's, for a first visit),
// so a load only sweeps when the state it loads is on another region.
const REGION_COLOR_KEY = 'epc_region_color';
let _regionShown = getComputedStyle(document.documentElement).getPropertyValue('--region-now').trim();
let _regionSweepTimer = null;
function syncRegionAccent() {
  const color = regionProfile(priceProfileId)?.color || '';
  if (!color || color === _regionShown) return;
  const root = document.documentElement.style;
  root.setProperty('--region-was', _regionShown);
  root.setProperty('--region-now', color);
  _regionShown = color;
  try { localStorage.setItem(REGION_COLOR_KEY, color); } catch (e) {}
  playRegionSweep();
}

// A .region-head is swept across its own width. A .region-fill (the colour
// layer inside a button) is swept across the whole row its button sits in, so
// the wipe starts at the row's left edge and reaches each button in turn, in
// step with the header above it.
function endRegionSweep() {
  clearTimeout(_regionSweepTimer);
  document.querySelectorAll('.region-sweep').forEach(el => el.classList.remove('region-sweep'));
}
function playRegionSweep() {
  endRegionSweep();
  // Only what is on screen: a class left on a closed dialog's header would
  // replay the sweep whenever the dialog next opened.
  [...document.querySelectorAll('.region-head, .region-fill')].filter(el => el.offsetParent).forEach(el => {
    const row = el.classList.contains('region-fill') && el.parentElement?.parentElement;
    if (row) {
      const r = row.getBoundingClientRect(), b = el.getBoundingClientRect();
      el.style.setProperty('--sweep-left', `${r.left - b.left}px`);
      el.style.setProperty('--sweep-width', `${r.width}px`);
    }
    void el.offsetWidth;
    el.classList.add('region-sweep');
  });
  _regionSweepTimer = setTimeout(endRegionSweep, 900);
}

/* ═══════════════════════════════════════════════
   TOAST — one short status line, bottom right. A new one replaces the last.
═══════════════════════════════════════════════ */
let _toastTimer = null;
function showToast(html, color) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast'; el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.innerHTML = html;
  if (color) el.style.setProperty('--region', color); else el.style.removeProperty('--region');
  el.classList.remove('show');
  void el.offsetWidth;   // restart the entrance when one toast replaces another
  el.classList.add('show');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}

// Solver cost weights loaded from assets/solver_config.js (window.SOLVER_CONFIG).
function getSolverWeight(key) {
  return window.SOLVER_CONFIG?.weights?.[key] ?? 0;
}

/* ═══════════════════════════════════════════════
   STATE
   production[]: { id, recipeId, rate, locked, optimized }
   rawLimits[]:  { matId, cap }  (all caps are throughput per minute)
   facilityLimits[]: { id, gameFacilityId, name, cap, integerOnly }
     integerOnly: when true, all x_ri for this facility are declared as
     integers in the LP General section (MIP solve).
   powerBatteries[]: { matId, rate }
   prices: { itemId: number }  (active price profile — see PRICES)
═══════════════════════════════════════════════ */
let production     = [];   // items the user wants to produce
let rawLimits      = [];
let facilityLimits = [];
let powerBatteries = [];
// Depot stockpiles: { matId, stock: number|null, ratePerMin }.
// `stock` null means "don't track a quantity" — the LP is unaffected either way,
// since only ratePerMin enters the model (see _addDepotSupply).
let depotItems     = [];
// The outposts and how often the player sells: outposts.js. With Model
// outposts off, the summary bills this fixed amount an hour instead (one per
// region, in its side pane).
const OUTPOST_COST_DEFAULT = 59688;
let outpostCostDefault = OUTPOST_COST_DEFAULT;
let autoMetaTransfer = false;
let roundUpFacilities = false;
// Defrag sources: Tree, Graph and Cost give each product its own source of an
// item made several ways, where they can, rather than the same blend of all
// of them (usageDefrag in usage_views.js). Bookkeeping only; the solve is
// untouched.
let defragSources = false;

// Forge efficiency: items converted per Xiragen across the whole forge build.
// It stands in for per-tier forge modelling, since what a forge achieves
// depends on its layout (see extract_recipes.py and the layout solves it
// cites). Each forge recipe's amounts, and whether it runs on Bipolar or
// single Forges, are rewritten from it before the graph is built.
const FORGE_EFF = window.RECIPES_DB?.forgeEfficiency
  || { default: 10, min: 5, max: 12.08, singleMax: 6.25, presets: [] };
let forgeEfficiency = FORGE_EFF.default;
let _appliedForgeEff = null;
const forgeRecipes = liveRecipesDB.filter(r => r.formation?.runtime);
forgeRecipes.forEach(r => {
  r.formation.sourceItem = r.inputs[0].itemId;
  r.formation.fuelItem = r.inputs[1]?.itemId || null;
});

// Forge layout mode (Advanced Settings): plan forges from the catalog of
// solved layouts instead of one efficiency number. See _addForgeLayoutBlock
// in solver_pipeline.js. forgeRegions is how many AIC build areas the layouts
// may use, one layout copy each, taken in the order below.
let forgeLayoutMode = true;   // new visitors start in layout mode (initialization.json carries fm=1 too)
let forgeRegions = 1;
// The AIC build areas in tiles, hard-coded: the 80 × 80 core (usually kept
// for the main base, so opt-in), then one 65 × 65 and three 50 × 50.
const FORGE_CORE_REGION = 80;
const FORGE_OTHER_REGIONS = [65, 50, 50, 50];
let forgeCoreArea = false;
// Whole Xiragen: each built forge burns its full 6/min even when part-idle,
// instead of fuel being pulse-width modulated down to the duty it runs.
// On by default, as is turning layout mode on (handleForgeLayoutToggle).
let forgeWholeFuel = true;
// One item per area: the Forge Plan runs each area on one item at full feed
// where it can, leaving one remainder per item (forge_plan.js). Display only:
// production is the same either way. On by default, like whole Xiragen.
let forgePureAreas = true;
function forgeLayoutsAvailable() {
  return !!window.FORGE_LAYOUTS?.layouts?.length && !!window.RECIPES_DB?.forgeArrays;
}
function forgeRegionsMax(core = forgeCoreArea) {
  return FORGE_OTHER_REGIONS.length + (core ? 1 : 0);
}
function clampForgeRegions(v, core = forgeCoreArea) {
  const n = Math.round(parseFloat(v));
  return Number.isFinite(n) ? Math.min(forgeRegionsMax(core), Math.max(1, n)) : 1;
}
// Side lengths in tiles of the regions in use: 3 is 65, 50, 50, or with the
// core area on 80, 65, 50.
function forgeRegionSizes() {
  return (forgeCoreArea ? [FORGE_CORE_REGION, ...FORGE_OTHER_REGIONS] : FORGE_OTHER_REGIONS).slice(0, forgeRegions);
}
// The virtual facility forge products run on in layout mode. One unit is one
// fully loaded projection area; the layout plan supplies the real forges.
facilityTypeById[FORGE_ARRAY_FACILITY] = {
  id: FORGE_ARRAY_FACILITY, name: 'Forge array areas', power: 0, cacheSlots: 1, virtual: true,
  iconFile: facilityTypeById.magic_spawner_2?.iconFile || 'magic_spawner_2.webp',
};

function clampForgeEff(v) {
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return FORGE_EFF.default;
  return Math.min(FORGE_EFF.max, Math.max(FORGE_EFF.min, Math.round(n * 100) / 100));
}

// Rewrite the forge recipes for the current setting. Returns true if they
// changed, in which case every cache built from recipe amounts is stale.
//
// Layout mode instead turns each forge recipe into a fuel-free converter on
// the virtual array facility, one unit per fully loaded area; the fuel and
// the forges come from the layout block.
function syncForgeEfficiency() {
  const layout = forgeLayoutMode && forgeLayoutsAvailable();
  const key = layout
    ? `layout:${forgeCoreArea ? 'core+' : ''}${forgeRegions}:${forgeWholeFuel ? 'whole' : 'pwm'}:${forgePureAreas ? 'pure' : 'shared'}`
    : forgeEfficiency;
  if (_appliedForgeEff === key) return false;
  const multi = forgeEfficiency > FORGE_EFF.singleMax;
  const rolls = window.RECIPES_DB?.forgeArrays?.rollsPerArea || 150;
  forgeRecipes.forEach(r => {
    const f = r.formation;
    delete r._forgeDrain;
    if (layout) {
      r.inputs = [{ itemId: f.sourceItem, amount: rolls }];
      r.outputs[0].amount = rolls;
      r.facilityId = FORGE_ARRAY_FACILITY;
      f.layoutFuelItem = f.fuelItem;
    } else {
      const perForge = Math.round(f.xiragenPerForge * forgeEfficiency * (f.efficiencyFactor || 1) * 1e6) / 1e6;
      r.inputs = [{ itemId: f.sourceItem, amount: perForge }];
      if (f.fuelItem) r.inputs.push({ itemId: f.fuelItem, amount: f.xiragenPerForge });
      r.outputs[0].amount = perForge;
      r.facilityId = multi ? f.multiFacility : f.singleFacility;
      delete f.layoutFuelItem;
    }
  });
  if (!layout && typeof _lastForgePlan !== 'undefined') _lastForgePlan = null;
  _appliedForgeEff = key;
  if (typeof invalidateGraphCache === 'function') invalidateGraphCache();
  if (typeof invalidateChainCache === 'function') invalidateChainCache();
  return true;
}

// Treat Xiranite from Forge as a raw resource: the Xiranite that Forges of the
// Sky make is taken as given. An item is either raw or made by recipes in the
// graph, never both, and Xiranite has other producers (Xiragen through a
// Transmuting Unit), so the item itself cannot be flagged raw without losing
// them. The forges are isolated instead, the way the Xiragen vents are: a raw
// resource of their own, "Xiranite (Forge)", which the forges' Xiranite
// recipes turn into Xiranite one for one, in place of their ingredients and
// gas environment. Nothing makes that resource, so the graph treats it as raw
// and every view lists it as one; it is capped by the Forge of the Sky
// facility limit (forgeXiraniteCap) rather than by a limit of its own. The
// plan then stops building the Carbon and Clean Water chain behind the forges.
// Their other recipes (Heavy Xiranite, Bumper-Rich) keep their inputs.
const FORGE_OF_THE_SKY_ID = 'xiranite_oven_1';
const XIRANITE_ID = 'item_xiranite_powder';
const FORGE_XIRANITE_ID = 'resource_forge_xiranite';
// Known by id only: it is not in itemsDB, so no picker offers it and no link
// indexes it.
itemById[FORGE_XIRANITE_ID] = {
  id: FORGE_XIRANITE_ID, name: 'Xiranite (Forge)', itemType: 'Resource',
  iconFile: itemById[XIRANITE_ID]?.iconFile, tier: itemById[XIRANITE_ID]?.tier || 1,
  isLiquid: false, asTarget: false, rawUnit: '/min',
};
let xiraniteAsRaw = false;
let _appliedXiraniteAsRaw = false;
const skyXiraniteRecipes = liveRecipesDB
  .filter(r => r.facilityId === FORGE_OF_THE_SKY_ID && (r.outputs || []).some(o => o.itemId === XIRANITE_ID))
  .map(recipe => ({
    recipe, inputs: recipe.inputs, hadGasEnv: 'gasEnv' in recipe, gasEnv: recipe.gasEnv,
    rawInputs: [{
      itemId: FORGE_XIRANITE_ID,
      amount: recipe.outputs.filter(o => o.itemId === XIRANITE_ID).reduce((s, o) => s + o.amount, 0),
    }],
  }));

// Xiranite per minute the forges can make as a raw resource: one forge's rate
// times the Forge of the Sky facility limit. Null when that is not limited.
function forgeXiraniteCap() {
  const limit = facilityLimits.find(f => f.gameFacilityId === FORGE_OF_THE_SKY_ID);
  const { recipe, rawInputs } = skyXiraniteRecipes[0] || {};
  if (!limit || !recipe || !Number.isFinite(Number(limit.cap))) return null;
  return calcRate(rawInputs[0].amount, recipe.craftingTime || 1) * Number(limit.cap);
}

// Rewrite those recipes for the current setting. Returns true if they changed,
// in which case every index and cache built from recipe inputs is stale.
function syncXiraniteAsRaw() {
  if (_appliedXiraniteAsRaw === xiraniteAsRaw) return false;
  skyXiraniteRecipes.forEach(({ recipe, inputs, rawInputs, hadGasEnv, gasEnv }) => {
    recipe.inputs = xiraniteAsRaw ? rawInputs : inputs;
    // 0, not absent: an absent tag falls back to the built-in environment table.
    if (xiraniteAsRaw) recipe.gasEnv = 0;
    else if (hadGasEnv) recipe.gasEnv = gasEnv;
    else delete recipe.gasEnv;
  });
  _appliedXiraniteAsRaw = xiraniteAsRaw;
  reindexRecipes();
  if (typeof invalidateGraphCache === 'function') invalidateGraphCache();
  if (typeof invalidateChainCache === 'function') invalidateChainCache();
  return true;
}

let _lastChangedProdId = null;  // item last touched by the user
let _infeasibleProdId  = null;  // item to highlight red on LP infeasible
let _prodSortable      = null;  // SortableJS instance for the production list

// Cap a raw resource starts at when first added to the panel, in /min.
// Ores reflect a typical mid-game outpost's yield; the three unmetered
// utilities (water, acid, Inergen) start effectively uncapped. Listed in
// RAW_DISPLAY_ORDER. Anything unlisted falls back to 100.
const RAW_DEFAULT_CAPS = {
  'item_originium_ore': 540,
  'item_quartz_sand':   240,
  'item_iron_ore':      120,
  'item_copper_ore':    510,
  'item_liquid_water':  999,
  'item_liquid_acid':   999,
  'item_gas_inert':     999,
  'resource_xiranite_gas_vent': 150,
};

const RAW_LIMIT_SCHEMA_VERSION = 2;
const XIRAGEN_VENT_ID = 'resource_xiranite_gas_vent';

// Recipe-pin schema. Before v1, a production entry's `recipeId` stored the
// *resolved* recipe — `addProductionItem` wrote `recipesByOutput[id][0]` even
// though the user had picked nothing — and "is this a pin?" was inferred by
// comparing that string against the current default. When new recipe data
// inserted a different first producer (the 1.4 gas chain moved the default
// producer of 24 items, Xiranite among them), every stored default silently
// became an explicit pin: builds got locked to the pre-gas recipe, and the
// bad pin propagated into shared URLs and the shipped default config.
//
// From v1 on, `recipeId` means strictly "user pinned this recipe" and is empty
// otherwise (`recipeFor` already falls back to the first producer). Legacy
// states carry no version marker and cannot be told apart from real pins, so
// their pins are dropped — no UI could produce one, hence every pin in a
// legacy state is an artifact of this bug.
const RECIPE_PIN_SCHEMA_VERSION = 1;

function migrateRecipePins(entries, schemaVersion) {
  if (Number(schemaVersion || 0) >= RECIPE_PIN_SCHEMA_VERSION) return remapRetiredPins(entries);
  return (Array.isArray(entries) ? entries : []).map(p => ({ ...p, recipeId: '' }));
}

// A pin on a retired recipe (e.g. an old per-tier forge recipe) moves to the
// recipe that replaced it.
function remapRetiredPins(entries) {
  return (Array.isArray(entries) ? entries : []).map(p => {
    const r = p.recipeId && recipeById[p.recipeId];
    return r?.retired ? { ...p, recipeId: recipeById[r.replacedBy] ? r.replacedBy : '' } : p;
  });
}

// Canonical display order for raw resources — used by the side nav list, the
// main-page usage bars, and the add-raw picker. Ores, then liquids, then gases.
// Anything not listed sorts last (alphabetically, as a fallback tiebreaker).
const RAW_DISPLAY_ORDER = [
  'item_originium_ore',          // Originium
  'item_quartz_sand',            // Amethyst
  'item_iron_ore',               // Ferrium
  'item_copper_ore',             // Cuprium
  'item_liquid_water',           // Water
  'item_liquid_acid',            // Acid
  'item_gas_inert',              // Inergen
  'resource_xiranite_gas_vent',  // Xiragen
];
const rawOrderIndex = id => {
  const i = RAW_DISPLAY_ORDER.indexOf(id);
  return i === -1 ? RAW_DISPLAY_ORDER.length : i;
};

// Raw limits used to store Xiragen as a vent count (1 == 20/min). Keep old
// saved states and shared URLs equivalent after changing the UI to throughput.
function migrateRawLimits(limits, schemaVersion) {
  const legacyVentUnits = Number(schemaVersion || 1) < RAW_LIMIT_SCHEMA_VERSION;
  return (Array.isArray(limits) ? limits : []).map(limit => {
    const copy = { ...limit };
    if (legacyVentUnits && copy.matId === XIRAGEN_VENT_ID)
      copy.cap = (Number(copy.cap) || 0) * 20;
    return copy;
  });
}

/* ═══════════════════════════════════════════════
   PERSISTENCE
═══════════════════════════════════════════════ */
const STORAGE_KEY = 'epc_v2';

// Debounced save — only writes to localStorage after 500ms of inactivity.
// Prevents expensive JSON serialization on every slider drag frame.
let _saveTimer = null;
function saveState() {
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(_doSave, 500);
}
function saveStateNow() {
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  _doSave();
}
function _doSave() {
  try {
    const autoSolve = document.getElementById('auto-solve-toggle')?.checked ?? true;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      production, rawLimits, facilityLimits, powerBatteries, depotItems,
      regionProfiles: regionStash,
      priceProfile: priceProfileId,
      priceOverrides: Object.fromEntries(priceProfiles.map(p => [p.id, priceOverrides(p.id)])),
      autoSolve, prioritizeUnsellable: prioritizeUnsellableOn(), outposts: outpostStateForSave(), outpostCost: outpostCostDefault, ...outpostOptionsForSave(),
      autoMetaTransfer, roundUpFacilities, forgeEfficiency, forgeLayoutMode, forgeRegions, forgeCoreArea, forgeWholeFuel,
      forgePureAreas, rebuildPhase, xiraniteAsRaw, defragSources,
      disabledRecipes: [...disabledRecipes],
      rawLimitSchemaVersion: RAW_LIMIT_SCHEMA_VERSION,
      recipePinSchemaVersion: RECIPE_PIN_SCHEMA_VERSION
    }));
    encodeStateToUrl();
  } catch (e) {}
}

/* ═══════════════════════════════════════════════
   URL STATE
   Side-pane config is encoded as readable hash params:
     #t=item:rate,item:rate!&pv=1&rl=mat:cap&ru=2&fl=fac:cap[:i]&b=mat:rate&as=0&oc=59688
   Append ! to a production entry to mark it locked.
   Append :recipe_id to a production entry to override the default recipe.
   Append :i to a facility entry to mark it integer-only (MIP solve).
   pv is the recipe-pin schema version; a link without it predates the fix for
   phantom pins, so its :recipe_id segments are dropped on decode.
   rp is the Rebuilding phase switched on in the Production panel, if any.
   pp is the active price profile and pr its edits against the bundled prices,
   as item:price, with item:- for a bundled item that was removed. Only the
   active profile travels; a link with pp but no pr means its bundled prices.
   om=0 turns Model outposts off and ou=1 has each outpost buy one product and
   each product sell to one outpost (mv, the retired Minimum viable plan, is
   ignored); sh, hp, dc and ot are the Outposts settings (outposts.js): hours
   between selling trips, the hoard period in days (0 off; none means 7),
   region:depot cap, and outpost:operator bonus:0 where Area Defense is not
   done:products it may not buy (the outpost id without its stm_ prefix, the
   products without item_, joined by "."). oc is the fixed outpost bill the summary uses
   while outposts are not modelled.
═══════════════════════════════════════════════ */
// Both deferred past loadPrices(), which they need to resolve against:
let _pendingSavedPrices = null; // { profileId, overrides: { profileId: diff } } from localStorage
let _pendingLinkPrices  = null; // { profileId, overrides: diff } from a link's pp/pr

function _fmtN(n) { return parseFloat(n.toFixed(3)).toString(); }
// _fmtN for display: the same digits, with thousands separators.
function _fmtRate(n) { return parseFloat(n.toFixed(3)).toLocaleString('en', { maximumFractionDigits: 3 }); }
function _fmtExportN(n) { return parseFloat(n.toFixed(6)).toString(); }

/* ── dr= bitmap codec ────────────────────────────────────────────────────────
   The disabled-recipe list is a bitmap over recipe indices rather than a list of
   them: one bit per recipe instead of ~3 characters each. Switching all 326
   recipes off is 55 characters here against roughly 940 as a base36 comma list,
   and the cost stays flat as the catalogue grows. 4096 bits is the reserved
   ceiling — 512 bytes, 683 characters at its absolute worst — which leaves room
   for more than ten times today's catalogue.

   Only bytes up to the highest set bit are emitted, so a few low indices still
   encode short; the flip side is that one recipe switched off near the end of
   the catalogue costs the full run of bytes up to it. */
const DR_BITMAP_BITS = 4096;
const _B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function _drBitmapEncode(indices) {
  const usable = indices.filter(i => i >= 0 && i < DR_BITMAP_BITS);
  if (!usable.length) return '';
  const bytes = new Uint8Array((Math.max(...usable) >> 3) + 1);
  usable.forEach(i => { bytes[i >> 3] |= 1 << (i & 7); });
  // base64url, unpadded — '=' would only be percent-encoded in a fragment.
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    const chars = (bytes.length - i);            // 1, 2 or 3 bytes left
    out += _B64URL[(n >> 18) & 63] + _B64URL[(n >> 12) & 63]
      + (chars > 1 ? _B64URL[(n >> 6) & 63] : '')
      + (chars > 2 ? _B64URL[n & 63] : '');
  }
  return out;
}

function _drBitmapDecode(s) {
  const indices = [];
  for (let i = 0; i < s.length; i += 4) {
    // Each 4 base64 chars carry 3 bytes; a trailing group of 2 or 3 carries 1 or 2.
    const q = [0, 1, 2, 3].map(k => _B64URL.indexOf(s[i + k] ?? ''));
    if (q[0] < 0 || q[1] < 0) break;             // malformed tail — stop cleanly
    const n = (q[0] << 18) | (q[1] << 12) | ((q[2] < 0 ? 0 : q[2]) << 6) | (q[3] < 0 ? 0 : q[3]);
    const bytes = [n >> 16 & 255, n >> 8 & 255, n & 255].slice(0, q[2] < 0 ? 1 : q[3] < 0 ? 2 : 3);
    bytes.forEach((b, bi) => {
      for (let bit = 0; bit < 8; bit++) {
        if (b & (1 << bit)) indices.push(((i >> 2) * 3 + bi) * 8 + bit);
      }
    });
  }
  return indices;
}

const ENDFIELD_CALC_BETA_URL = 'https://jambochen.github.io/endfield-calc/beta/';
const ENDFIELD_LAB_URL = 'https://endfield-calc.github.io/aef/list';

/* Build the public hash format consumed by endfield-calc beta.
   Its URL contract supports production targets, locked target constraints,
   recipe overrides, rounding/bin-fusion, power sustain, and gas coverage.
   Raw/facility limits and Metastorage settings live only in that app's
   origin-scoped localStorage, so they cannot be changed by a cross-origin link. */
function buildEndfieldCalcBetaUrl() {
  const params = new URLSearchParams();
  const targets = [];
  const recipeOverrides = [];

  production.forEach(p => {
    if (!itemById[p.id]) return;
    const rate = Number.isFinite(Number(p.rate)) ? Math.max(0, Number(p.rate)) : 0;
    targets.push(`${p.id}:${_fmtN(rate)}${p.locked ? 'l' : ''}`);

    const defaultRecipeId = recipesByOutput[p.id]?.[0]?.id || '';
    if (p.recipeId && p.recipeId !== defaultRecipeId && recipeById[p.recipeId]) {
      recipeOverrides.push(`${p.id}:${p.recipeId}`);
    }
  });

  if (targets.length) params.set('t', targets.join(','));
  if (recipeOverrides.length) params.set('r', recipeOverrides.join(','));
  if (roundUpFacilities) params.set('c', '1');

  // Both calculators use bin fusion and four gas-consuming facilities per
  // Gas Dispersing Unit by default. Emit only non-default values so links stay
  // compatible with beta's own serializer.
  const configuredMpv = typeof GAS_SUSTAIN_CONFIG !== 'undefined'
    ? GAS_SUSTAIN_CONFIG.machinesPerVaporizer
    : 4;
  const mpv = Number(configuredMpv) || 4;
  if (mpv !== 4) params.set('mpv', String(Math.max(1, Math.min(16, Math.round(mpv)))));

  const hash = params.toString();
  return ENDFIELD_CALC_BETA_URL + (hash ? `#${hash}` : '');
}

function openInEndfieldCalcBeta(event) {
  event?.preventDefault();
  event?.stopPropagation();
  window.open(buildEndfieldCalcBetaUrl(), '_blank', 'noopener,noreferrer');
}

/* EndfieldLab v11 accepts a readable repeated `o` query and rewrites it to its
   compressed `z` form after loading. Targets are exported as exact current
   outputs. Forge capacity and Auto Meta use its dedicated controls. Its raw
   resource control is all-or-nothing, so independently optional raw limits
   cannot be imported faithfully and are deliberately omitted. */
function buildEndfieldLabUrl() {
  const url = new URL(ENDFIELD_LAB_URL);

  production.forEach(p => {
    if (!itemById[p.id] || !p.id.startsWith('item_')) return;
    const rate = Number.isFinite(Number(p.rate)) ? Math.max(0, Number(p.rate)) : 0;
    if (rate <= 1e-9) return;
    // Keep enough precision for solutions sitting directly on a resource cap;
    // rounding a target upward to three decimals can make the import infeasible.
    url.searchParams.append('o', `${p.id.slice(5)}*${_fmtExportN(rate)}`);
  });

  facilityLimits.forEach(limit => {
    const cap = Number(limit.cap);
    if (limit.gameFacilityId !== 'xiranite_oven_1' || !Number.isFinite(cap) || cap < 0) return;
    // Type 13 is EndfieldLab's physical Forge machine limit.
    url.searchParams.append('o', `xiranite_oven_1*${_fmtN(cap)}**13`);
  });

  if (autoMetaTransfer) {
    // Type 14 enables EndfieldLab's automatic Valley IV Metastorage route.
    url.searchParams.append('o', 'domain_key_tundra*1**14');
  }

  url.searchParams.set('v', '11');
  return url.toString();
}

function openInEndfieldLab(event) {
  event?.preventDefault();
  event?.stopPropagation();
  window.open(buildEndfieldLabUrl(), '_blank', 'noopener,noreferrer');
}

function encodeStateToUrl() {
  try {
    const parts = [];

    if (production.length) {
      parts.push('t=' + production.map(p => {
        const defRecipe = recipesByOutput[p.id]?.[0]?.id || '';
        // A pin held under its rate by the current limits travels as the rate
        // it was pinned at (p.want, see holdRateToMax): the limits are in the
        // link too, so opening it holds the pin down again the same way.
        const safeRate = p.locked && p.want != null ? p.want
          : (p.maxRate && isFinite(p.maxRate)) ? Math.min(p.rate, p.maxRate) : p.rate;
        const key = itemIdxById.get(p.id)?.toString(36) ?? p.id;
        let s = key + ':' + _fmtN(safeRate);
        if (p.recipeId && p.recipeId !== defRecipe) s += ':' + p.recipeId;
        return p.locked ? s + '!' : s;
      }).join(','));
    }

    if (production.length) parts.push('pv=' + RECIPE_PIN_SCHEMA_VERSION);

    if (rawLimits.length) {
      parts.push('rl=' + rawLimits.map(r => {
        const key = itemIdxById.get(r.matId)?.toString(36) ?? r.matId;
        return key + ':' + r.cap;
      }).join(','));
      parts.push('ru=' + RAW_LIMIT_SCHEMA_VERSION);
    }

    if (facilityLimits.length)
      parts.push('fl=' + facilityLimits.map(f => {
        const key = facIdxById.get(f.gameFacilityId)?.toString(36) ?? f.gameFacilityId;
        return key + ':' + f.cap + (f.integerOnly ? ':i' : '');
      }).join(','));

    if (powerBatteries.length)
      parts.push('b=' + powerBatteries.map(b => {
        const key = itemIdxById.get(b.matId)?.toString(36) ?? b.matId;
        return key + ':' + _fmtN(b.rate);
      }).join(','));

    if (depotItems.length)
      parts.push('dp=' + depotItems.map(e => {
        const key = itemIdxById.get(e.matId)?.toString(36) ?? e.matId;
        // idx:rate[:stock] — stock is left off when the depot is unlimited.
        return key + ':' + _fmtN(e.ratePerMin) + (e.stock == null ? '' : ':' + _fmtN(e.stock));
      }).join(','));

    // Only the switched-off recipes travel, so this key is absent for everyone
    // who has not touched the Recipes tab. An id with no index cannot be placed
    // in the bitmap and is dropped; that only happens for a recipe the current
    // catalogue no longer has, which the link could not describe anyway.
    if (disabledRecipes.size) {
      const idx = [...disabledRecipes]
        .map(id => recipeIdxById.get(id))
        .filter(i => i !== undefined);
      if (idx.length) parts.push('dr=' + _drBitmapEncode(idx));
    }

    if (priceProfileId) {
      parts.push('pp=' + priceProfileId);
      const edits = Object.entries(priceOverrides(priceProfileId));
      if (edits.length)
        parts.push('pr=' + edits.map(([id, v]) => {
          const key = itemIdxById.get(id)?.toString(36) ?? id;
          return key + ':' + (v === null ? '-' : _fmtN(v));
        }).join(','));
    }

    const autoSolve = document.getElementById('auto-solve-toggle')?.checked ?? true;
    parts.push('as=' + (autoSolve ? '1' : '0'));
    if (prioritizeUnsellableOn()) parts.push('pu=1');
    if (autoMetaTransfer) parts.push('mt=1');
    if (roundUpFacilities) parts.push('c=1');
    if (rebuildPhase != null) parts.push('rp=' + rebuildPhase);
    if (xiraniteAsRaw) parts.push('xr=1');
    if (defragSources) parts.push('df=1');
    if (forgeEfficiency !== FORGE_EFF.default) parts.push('fe=' + forgeEfficiency);
    if (forgeLayoutMode) parts.push('fm=1');
    if (forgeRegions !== 1) parts.push('fr=' + forgeRegions);
    if (forgeCoreArea) parts.push('fc=1');
    if (!forgeWholeFuel) parts.push('fw=0');
    if (!forgePureAreas) parts.push('fa=0');
    encodeOutpostParams(parts);
    if (outpostCostDefault) parts.push('oc=' + outpostCostDefault);

    history.replaceState(null, '', parts.length ? '#' + parts.join('&') : location.pathname + location.search);
  } catch (e) {}
}

// The `t=` parameter (production targets) of a shared link or of the default
// config. Shared by decodeStateFromUrl and the Production panel's Default button.
function _decodeProductionParam(t, pv) {
  const decoded = String(t || '').split(',').filter(Boolean).map(seg => {
    const locked = seg.endsWith('!');
    if (locked) seg = seg.slice(0, -1);
    const f = seg.split(':');                          // [id_or_idx, rate, recipe_id?]
    const id = f[0].includes('_') ? f[0] : (itemsDB[parseInt(f[0], 36)]?.id ?? f[0]);
    // Empty means "no pin" — recipeFor() falls back to the first producer.
    // Never materialise the default here, or it re-becomes a phantom pin
    // the next time the recipe data changes which producer comes first.
    return { id, recipeId: f[2] || '', rate: parseFloat(f[1]) || 0, locked, optimized: false };
  }).filter(p => itemById[p.id]);
  return migrateRecipePins(decoded, pv);
}

// A hash's key=value pairs.
function _hashParams(hash) {
  const map = {};
  decodeURIComponent(String(hash || '').replace(/^#/, '')).split('&').forEach(part => {
    const eq = part.indexOf('=');
    if (eq >= 0) map[part.slice(0, eq)] = part.slice(eq + 1);
  });
  return map;
}
// A token that is either a full item/facility ID or a base36 index.
function _resolveItemId(tok) {
  return tok.includes('_') ? tok : (itemsDB[parseInt(tok, 36)]?.id ?? tok);
}
function _resolveFacId(tok) {
  return tok.includes('_') ? tok : (gameFacilities[parseInt(tok, 36)]?.id ?? tok);
}

// The side-pane panels a hash describes (see REGION PROFILES for the set),
// read without touching the live state. A key the hash leaves out comes back
// undefined where a link is silent about it (production, raw limits, facility
// limits, batteries, prioritise-unsellable) and at its off value where a link
// without it means off (depot, Meta transfer, Rebuilding phase).
function _decodePanels(map) {
  const panels = {};
  if (map.t) panels.production = _decodeProductionParam(map.t, map.pv);
  if (map.rl) {
    panels.rawLimits = migrateRawLimits(map.rl.split(',').filter(Boolean).map(seg => {
      const [tok, cap] = seg.split(':');
      return { matId: _resolveItemId(tok), cap: parseFloat(cap) || 0 };
    }).filter(r => r.matId), map.ru);
  }
  if (map.fl) {
    panels.facilityLimits = map.fl.split(',').filter(Boolean).map(seg => {
      const parts = seg.split(':');
      const gfid = _resolveFacId(parts[0]), cap = parts[1], flag = parts[2];
      const ft = facilityTypeById[gfid];
      const parsedCap = parseFloat(cap);
      return { id: uid(), gameFacilityId: gfid, name: ft?.name || gfid, cap: isNaN(parsedCap) ? 1 : parsedCap, integerOnly: flag === 'i' };
    }).filter(f => f.gameFacilityId);
  }
  panels.depotItems = normalizeDepot((map.dp || '').split(',').filter(Boolean).map(seg => {
    const [tok, rate, stock] = seg.split(':');
    return { matId: _resolveItemId(tok), ratePerMin: parseFloat(rate) || 0,
             stock: stock === undefined ? null : parseFloat(stock) };
  }));
  if (map.b) {
    panels.powerBatteries = map.b.split(',').filter(Boolean).map(seg => {
      const [tok, rate] = seg.split(':');
      return { matId: _resolveItemId(tok), rate: parseFloat(rate) || 0 };
    }).filter(b => b.matId);
  }
  if (map.pu !== undefined) panels.prioritizeUnsellable = map.pu === '1';
  panels.autoMetaTransfer = map.mt === '1';
  panels.rebuildPhase = rebuildPhaseByNo(map.rp)?.phase ?? null;
  // The region's outpost profile, like mt: a link without sh, hp, dc or ot
  // has the defaults. Without oc the fixed bill is left as it is.
  panels.outposts = decodeOutpostParams(map);
  if (map.oc != null) panels.outpostCost = parseFloat(map.oc) || 0;
  return panels;
}

function decodeStateFromUrl(hash = location.hash) {
  try {
    if (!hash || hash.length <= 1) return false;
    const map = _hashParams(hash);
    // Require at least one recognised side-pane key (also rejects old #s= base64 URLs)
    if (!map.t && !map.rl && !map.fl && !map.b && !map.dr && !map.dp && !map.pp && !map.pr && map.as === undefined && map.mt === undefined && map.c === undefined && !map.oc && !map.om && !map.ou && !map.sh && map.hp === undefined && !map.dc && !map.ot && map.fe === undefined && map.fm === undefined && map.fr === undefined && map.fc === undefined && map.fw === undefined && map.fa === undefined) return false;

    // A link without `dr` describes an all-recipes-enabled build, so this has to
    // clear any filter already in effect rather than leave it standing. An index
    // past the end of the catalogue is dropped — recipes can be retired.
    setDisabledRecipes(
      _drBitmapDecode(map.dr || '').map(i => recipesDB[i]?.id).filter(Boolean));

    // The panels: what the link says replaces what is there; what it is
    // silent about stays. A link without `dp` describes an empty depot, and
    // one without mt or rp has those off, so those always apply.
    const panels = _decodePanels(map);
    if (panels.production) production = panels.production;
    if (panels.rawLimits) rawLimits = panels.rawLimits;
    if (panels.facilityLimits) facilityLimits = panels.facilityLimits;
    depotItems = panels.depotItems;
    if (panels.powerBatteries) powerBatteries = panels.powerBatteries;

    // Links from before price profiles carry neither key and say nothing about
    // prices, so the saved ones stay in effect for them.
    if (map.pp || map.pr) {
      const overrides = {};
      (map.pr || '').split(',').filter(Boolean).forEach(seg => {
        const [tok, v] = seg.split(':');
        const id = _resolveItemId(tok);
        if (!itemById[id]) return;
        if (v === '-') overrides[id] = null;
        else if (Number.isFinite(parseFloat(v))) overrides[id] = parseFloat(v);
      });
      _pendingLinkPrices = { profileId: map.pp || '', overrides };
    }

    if (map.as !== undefined) {
      const tog = document.getElementById('auto-solve-toggle');
      if (tog) tog.checked = map.as !== '0';
    }
    if (panels.prioritizeUnsellable !== undefined) {
      const tog = document.getElementById('prioritize-unsellable-toggle');
      if (tog) tog.checked = panels.prioritizeUnsellable;
    }
    autoMetaTransfer = panels.autoMetaTransfer;
    roundUpFacilities = map.c === '1';
    // Like mt and c: a link without rp has no Rebuilding phase switched on.
    rebuildPhase = panels.rebuildPhase;
    _phaseDisplaced = {};
    xiraniteAsRaw = map.xr === '1';
    syncXiraniteAsRaw();
    defragSources = map.df === '1';
    // Like mt and c: a link without fe describes the default setting.
    forgeEfficiency = map.fe != null ? clampForgeEff(map.fe) : FORGE_EFF.default;
    forgeLayoutMode = map.fm === '1';
    forgeCoreArea = map.fc === '1';   // before fr: it sets how many regions there are
    forgeRegions = map.fr != null ? clampForgeRegions(map.fr) : 1;
    forgeWholeFuel = map.fw !== '0';
    forgePureAreas = map.fa !== '0';
    syncForgeEfficiency();
    // Like fe: a link without om has outposts modelled; without ou, One item
    // per outpost is off.
    applyOutpostOptions({ outpostsOn: map.om !== '0', outpostUnique: map.ou === '1' });
    applyOutpostState(panels.outposts);
    if (panels.outpostCost != null) outpostCostDefault = panels.outpostCost;

    return true;
  } catch (e) { return false; }
}

const VISITED_KEY = 'epc_visited';
const VERSION_KEY  = 'epc_version';
// Set once forge layouts have been switched on for this browser (see
// loadState): saves from before they left beta come back with them on, once,
// and a user who turns them off afterwards keeps that choice.
const FORGE_LAYOUT_ON_KEY = 'epc_forge_layouts_on';
// The app version is the game version the data was scraped from
// (recipes.json "gameVersion", written by extract_recipes.py from the dump's
// time_version_* windows). The fallback covers assets generated before that
// field existed.
const APP_VERSION  = window.RECIPES_DB?.gameVersion || '1.7';
{ const el = document.getElementById('app-version'); if (el) el.textContent = `v${APP_VERSION}`; }

/* The version-gated default config lives in initialization.json as a single
   readable hash string ("config"), the same format as a shared link (parsed by
   decodeStateFromUrl). To change the default: build a config in the app, copy
   its URL, and paste the hash into initialization.json — no code change needed.
   "regions" holds the starting side pane of each region other than the one
   "config" is on, in the same format (see REGION PROFILES).

   Because APP_VERSION follows the game version, regenerating the assets from a
   newer game's dump re-applies this default to every returning user (replacing
   their saved build) with no code change. Update initialization.json in the
   same change so they land on a config made for that version. Its base36
   item/facility indices stay valid across regenerations (the extractor only
   appends), unless the blacklist removes something ahead of them. */

function _applyStateSnapshot(s) {
  if (Array.isArray(s.production))
    production = migrateRecipePins(s.production, s.recipePinSchemaVersion);
  if (Array.isArray(s.rawLimits))
    rawLimits = migrateRawLimits(s.rawLimits, s.rawLimitSchemaVersion);
  if (Array.isArray(s.facilityLimits)) facilityLimits = s.facilityLimits;
  if (Array.isArray(s.powerBatteries)) powerBatteries = s.powerBatteries;
  depotItems = normalizeDepot(s.depotItems);
  // Always applied, never "only if present": a half-restored recipe filter would
  // silently solve a different graph than the state being loaded describes.
  setDisabledRecipes(s.disabledRecipes);
  applyOutpostState(s.outposts);
  if (s.outpostCost != null) outpostCostDefault = s.outpostCost;
  applyOutpostOptions(s);
  if (s.autoMetaTransfer != null) autoMetaTransfer = !!s.autoMetaTransfer;
  if (s.roundUpFacilities != null) roundUpFacilities = !!s.roundUpFacilities;
  rebuildPhase = rebuildPhaseByNo(s.rebuildPhase)?.phase ?? null;
  _phaseDisplaced = {};
  xiraniteAsRaw = !!s.xiraniteAsRaw;
  syncXiraniteAsRaw();
  defragSources = !!s.defragSources;
  forgeEfficiency = s.forgeEfficiency != null ? clampForgeEff(s.forgeEfficiency) : FORGE_EFF.default;
  forgeLayoutMode = !!s.forgeLayoutMode;
  forgeCoreArea = !!s.forgeCoreArea;
  forgeRegions = s.forgeRegions != null ? clampForgeRegions(s.forgeRegions) : 1;
  forgeWholeFuel = s.forgeWholeFuel !== false;
  forgePureAreas = s.forgePureAreas !== false;
  syncForgeEfficiency();
  const tog = document.getElementById('auto-solve-toggle');
  if (tog) tog.checked = s.autoSolve !== false;
  const puTog = document.getElementById('prioritize-unsellable-toggle');
  if (puTog && s.prioritizeUnsellable != null) puTog.checked = !!s.prioritizeUnsellable;
  const metaTog = document.getElementById('auto-meta-toggle');
  if (metaTog) metaTog.checked = autoMetaTransfer;
  const ceilTog = document.getElementById('round-facilities-toggle');
  if (ceilTog) ceilTog.checked = roundUpFacilities;
}

/* ═══════════════════════════════════════════════
   REGION PROFILES
   Each region has a side pane of its own: production targets (with the
   Rebuilding phase and the Prioritise Unsellable and Auto Meta Transfer
   switches that sit in that panel), raw resource limits, depot, facility
   limits and power consumption. Switching region (setRegion) puts the one
   being left away in regionStash and brings the other's back, so nothing set
   up for one region is touched by working on the other. Prices were already
   per region (see PRICES), and so are the outpost settings (the Outposts
   dialog, and the fixed outpost bill used when outposts are not modelled).
   Everything else — auto-solve, the Advanced Settings, the recipe switches —
   is shared.

   The live state is always the active region's, and is what a link carries.
   regionStash holds the regions that are not active, and is saved with the
   rest in localStorage. A region with nothing stashed starts from its default
   in initialization.json: "config" for the region that names, "regions" for
   the others (the same hash format, panel keys only).
═══════════════════════════════════════════════ */
let regionStash = {};   // { regionId: panels } for every region but the active one

function emptyRegionPanels() {
  return { production: [], rawLimits: [], facilityLimits: [], powerBatteries: [], depotItems: [],
           rebuildPhase: null, autoMetaTransfer: false, prioritizeUnsellable: false,
           outposts: null, outpostCost: OUTPOST_COST_DEFAULT };
}
function captureRegionPanels() {
  return { production, rawLimits, facilityLimits, powerBatteries, depotItems,
           rebuildPhase, autoMetaTransfer, prioritizeUnsellable: !!prioritizeUnsellableOn(),
           outposts: outpostStateForSave(), outpostCost: outpostCostDefault };
}
// Make `panels` the live side pane. The caller re-renders and re-solves.
function applyRegionPanels(panels) {
  const p = { ...emptyRegionPanels(), ...panels };
  production = p.production;
  rawLimits = p.rawLimits;
  facilityLimits = p.facilityLimits;
  powerBatteries = p.powerBatteries;
  depotItems = normalizeDepot(p.depotItems);
  rebuildPhase = rebuildPhaseByNo(p.rebuildPhase)?.phase ?? null;
  _phaseDisplaced = {};
  autoMetaTransfer = !!p.autoMetaTransfer;
  applyOutpostState(p.outposts);
  outpostCostDefault = Number.isFinite(Number(p.outpostCost)) ? Number(p.outpostCost) : OUTPOST_COST_DEFAULT;
  const puTog = document.getElementById('prioritize-unsellable-toggle');
  if (puTog) puTog.checked = !!p.prioritizeUnsellable;
  tempPinnedId = null;
  if (typeof _lastMetastorageItem !== 'undefined') _lastMetastorageItem = null;
}

// initialization.json, fetched once.
let _initConfig = null;
function loadInitConfig() {
  return _initConfig ||= fetch('initialization.json?v=' + (window.APP_BUILD || ''))
    .then(r => (r.ok ? r.json() : null)).catch(() => null);
}
// The hash a region starts from, or '' if initialization.json has none for it.
async function regionDefaultHash(id) {
  const data = await loadInitConfig();
  const own = _hashParams(data?.config || '').pp || defaultPriceProfileId();
  return (own === id ? data?.config : data?.regions?.[id]) || '';
}
// A region's starting side pane: its default, or failing that just its raw
// limits.
async function regionDefaultPanels(id) {
  const hash = await regionDefaultHash(id);
  if (hash) return { ...emptyRegionPanels(), ..._decodePanels(_hashParams(hash)) };
  const region = regionProfile(id);
  return { ...emptyRegionPanels(), rawLimits: region ? regionRawLimits(region) : [] };
}

// The stash is read back on every load path, like the saved prices below: a
// refresh arrives through a link, and a link only describes the active
// region. The saved state's own panels belong to the region it was saved on;
// initPriceProfiles drops whichever entry turns out to be the active region,
// since the live state (from the link, or from this same save) is that one.
function _readSavedRegions() {
  regionStash = {};
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (!s) return;
    const fix = p => ({
      ...emptyRegionPanels(),
      production: migrateRecipePins(p.production, s.recipePinSchemaVersion),
      rawLimits: migrateRawLimits(p.rawLimits, s.rawLimitSchemaVersion),
      facilityLimits: Array.isArray(p.facilityLimits) ? p.facilityLimits : [],
      powerBatteries: Array.isArray(p.powerBatteries) ? p.powerBatteries : [],
      depotItems: normalizeDepot(p.depotItems),
      rebuildPhase: p.rebuildPhase ?? null,
      autoMetaTransfer: !!p.autoMetaTransfer,
      prioritizeUnsellable: !!p.prioritizeUnsellable,
      outposts: p.outposts && typeof p.outposts === 'object' ? p.outposts : null,
      outpostCost: p.outpostCost != null ? Number(p.outpostCost) || 0 : OUTPOST_COST_DEFAULT,
    });
    Object.entries(s.regionProfiles || {}).forEach(([id, p]) => {
      if (p && typeof p === 'object') regionStash[id] = fix(p);
    });
    if (s.priceProfile && Array.isArray(s.production)) regionStash[s.priceProfile] = fix(s);
  } catch (e) { regionStash = {}; }
}

// Saved prices apply on every load path, not just the localStorage one: every
// save also writes the URL hash, so a refresh always arrives through a link, and
// a link only describes the profile it was made on (the default config none).
function _readSavedPrices() {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (s?.priceOverrides && typeof s.priceOverrides === 'object')
      _pendingSavedPrices = { profileId: s.priceProfile || '', overrides: s.priceOverrides };
    // Before profiles, the whole price map was saved on its own.
    else if (s?.prices && typeof s.prices === 'object')
      _pendingSavedPrices = { profileId: '', legacyPrices: s.prices };
  } catch (e) {}
}

// Runs once loadPrices() and loadState() have both settled. A link's prices
// win for the profile it names; every other profile keeps its saved edits.
function initPriceProfiles() {
  const saved = _pendingSavedPrices || {};
  const savedOverrides = saved.overrides
    || (saved.legacyPrices ? { [defaultPriceProfileId()]: saved.legacyPrices } : {});
  priceProfiles.forEach(p => applyPriceOverrides(p.id, savedOverrides[p.id]));
  let active = saved.profileId;
  if (_pendingLinkPrices) {
    active = priceProfiles.some(p => p.id === _pendingLinkPrices.profileId)
      ? _pendingLinkPrices.profileId : defaultPriceProfileId();
    applyPriceOverrides(active, _pendingLinkPrices.overrides);
  }
  selectPriceProfile(active);
  _pendingSavedPrices = _pendingLinkPrices = null;
  // The live side pane is this region's; only the others stay stashed.
  delete regionStash[priceProfileId];
}

async function loadState() {
  _readSavedPrices();
  _readSavedRegions();
  if (decodeStateFromUrl()) return; // URL hash takes priority over localStorage

  // Version-gated default: any user whose stored version differs from the
  // current app version — brand-new visitors and users upgrading from an
  // older version alike — is shown this version's default config, replacing
  // any prior saved build. Once v1.4 is stored, returning users load their save.
  if (localStorage.getItem(VERSION_KEY) !== APP_VERSION) {
    localStorage.setItem(VERSION_KEY, APP_VERSION);
    localStorage.setItem(VISITED_KEY, '1');
    regionStash = {};   // every region starts over from this version's defaults
    localStorage.setItem(FORGE_LAYOUT_ON_KEY, '1');   // the default config has them on
    try {
      const data = await loadInitConfig();
      if (data?.config) decodeStateFromUrl(data.config);
    } catch (e) {}
    return;
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) _applyStateSnapshot(JSON.parse(raw));
  } catch (e) {}
  // Forge layouts left beta on by default; a save from before then has them
  // off only because they were. Turn them on once, with their options.
  if (!localStorage.getItem(FORGE_LAYOUT_ON_KEY)) {
    localStorage.setItem(FORGE_LAYOUT_ON_KEY, '1');
    forgeLayoutMode = true;
    forgeWholeFuel = true;
    forgePureAreas = true;
    syncForgeEfficiency();
  }
}

/* LP adapter (isHighsReady, setHighsInstance, compileLP, solveLP) → solver_pipeline.js § 1 */

/* ═══════════════════════════════════════════════
   HELPERS
═══════════════════════════════════════════════ */
function uid() { return Math.random().toString(36).substr(2, 8); }
function autoSolveOn() { return document.getElementById('auto-solve-toggle')?.checked; }
function prioritizeUnsellableOn() { return document.getElementById('prioritize-unsellable-toggle')?.checked; }

// Toggle handlers yield a paint before starting HiGHS. Rapid clicks collapse
// into one solve, and an in-progress yielded Meta scan is invalidated at once.
let _controlSolveTimer = null;
function scheduleControlSolve(pinAll = !autoSolveOn()) {
  clearTimeout(_controlSolveTimer);
  _controlSolveTimer = setTimeout(() => {
    _controlSolveTimer = null;
    runSolver(false, pinAll);
  }, 60);
}
function handleAutoSolveToggle() {
  tempPinnedId = null;
  clearTimeout(_controlSolveTimer); _controlSolveTimer = null;
  clearTimeout(_settleTimer);
  if (typeof cancelScheduledSolverWork === 'function') cancelScheduledSolverWork();
  saveState();
  if (typeof renderSolveProblem === 'function') renderSolveProblem();
  if (autoSolveOn()) scheduleControlSolve(false);
  else renderProducts();
}
function handleAutoMetaToggle() {
  autoMetaTransfer = !!document.getElementById('auto-meta-toggle')?.checked;
  _lastMetastorageItem = null;
  // soloMaxRate supplies ub_net_X guards to the main LP. Those maxima differ
  // when a TTV-funded input is available, so neither direction may reuse the
  // other mode's cached bounds.
  if (typeof invalidateMaxCache === 'function') invalidateMaxCache();
  clearTimeout(_controlSolveTimer); _controlSolveTimer = null;
  clearTimeout(_settleTimer);
  if (typeof cancelScheduledSolverWork === 'function') cancelScheduledSolverWork();
  saveStateNow();
  scheduleControlSolve(!autoSolveOn());
}
function handleXiraniteRawToggle() {
  xiraniteAsRaw = !!document.getElementById('xiranite-raw-toggle')?.checked;
  clearTimeout(_controlSolveTimer); _controlSolveTimer = null;
  clearTimeout(_settleTimer);
  if (typeof cancelScheduledSolverWork === 'function') cancelScheduledSolverWork();
  syncXiraniteAsRaw();
  _lastGraph = null; _lastFacilityCounts = null; _lastPlacementCounts = null;
  recomputeAllMax();
  saveStateNow();
  renderAll();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}
// Only the views read it, so the last solve is simply drawn again.
function handleDefragToggle() {
  defragSources = !!document.getElementById('defrag-toggle')?.checked;
  saveStateNow();
  renderUsagePanel(_lastPlanAggregates, false);
}
function handlePrioritizeUnsellableToggle() {
  tempPinnedId = null;
  clearTimeout(_controlSolveTimer); _controlSolveTimer = null;
  if (typeof cancelScheduledSolverWork === 'function') cancelScheduledSolverWork();
  saveState();
  scheduleControlSolve(!autoSolveOn());
}

function markInfeasibleItem(id) {
  _infeasibleProdId = id || null;
  document.querySelectorAll('.prod-item-row[data-prod-id]').forEach(row => {
    const on = row.dataset.prodId === id;
    row.querySelector('.prod-slider')?.classList.toggle('infeasible', on);
    row.querySelector('.icon-btn:not(.del)')?.classList.toggle('infeasible', on);
  });
}
function fmt(n) {
  if (n === undefined || n === null || isNaN(n)) return '—';
  return (n < 0 ? '-' : '') + Math.abs(n).toLocaleString('en', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}
// A filled bottle or canister carries its *empty* container's art — the dump
// ships one icon per container for every fill, so all eleven Amethyst Bottle
// fills are byte-identical files. Those items carry a fillIcon, and the fluid
// gets composited over the container the way the game draws it. Everything else
// stays a single <img>, so the common path costs nothing.
function iconImgHTML(iconFile, fillIcon, cls = 'mat-icon', attrs = '') {
  if (!iconFile) return '';
  const ERR = `onerror="this.style.visibility='hidden'"`;
  const src = f => `assets/icons/items/${f}`;
  if (!fillIcon) return `<img src="${src(iconFile)}" class="${cls}" ${attrs} ${ERR}>`;
  // attrs (title, inline style) go on the wrapper so they cover the whole tile,
  // including the part the overlay sits on.
  return `<span class="icon-fill-stack ${cls}" ${attrs}>`
    + `<img src="${src(iconFile)}" ${ERR}>`
    + `<img src="${src(fillIcon)}" class="icon-fill" ${ERR}>`
    + `</span>`;
}
function itemIconHTML(itemOrId, cls = 'mat-icon', attrs = '') {
  const it = typeof itemOrId === 'string' ? itemById[itemOrId] : itemOrId;
  return it ? iconImgHTML(it.iconFile, it.fillIcon, cls, attrs) : '';
}
function icon(id) {
  const it = itemById[id];
  if (!it) return '';
  return itemIconHTML(it, 'mat-icon', `title="${_esc(it.name)}"`);
}
function rawMaterialDisplayName(itemOrId) {
  const item = typeof itemOrId === 'string' ? itemById[itemOrId] : itemOrId;
  return item?.rawLimitName || item?.name || (typeof itemOrId === 'string' ? itemOrId : '');
}
// Rarity class for anything that paints itself by an item's tier (production
// rows, raw-limit rows, recipe ingredient slots). Sets --rarity via CSS.
function rarityClass(itemOrId) {
  const item = typeof itemOrId === 'string' ? itemById[itemOrId] : itemOrId;
  return `rar-t${Math.min(5, Math.max(1, Number(item?.tier) || 1))}`;
}

function facIcon(typeId) {
  const file = facilityTypeById[typeId]?.iconFile || `${typeId}.webp`;
  return `<img src="assets/icons/facilities/${file}" class="mat-icon" onerror="this.style.visibility='hidden'">`;
}
function prodEntry(id) { return production.find(p => p.id === id); }
function isFixed(p) { return p.locked || p.id === tempPinnedId; }

/* ═══════════════════════════════════════════════
   RECIPE CHAIN HELPERS
   All cost/chain logic works directly from recipesDB.
   No per-item cost objects stored in state.
═══════════════════════════════════════════════ */

// Per-unit inputs for an item given a specific recipe.
function recipeCosts(recipe, outputId) {
  const out = (recipe.outputs || []).find(o => o.itemId === outputId);
  const perUnit = (out && out.amount > 0) ? out.amount : 1;
  const costs = {};
  (recipe.inputs || []).forEach(i => { costs[i.itemId] = i.amount / perUnit; });
  return costs;
}

// Get the chosen recipe for a production entry (first recipe by default).
function recipeFor(p) {
  if (p.recipeId && recipeById[p.recipeId]) return recipeById[p.recipeId];
  const recipes = recipesByOutput[p.id] || [];
  return recipes[0] || null;
}

function invalidateChainCache() { invalidateMaxCache(); }

/* ═══════════════════════════════════════════════
   PANEL COLLAPSE / TABS / SIDE PANE
═══════════════════════════════════════════════ */
// Fold or open a side-pane panel, and remember it: the markup's own state
// (Production open, the rest folded) is only where a first visit starts.
// index.html puts the remembered ones back on load.
const SIDE_PANELS_KEY = 'epc_side_panels';
function togglePanel(id) {
  const panel = document.getElementById(id);
  if (!panel) return;
  const collapsed = panel.classList.toggle('collapsed');
  try {
    const saved = JSON.parse(localStorage.getItem(SIDE_PANELS_KEY)) || {};
    saved[id] = collapsed;
    localStorage.setItem(SIDE_PANELS_KEY, JSON.stringify(saved));
  } catch (e) {}
}

// The workspace ('main') is always on screen. Prices, Recipes and Saved are
// dialogs over it: switchTab('prices') opens one, switchTab('main') closes it.
let _modalReturnFocus = null;
function switchTab(t) {
  const modal = t === 'main' ? null : document.getElementById('page-' + t);
  const wasOpen = document.querySelector('.page.modal.open');
  document.querySelectorAll('.page.modal').forEach(el => el.classList.toggle('open', el === modal));
  document.querySelectorAll('.top-btn[data-tab]').forEach(el => el.classList.toggle('active', el.dataset.tab === t));
  document.body.classList.toggle('modal-open', !!modal);
  // Inert the page behind an open dialog, or lift that before focus returns
  // to the opener below (an inert element cannot take focus).
  syncSidePaneInert();
  closePriceSearch();
  if (t === 'prices') renderPricesTab();
  if (t === 'recipes') renderRecipesTab();
  if (t === 'outposts') renderOutpostsTab();
  if (t === 'saved') renderSavedTab();
  if (t === 'forge' && typeof renderForgePlan === 'function') renderForgePlan();
  if (modal) {
    if (!wasOpen) _modalReturnFocus = document.activeElement;
    // Focus the dialog itself: focusing the search box would pop its
    // dropdown open, and the close button would show a focus ring.
    const panel = modal.querySelector('.body-area');
    if (panel) { panel.tabIndex = -1; panel.focus({ preventScroll: true }); }
  } else if (wasOpen) {
    _modalReturnFocus?.focus?.({ preventScroll: true });
    _modalReturnFocus = null;
  }
  const app = document.querySelector('.app');
  if (app && window.matchMedia('(max-width: 1100px)').matches) app.classList.remove('side-mobile-open');
  syncSidePaneInert();
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  // Esc first closes an open search dropdown (focus stays in its input), then
  // the dialog.
  const open = openSearchPortal();
  if (open) { open.dd.style.display = 'none'; return; }
  if (document.querySelector('.page.modal.open')) switchTab('main');
  else if (SIDE_OVERLAY_MQ.matches && document.querySelector('.app.side-mobile-open')) toggleSidePane();
});

// Below 1100px the side pane is an off-canvas drawer. While it is closed it is
// inert, so Tab does not walk through its controls off screen.
const SIDE_OVERLAY_MQ = window.matchMedia('(max-width: 1100px)');
function syncSidePaneInert() {
  const app = document.querySelector('.app');
  const side = document.querySelector('.side-pane');
  if (!app || !side) return;
  const drawerOpen = SIDE_OVERLAY_MQ.matches && app.classList.contains('side-mobile-open');
  side.inert = SIDE_OVERLAY_MQ.matches && !drawerOpen;
  // A search list open on the pane's input goes with it.
  const open = side.inert && openSearchPortal();
  if (open && side.contains(open.input)) open.dd.style.display = 'none';
  // An open dialog or drawer keeps Tab to itself: the page behind it is inert.
  // The drawer leaves the top nav live, since its toggle closes the drawer.
  const modal = !!document.querySelector('.page.modal.open');
  const nav = document.querySelector('header.top-nav');
  const main = document.getElementById('page-main');
  const workspace = document.querySelector('#page-main main.body-area');
  const footer = document.querySelector('.app-footer');
  if (nav) nav.inert = modal;
  if (main) main.inert = modal;
  if (workspace) workspace.inert = drawerOpen;
  if (footer) footer.inert = modal || drawerOpen;
  document.querySelector('.side-toggle')?.setAttribute('aria-expanded',
    String(SIDE_OVERLAY_MQ.matches ? drawerOpen : !app.classList.contains('side-collapsed')));
}
SIDE_OVERLAY_MQ.addEventListener?.('change', syncSidePaneInert);

function toggleSidePane() {
  const app = document.querySelector('.app');
  if (!app) return;
  const focusInPane = !!document.querySelector('.side-pane')?.contains(document.activeElement);
  if (SIDE_OVERLAY_MQ.matches) app.classList.toggle('side-mobile-open');
  else app.classList.toggle('side-collapsed');
  syncSidePaneInert();
  // The drawer closed with focus inside it (now inert, so focus would fall to
  // the page): hand it back to the toggle that opened it.
  if (focusInPane && SIDE_OVERLAY_MQ.matches && !app.classList.contains('side-mobile-open'))
    document.querySelector('.side-toggle')?.focus({ preventScroll: true });
}

/* ═══════════════════════════════════════════════
   RAW RESOURCE LIMITS PANEL
═══════════════════════════════════════════════ */
// The header tag says what the limits are right now: a region's preset (from
// rawLimitProfiles in recipes.json: the summed output of every mineral bed in
// that region at full purity), or Custom once any of them differs from one.
// It only reports; the region toggle (setRegion) is what loads a preset.
function renderRawProfileTag() {
  const tag = document.getElementById('raw-profile-tag');
  if (!tag) return;
  const profiles = window.RECIPES_DB?.rawLimitProfiles || [];
  tag.hidden = !profiles.length;
  const region = profiles.find(rawLimitsAre);
  // A preset is named with the game version its figures are from: "Wuling 1.7".
  tag.textContent = region ? [region.name, region.gameVersion].filter(Boolean).join(' ') : 'Custom';
  tag.classList.toggle('custom', !region);
  if (region?.color) tag.style.setProperty('--region', region.color);
  else tag.style.removeProperty('--region');
  tag.title = region
    ? `The full output of every mineral bed in ${region.name}`
    : 'Edited by hand. Pick a region in the top bar to load its limits.';
}

function setRawLimitCap(i, value) {
  if (!rawLimits[i]) return;
  rawLimits[i].cap = +value;
  invalidateChainCache();
  renderRawProfileTag(); saveStateNow(); recomputeMaxForRaw(); renderProducts();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

function renderResources() {
  renderRawProfileTag();
  const el = document.getElementById('res-list');
  el.innerHTML = '';
  if (!rawLimits.length) {
    el.innerHTML = '<div class="empty-state" style="font-size:11px;">No limits set — LP treats all raw resources as unlimited</div>';
    document.getElementById('res-pill').textContent = '0';
    return;
  }
  rawLimits
    .map((rl, ri) => ({ rl, ri }))
    .sort((a, b) => rawOrderIndex(a.rl.matId) - rawOrderIndex(b.rl.matId))
    .forEach(({ rl, ri }) => {
    const it = itemById[rl.matId];
    if (!it) return;
    const d = document.createElement('div');
    d.className = `item-row rar-edge ${rarityClass(it)}`;
    d.style.gridTemplateColumns = 'auto 1fr 72px auto auto';
    d.style.gap = '0.375rem';
    d.innerHTML = `${icon(rl.matId)}<span class="item-name">${rawMaterialDisplayName(it)}</span>
      <input class="num-input" type="number" value="${rl.cap}" min="0"
        onchange="setRawLimitCap(${ri}, this.value)">
      <span class="prod-max-label">${it.rawUnit || '/min'}</span>
      <button class="icon-btn del" onclick="delRawLimit(${ri})">✕</button>`;
    el.appendChild(d);
  });
  document.getElementById('res-pill').textContent = rawLimits.length;
}

function delRawLimit(i) {
  rawLimits.splice(i, 1);
  invalidateChainCache();
  renderResources(); saveStateNow(); recomputeMaxForRaw(); renderProducts();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

/* ═══════════════════════════════════════════════
   DEPOT PANEL
   Pre-crafted stock the plan may draw on. Only the per-minute rate reaches the
   LP (as a capped supply, like a raw material); the quantity drives the
   time-to-empty readout.
═══════════════════════════════════════════════ */

// "1d 3h 2m" from minutes. Days and hours are dropped once they are zero so the
// common short cases stay short.
function _fmtDuration(minutes) {
  if (!isFinite(minutes) || minutes <= 0) return null;
  const total = Math.floor(minutes);
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h || d) parts.push(`${h}h`);
  parts.push(`${m}m`);
  return parts.join(' ');
}

// Restore depot entries from any saved shape, dropping unknown items so a state
// written against different item data cannot smuggle a phantom supply into the LP.
function normalizeDepot(list) {
  return (Array.isArray(list) ? list : [])
    .filter(e => e && itemById[e.matId])
    .map(e => ({
      matId: e.matId,
      stock: (e.stock == null || !isFinite(e.stock) || e.stock < 0) ? null : Number(e.stock),
      ratePerMin: Math.max(0, Number(e.ratePerMin) || 0),
    }));
}

function depotDrainLabel(entry) {
  const rate = Number(entry.ratePerMin) || 0;
  // No quantity tracked — the LP already treats the supply as unlimited, so say
  // so rather than leaving the line blank.
  if (entry.stock == null) return 'Infinite Supply';
  if (!(rate > 0)) return 'Not drawn — set a rate';
  const txt = _fmtDuration(entry.stock / rate);
  return txt ? `Empties in ${txt}` : 'Empty';
}

function renderDepot() {
  const el = document.getElementById('depot-list');
  if (!el) return;
  // Column captions only make sense once there is a row under them.
  document.getElementById('depot-head')?.toggleAttribute('hidden', !depotItems.length);
  el.innerHTML = '';
  if (!depotItems.length) {
    el.innerHTML = '<div class="empty-state" style="font-size:11px;">No depot stock — add an item the plan may draw from</div>';
    document.getElementById('depot-pill').textContent = '0';
    return;
  }
  depotItems.forEach((entry, di) => {
    const it = itemById[entry.matId];
    if (!it) return;
    const d = document.createElement('div');
    d.className = `depot-row ${rarityClass(it)}`;
    const drain = depotDrainLabel(entry);
    d.innerHTML = `
      <div class="depot-main">
        ${icon(entry.matId)}<span class="item-name">${it.name}</span>
        <input class="num-input depot-stock" type="number" min="0" placeholder="∞"
          title="Stock on hand. Leave empty for an unlimited depot."
          value="${entry.stock == null ? '' : entry.stock}"
          onchange="setDepotStock(${di}, this.value)">
        <input class="num-input depot-rate" type="number" min="0" step="any"
          title="Rate the plan may draw this item from the depot"
          value="${entry.ratePerMin}"
          onchange="setDepotRate(${di}, this.value)">
        <span class="prod-max-label">/min</span>
        <button class="icon-btn del" onclick="delDepotItem(${di})">✕</button>
      </div>
      <div class="depot-sub">${drain || ''}</div>`;
    el.appendChild(d);
  });
  document.getElementById('depot-pill').textContent = depotItems.length;
}

// Stock is presentation-only, so it needs no solve — just a re-render for the
// time-to-empty line and a save.
function setDepotStock(i, value) {
  const raw = String(value).trim();
  const n = parseFloat(raw);
  depotItems[i].stock = raw === '' || !isFinite(n) || n < 0 ? null : n;
  saveStateNow();
  renderDepot();
}

function setDepotRate(i, value) {
  depotItems[i].ratePerMin = Math.max(0, parseFloat(value) || 0);
  applyDepotChange();
}

function delDepotItem(i) {
  depotItems.splice(i, 1);
  applyDepotChange();
}

// The rate is a supply constraint, so any change to it re-solves exactly like a
// raw or facility limit does.
function applyDepotChange() {
  invalidateChainCache();
  renderDepot(); saveStateNow(); recomputeMaxForRaw(); renderProducts();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

function getDepotPortal() {
  let el = document.getElementById('depot-portal');
  if (!el) {
    el = document.createElement('div');
    el.id = 'depot-portal';
    el.className = 'mat-search-dropdown';
    el.style.cssText = 'position:fixed;z-index:9999;display:none;';
    document.body.appendChild(el);
  }
  return el;
}

function filterDepotSearch() {
  const input = document.getElementById('new-depot-input'); if (!input) return;
  const dd = getDepotPortal();
  const q = input.value.trim().toLowerCase();
  const taken = new Set(depotItems.map(e => e.matId));
  // Anything the chain can consume is fair game — unlike raw limits this is not
  // restricted to forced raws, since the whole point is stocked intermediates.
  const available = itemsDB
    .filter(it => !taken.has(it.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const matches = q ? available.filter(it => it.name.toLowerCase().includes(q)) : available;
  dd.innerHTML = matches.length
    ? matches.slice(0, 20).map(it =>
        `<div class="mat-search-item" onmousedown="pickDepotItem('${it.id}')">${itemIconHTML(it)}<span>${it.name}</span></div>`).join('')
    : '<div class="mat-search-empty">No matching items</div>';
  dd.style.display = 'block';
  positionPortal(dd, input);
}

function closeDepotSearch() {
  const dd = document.getElementById('depot-portal');
  if (dd) dd.style.display = 'none';
}

function pickDepotItem(matId) {
  const input = document.getElementById('new-depot-input'); if (input) input.value = '';
  closeDepotSearch();
  if (depotItems.find(e => e.matId === matId)) return;
  depotItems.push({ matId, stock: null, ratePerMin: 0 });
  applyDepotChange();
}

function positionPortal(dd, anchor) {
  syncSearchPortalA11y(dd, anchor);
  const rect = anchor.getBoundingClientRect();
  const ddH  = dd.offsetHeight || 280;
  const pad  = 8;
  // Flipped up, a side-pane list stops at the pane's top, below the top nav.
  const pane = anchor.closest('.side-pane');
  const topLimit = pane ? Math.max(0, pane.getBoundingClientRect().top) : 0;
  const spaceBelow = window.innerHeight - rect.bottom - pad;
  const spaceAbove = rect.top - topLimit - pad;
  dd.style.left  = rect.left + 'px';
  dd.style.width = rect.width + 'px';
  if (spaceBelow < ddH && spaceAbove > spaceBelow) {
    const h = Math.min(ddH, spaceAbove);
    dd.style.top       = (rect.top - h - 3) + 'px';
    dd.style.maxHeight = h + 'px';
  } else {
    dd.style.top       = (rect.bottom + 3) + 'px';
    dd.style.maxHeight = Math.max(60, spaceBelow) + 'px';
  }
}

// The search dropdowns are fixed-position portals on <body> (so the panels'
// overflow cannot clip them), placed once when they open. Keep the open one
// on its input while anything scrolls or the window resizes, and close it
// once its input has scrolled out of its pane.
const SEARCH_PORTALS = [
  ['prod-portal', 'new-prod-input'], ['raw-portal', 'new-raw-input'],
  ['depot-portal', 'new-depot-input'], ['ft-portal', 'new-fac-name'],
  ['bat-portal', 'power-bat-input'], ['price-portal', 'price-search-input'],
];
// The open list, preferring the one whose input has focus.
function openSearchPortal() {
  let first = null;
  for (const [portalId, inputId] of SEARCH_PORTALS) {
    const dd = document.getElementById(portalId);
    if (dd && dd.style.display !== 'none' && dd.style.display !== '') {
      const input = document.getElementById(inputId);
      if (input && input === document.activeElement) return { dd, input };
      first ||= { dd, input };
    }
  }
  return first;
}
// A list lives while its input has focus: Tab or a click elsewhere closes it.
// Picks run on mousedown, before the input blurs, so they still land. A press
// inside the list itself (its scrollbar) keeps it open.
let _searchPortalPress = false;
document.addEventListener('pointerdown', e => {
  _searchPortalPress = !!e.target.closest?.('.mat-search-dropdown');
}, true);
document.addEventListener('pointerup', () => { _searchPortalPress = false; }, true);
document.addEventListener('focusout', e => {
  const entry = SEARCH_PORTALS.find(([, inputId]) => e.target.id === inputId);
  const dd = entry && document.getElementById(entry[0]);
  if (!dd || _searchPortalPress || (e.relatedTarget && dd.contains(e.relatedTarget))) return;
  dd.style.display = 'none';
});
function followSearchPortal(e) {
  const open = openSearchPortal();
  if (!open || !open.input || (e && e.target === open.dd)) return;
  const r = open.input.getBoundingClientRect();
  const pane = open.input.closest('.side-pane, .modal-body');
  const box = pane ? pane.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  // Also gone: an input off screen sideways (the drawer slid away) or in an
  // inert pane (the closed drawer).
  if (!r.height || r.bottom <= box.top || r.top >= box.bottom
      || r.right <= 0 || r.left >= window.innerWidth || open.input.closest('[inert]')) {
    open.dd.style.display = 'none'; return;
  }
  open.dd.style.maxHeight = '';
  positionPortal(open.dd, open.input);
}
document.addEventListener('scroll', followSearchPortal, { capture: true, passive: true });
window.addEventListener('resize', () => followSearchPortal(), { passive: true });

// One keyboard model for every search dropdown: ArrowDown / ArrowUp move the
// highlighted option, Enter picks it (or the only match), Esc closes (above).
// The options keep their own mousedown handlers, so a pick runs the same code
// either way. The input is announced as a combobox owning a listbox.
function syncSearchPortalA11y(dd, input) {
  if (!dd.id || !input) return;
  dd.setAttribute('role', 'listbox');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', dd.id);
  dd.querySelectorAll('.mat-search-item').forEach((it, i) => {
    it.setAttribute('role', 'option');
    it.id = `${dd.id}-opt-${i}`;
  });
  // The list was re-rendered (typing): the old highlight is gone.
  const active = dd.querySelector('.mat-search-item.active');
  if (active) input.setAttribute('aria-activedescendant', active.id);
  else input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-expanded', String(dd.style.display !== 'none'));
  if (!dd._a11yObs) {
    // Every close path just hides the list; keep aria-expanded in step.
    dd._a11yObs = new MutationObserver(() => {
      const shown = dd.style.display !== 'none' && dd.style.display !== '';
      input.setAttribute('aria-expanded', String(shown));
      if (!shown) {
        input.removeAttribute('aria-activedescendant');
        dd.querySelector('.mat-search-item.active')?.classList.remove('active');
      }
    });
    dd._a11yObs.observe(dd, { attributes: true, attributeFilter: ['style'] });
  }
}
document.addEventListener('keydown', e => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
  const open = openSearchPortal();
  if (!open || e.target !== open.input || e.isComposing) return;
  const items = [...open.dd.querySelectorAll('.mat-search-item')];
  if (!items.length) return;
  const cur = items.findIndex(it => it.classList.contains('active'));
  if (e.key === 'Enter') {
    const pick = cur >= 0 ? items[cur] : items.length === 1 ? items[0] : null;
    if (!pick) return;
    e.preventDefault();
    pick.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    return;
  }
  e.preventDefault();
  const next = e.key === 'ArrowDown'
    ? (cur + 1) % items.length
    : (cur <= 0 ? items.length : cur) - 1;
  if (cur >= 0) items[cur].classList.remove('active');
  items[next].classList.add('active');
  items[next].scrollIntoView({ block: 'nearest' });
  open.input.setAttribute('aria-activedescendant', items[next].id);
});

function getRawPortal() {
  let el = document.getElementById('raw-portal');
  if (!el) { el = document.createElement('div'); el.id = 'raw-portal'; el.className = 'mat-search-dropdown'; el.style.cssText = 'position:fixed;z-index:9999;display:none;'; document.body.appendChild(el); }
  return el;
}
function filterRawSearch() {
  const input = document.getElementById('new-raw-input'); if (!input) return;
  const dd = getRawPortal();
  const q = input.value.trim().toLowerCase();
  const limited = new Set(rawLimits.map(rl => rl.matId));
  const available = itemsDB
    .filter(it => forcedRawSet.has(it.id) && !limited.has(it.id))
    .sort((a, b) => rawOrderIndex(a.id) - rawOrderIndex(b.id));
  const matches = q ? available.filter(it => rawMaterialDisplayName(it).toLowerCase().includes(q)) : available;
  dd.innerHTML = matches.length
    ? matches.slice(0, 20).map(it => `<div class="mat-search-item" onmousedown="pickRawLimit('${it.id}')">${itemIconHTML(it)}<span>${rawMaterialDisplayName(it)}</span></div>`).join('')
    : '<div class="mat-search-empty">No raw materials to add</div>';
  dd.style.display = 'block';
  positionPortal(dd, input);
}
function closeRawSearch() { const dd = document.getElementById('raw-portal'); if (dd) dd.style.display = 'none'; }
function pickRawLimit(matId) {
  const input = document.getElementById('new-raw-input'); if (input) input.value = '';
  closeRawSearch();
  if (rawLimits.find(rl => rl.matId === matId)) return;
  rawLimits.push({ matId, cap: RAW_DEFAULT_CAPS[matId] ?? 100 });
  invalidateChainCache();
  renderResources(); saveStateNow(); recomputeMaxForRaw(); renderProducts();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

/* ═══════════════════════════════════════════════
   FACILITY LIMITS PANEL
═══════════════════════════════════════════════ */
function renderFacilities() {
  const el = document.getElementById('fac-list');
  el.innerHTML = '';
  if (!facilityLimits.length) {
    el.innerHTML = '<div class="empty-state" style="font-size:11px;">No facility limits set — LP treats all facilities as unlimited</div>';
    document.getElementById('fac-pill').textContent = '0';
    return;
  }
  facilityLimits.forEach((f, fi) => {
    const d = document.createElement('div');
    d.className = 'item-row';
    d.style.gridTemplateColumns = 'auto 1fr auto auto auto auto';
    d.style.gap = '0.375rem';
    const intOn = !!f.integerOnly;
    const tsTip = 'Time-share: one unit runs several recipes by time-slicing → ⌈total load⌉ units (fewer). Off (default): one recipe per dedicated unit, counts kept whole so they fit the cap.';
    d.innerHTML = `${facIcon(f.gameFacilityId)}<span class="item-name">${f.name}</span>
      <input class="num-input" type="number" value="${f.cap}" min="0" step="1"
        title="Max units of this facility the LP may use"
        onchange="facilityLimits[${fi}].cap=Math.max(0,+this.value);saveStateNow();recomputeMaxForFacility('${f.gameFacilityId}');renderProducts();if(autoSolveOn())runSolver();else runSolver(false,true)">
      <span style="font-size:0.75rem;color:var(--text3);font-weight:600;white-space:nowrap;" title="${tsTip}">⇄</span>
      <label class="tog-wrap" onclick="event.stopPropagation()" title="${tsTip}">
        <input type="checkbox" class="tog-cb" ${intOn ? 'checked' : ''} onchange="facilityLimits[${fi}].integerOnly=this.checked;saveStateNow();recomputeMaxForFacility('${f.gameFacilityId}');renderProducts();if(autoSolveOn())runSolver();else runSolver(false,true)">
        <span class="tog-track"></span>
      </label>
      <button class="icon-btn del" onclick="delFacLimit(${fi})">✕</button>`;
    el.appendChild(d);
  });
  document.getElementById('fac-pill').textContent = facilityLimits.length;
}

function delFacLimit(i) {
  const typeId = facilityLimits[i]?.gameFacilityId;
  facilityLimits.splice(i, 1);
  if (typeId) recomputeMaxForFacility(typeId);
  renderFacilities(); renderProducts(); saveStateNow();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}


function getFacTypePortal() {
  let el = document.getElementById('ft-portal');
  if (!el) { el = document.createElement('div'); el.id = 'ft-portal'; el.className = 'mat-search-dropdown'; el.style.cssText = 'position:fixed;z-index:9999;display:none;'; document.body.appendChild(el); }
  return el;
}
// Facility types referenced anywhere in the recipe chain of the current
// production list — not just the final-step recipe per target, but every
// intermediate too. Uses the same graph builder as runSolver so the
// dropdown lists exactly what the solver will actually consume.
function chainFacilityTypes() {
  if (!production.length) return new Set();
  const overrides = productionRecipeOverrides();
  let graph;
  try { graph = getCachedBipartiteGraph(production.map(p => p.id), overrides); }
  catch (e) { return new Set(); }
  const out = new Set();
  graph.recipeNodes.forEach(r => { if (r.facilityId) out.add(r.facilityId); });
  graph.itemNodes.forEach((info, itemId) => {
    if (!info.isRawMaterial && !forcedRawSet.has(itemId)) return;
    const source = rawMaterialSourcesDB[itemId];
    if (source?.facilityId) out.add(source.facilityId);
  });
  if (powerBatteries.some(b => (b.rate || 0) > 0)) out.add('power_station_1');
  return out;
}

function filterFacTypeSearch() {
  const input = document.getElementById('new-fac-name'); if (!input) return;
  const dd = getFacTypePortal();
  const q = input.value.trim().toLowerCase();
  const usedTypeIds = new Set(facilityLimits.map(f => f.gameFacilityId));
  const referenced = chainFacilityTypes();
  let available = gameFacilities.filter(ft => referenced.has(ft.id) && !usedTypeIds.has(ft.id));
  if (q) available = available.filter(ft => (ft.name||'').toLowerCase().includes(q));
  dd.innerHTML = available.length
    ? available.map(ft => `<div class="mat-search-item" onmousedown="pickFacType('${ft.id}')"><img src="assets/icons/facilities/${ft.id}.webp" class="mat-icon"><span>${ft.name||ft.id}</span></div>`).join('')
    : '<div class="mat-search-empty">No facility types to add</div>';
  dd.style.display = 'block';
  positionPortal(dd, input);
}
function closeFacTypeSearch() { const dd = document.getElementById('ft-portal'); if (dd) dd.style.display = 'none'; }
function pickFacType(typeId) {
  const input = document.getElementById('new-fac-name'); if (input) input.value = '';
  closeFacTypeSearch();
  const ft = facilityTypeById[typeId];
  if (!ft || facilityLimits.some(f => f.gameFacilityId === typeId)) return;
  facilityLimits.push({ id: uid(), name: ft.name || typeId, gameFacilityId: typeId, cap: 1, integerOnly: false });
  recomputeMaxForFacility(typeId);
  renderFacilities(); renderProducts(); saveStateNow();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

/* ═══════════════════════════════════════════════
   PRODUCTION PANEL
═══════════════════════════════════════════════ */
let tempPinnedId = null;

/* Max-rate cache (_maxCache, _singleMaxMap, solveItemMax, solveMaxForItem, recomputeMax*) → solver_pipeline.js § 2 */

function getProdPortal() {
  let el = document.getElementById('prod-portal');
  if (!el) { el = document.createElement('div'); el.id = 'prod-portal'; el.className = 'mat-search-dropdown'; el.style.cssText = 'position:fixed;z-index:9999;display:none;'; document.body.appendChild(el); }
  return el;
}
function filterProdSearch() {
  const input = document.getElementById('new-prod-input'); if (!input) return;
  const dd = getProdPortal();
  const q = input.value.trim().toLowerCase();
  const inProd = new Set(production.map(p => p.id));
  const available = itemsDB.filter(it => isTargetItem(it.id) && !inProd.has(it.id));
  const matches = (q ? available.filter(it => it.name.toLowerCase().includes(q)) : available)
    .sort((a, b) => priceOf(b.id) - priceOf(a.id));
  dd.innerHTML = matches.length
    ? matches.slice(0, 20).map(it => `<div class="mat-search-item" onmousedown="pickProdMat('${it.id}')">${itemIconHTML(it)}<span>${it.name}</span></div>`).join('')
    : '<div class="mat-search-empty">No matching items</div>';
  dd.style.display = 'block';
  positionPortal(dd, input);
}
function closeProdSearch() { const dd = document.getElementById('prod-portal'); if (dd) dd.style.display = 'none'; }
function pickProdMat(id) {
  const input = document.getElementById('new-prod-input'); if (input) input.value = '';
  closeProdSearch();
  addProductionItem(id);
}
/* ── Exclusion Zone Rebuilding phases ─────────────────────────────────────────
   One toggle per phase (rebuildPhases in recipes.json), at most one on at a
   time. A phase draws a fixed amount per minute and anything beyond it only
   fills the time-gated depot, so switching one on adds its products to the
   production list pinned at exactly that rate, on top of whatever is already
   there. Switching it off takes them out again, and picking another phase
   swaps one set for the other. The phase stays on (rebuildPhase, saved and
   carried in links as rp) while the user edits around it, until its last
   product is removed or the whole list is replaced.
   Default restores the targets of the default configuration
   (initialization.json), replacing the whole list, and with them the phase
   that configuration has on (or none). Limits, batteries and prices are left
   alone by both. */
// The Exclusion Zone is rebuilt in Wuling: the phase toggles only show there.
// The row's Default button belongs to every region and stays.
const REBUILD_PHASE_REGION = 'wuling';
let rebuildPhase = null;      // phase number that is switched on, or null
// A target the user already had that a phase took over: { id: { rate, locked } },
// put back when the phase goes. Only for this visit: a reload forgets it, and
// the phase then simply removes the product.
let _phaseDisplaced = {};

function rebuildPhaseByNo(no) {
  return (window.RECIPES_DB?.rebuildPhases || []).find(ph => ph.phase === Number(no)) || null;
}
// A phase read from a link or a saved state, or left behind by the user
// deleting its products, only counts while one of its products is listed.
function syncRebuildPhase() {
  const ph = rebuildPhase == null ? null : rebuildPhaseByNo(rebuildPhase);
  if (!ph || !Object.keys(ph.perMinute).some(id => prodEntry(id))) {
    rebuildPhase = null;
    _phaseDisplaced = {};
  }
}

function renderPhaseButtons() {
  const wrap = document.getElementById('phase-btns');
  if (!wrap) return;
  const phases = window.RECIPES_DB?.rebuildPhases || [];
  if (!wrap.childElementCount) {                    // data is static; build once
    const row = document.getElementById('phase-row');
    if (row) row.style.display = phases.length ? '' : 'none';
    wrap.innerHTML = phases.map(ph => {
      const goods = Object.entries(ph.perMinute)
        .map(([id, rate]) => `${itemById[id]?.name || id} ${_fmtN(rate)}/min`).join(', ');
      const tip = `Phase ${ph.phase} · ${ph.name}${ph.repeatable ? ' (repeatable)' : ''}: ${goods}`;
      return `<button type="button" class="phase-btn" data-phase="${ph.phase}" title="${_esc(tip)}"
        onclick="toggleRebuildPhase(${ph.phase})">${ph.phase}</button>`;
    }).join('');
  }
  syncRebuildPhase();
  const here = priceProfileId === REBUILD_PHASE_REGION;
  wrap.hidden = !here;
  const label = document.getElementById('phase-label');
  if (label) label.hidden = !here;
  wrap.querySelectorAll('.phase-btn').forEach(btn => {
    const on = Number(btn.dataset.phase) === rebuildPhase;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

// Shared tail for anything that adds, removes or replaces production targets
// wholesale.
function _productionChanged() {
  invalidateMaxCache();
  invalidateChainCache();
  _lastGraph = null; _lastFacilityCounts = null; _lastPlacementCounts = null;
  recomputeAllMax();
  saveStateNow();
  renderAll();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

// `phase` is the Rebuilding phase the new list comes with, if any (the default
// configuration can carry one); it is dropped if the list has none of its
// products.
function _replaceProduction(entries, phase = null) {
  production = entries;
  rebuildPhase = rebuildPhaseByNo(phase)?.phase ?? null;
  _phaseDisplaced = {};
  syncRebuildPhase();
  _productionChanged();
}

// The phase that is on goes off; any other comes on in its place.
function toggleRebuildPhase(no) {
  const prev = rebuildPhase == null ? null : rebuildPhaseByNo(rebuildPhase);
  const next = prev?.phase === Number(no) ? null : rebuildPhaseByNo(no);
  if (!prev && !next) return;
  // Out: what the outgoing phase listed and the incoming one does not.
  Object.keys(prev?.perMinute || {}).forEach(id => {
    if (next && id in next.perMinute) return;
    const was = _phaseDisplaced[id];
    delete _phaseDisplaced[id];
    const i = production.findIndex(p => p.id === id);
    if (i < 0) return;
    if (was) { Object.assign(production[i], was, { optimized: false }); delete production[i].want; }
    else {
      production.splice(i, 1);
      if (tempPinnedId === id) tempPinnedId = null;
    }
  });
  // In: the incoming phase's products, pinned at its rates. One the list
  // already has is taken over where it stands rather than added twice.
  Object.entries(next?.perMinute || {}).forEach(([id, rate]) => {
    if (!itemById[id]) return;
    const p = prodEntry(id);
    if (!p) { production.push({ id, recipeId: '', rate, locked: true, optimized: false }); return; }
    if (!(prev && id in prev.perMinute)) _phaseDisplaced[id] = { rate: p.want ?? p.rate, locked: p.locked };
    Object.assign(p, { rate, locked: true, optimized: false });
    delete p.want;
    if (tempPinnedId === id) tempPinnedId = null;
  });
  rebuildPhase = next ? next.phase : null;
  _productionChanged();
}

async function loadDefaultProduction() {
  try {
    // The active region's own default (see REGION PROFILES).
    const map = _hashParams(await regionDefaultHash(priceProfileId));
    if (map.t == null) return;
    _replaceProduction(_decodeProductionParam(map.t, map.pv), map.rp);
  } catch (e) {
    logS('Could not load the default configuration', 'err');
  }
}

// Empties the Production list, and with it any Rebuilding phase.
function clearProduction() {
  if (!production.length) return;
  tempPinnedId = null;
  _replaceProduction([]);
}

function addProductionItem(id) {
  if (production.find(p => p.id === id)) return;
  const recipes = recipesByOutput[id] || [];
  if (!recipes.length) return;
  // No recipeId: the item is unpinned, so the solver is free to spend a shared
  // facility cap (e.g. Forge of the Sky) on whichever producer is cheaper.
  const p = { id, recipeId: '', rate: 0, locked: false, optimized: false };
  production.push(p);   // push first so prodEntry(id) works inside solveMaxForItem
  invalidateMaxCache();
  recomputeMax(p);
  invalidateChainCache();
  _lastGraph = null; _lastFacilityCounts = null; _lastPlacementCounts = null;
  renderAll();
  // recomputeMax above only publishes the cheap facility-count estimate. The
  // exact bound is computed in runSolver's singleMaxRate phase, so without this
  // the new row keeps the estimate until some unrelated action happens to kick
  // off a solve. Same trigger every other panel mutation uses.
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}
function removeFromProduction(id) {
  const idx = production.findIndex(p => p.id === id);
  if (idx < 0) return;
  production.splice(idx, 1);
  if (tempPinnedId === id) tempPinnedId = null;
  delete _phaseDisplaced[id];
  syncRebuildPhase();
  invalidateChainCache();
  _lastGraph = null; _lastFacilityCounts = null; _lastPlacementCounts = null;
  renderAll();
  // Removing a target frees the capacity it held, so the remaining rows' bounds
  // are stale until the next solve.
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}
function toggleProdLock(id) {
  const p = prodEntry(id);
  if (!p) return;
  delete p.want;   // pinning or unpinning by hand settles on the rate shown
  if (tempPinnedId === id) {
    // Temp-pinned → promote to permanent lock (don't unpin)
    tempPinnedId = null;
    p.locked = true;
    p.optimized = false;
  } else if (p.locked) {
    // Permanently locked → unpin
    p.locked = false;
    p.optimized = false;
  } else {
    // Free → permanently lock
    p.locked = true;
    p.optimized = false;
  }
  // Always do a full renderProducts so the button icon/class updates immediately.
  renderProducts();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

function setSliderFill(slider) {
  const min = +slider.min || 0, max = +slider.max || 1;
  const pct = max > min ? ((+slider.value - min) / (max - min)) * 100 : 0;
  slider.style.setProperty('--fill', pct.toFixed(2) + '%');
}

// During a slider drag the packer runs in lite mode (cached crucible bins).
// scheduleSettle debounces a final FULL solve after input stops so the crucible
// packing settles to the exact rates — robust to any input source (mouse,
// keyboard, pointer released off-window).  Resetting on each input + cancelling
// on pointerdown means the full solve fires only once, after the user is done.
//
// The settled pass also canonicalises and repacks the result. SETTLE_DELAY is
// sized so that
// "let go then immediately re-grab" lands its pointerdown (which clears the
// timer) BEFORE the settle fires.  pointerdown also flips _dragging, so the
// fire-time guard skips a settle that races a fresh grab.
const SETTLE_DELAY = 320;
let _settleTimer = null;
function settleNow() {
  clearTimeout(_settleTimer); _settleTimer = null;
  clearTimeout(_controlSolveTimer); _controlSolveTimer = null;
  if (typeof cancelScheduledSolverWork === 'function') cancelScheduledSolverWork();
  if (autoSolveOn()) runSolver(false);
  else { renderProducts(); runSolver(false, true); }
}
function scheduleSettle() {
  clearTimeout(_settleTimer);
  _settleTimer = setTimeout(() => {
    _settleTimer = null;
    if (!_dragging) settleNow();   // skip if a re-grab is already in progress
  }, SETTLE_DELAY);
}

// The forge-efficiency slider in the Advanced Settings panel. Dragging snaps
// to the preset layouts and only previews the value; releasing it re-solves.
const FORGE_EFF_SNAP = 0.12;
function snapForgeEff(v) {
  const n = clampForgeEff(v);
  const p = (FORGE_EFF.presets || []).find(p => Math.abs(p.value - n) <= FORGE_EFF_SNAP);
  return p ? p.value : n;
}
function forgeEffCaption(v) {
  const p = (FORGE_EFF.presets || []).find(p => Math.abs(p.value - v) < 0.005);
  const kind = v > FORGE_EFF.singleMax ? 'Bipolar Forges' : 'single Forges';
  return p ? `${p.name} · ${kind}` : kind;
}
function showForgeEff(v) {
  const num = document.getElementById('forge-eff-num');
  const cap = document.getElementById('forge-eff-caption');
  if (num && document.activeElement !== num) num.value = v.toFixed(2);
  if (cap) cap.textContent = forgeEffCaption(v);
}
function renderForgeEff() {
  const input = document.getElementById('forge-eff');
  if (!input) return;
  if (!input.dataset.ready) {
    input.min = FORGE_EFF.min; input.max = FORGE_EFF.max; input.step = 0.01;
    const num = document.getElementById('forge-eff-num');
    if (num) { num.min = FORGE_EFF.min; num.max = FORGE_EFF.max; num.step = 0.01; }
    const marks = document.getElementById('forge-eff-marks');
    if (marks) marks.innerHTML = (FORGE_EFF.presets || [])
      .map(p => `<option value="${p.value}" label="${_esc(p.name)}"></option>`).join('');
    input.dataset.ready = '1';
  }
  input.value = forgeEfficiency;
  showForgeEff(forgeEfficiency);
}
function onForgeEffInput(el) {
  const v = snapForgeEff(el.value);
  showForgeEff(v);
}
// `exact` (typed into the box): keep the value as entered, only clamped.
// Otherwise (the slider): snap to a nearby preset layout.
function setForgeEfficiency(v, exact = false) {
  const next = exact ? clampForgeEff(v) : snapForgeEff(v);
  // The box still has focus while its change event runs, so showForgeEff
  // would skip it; write the clamped value back here.
  const num = document.getElementById('forge-eff-num');
  if (num) num.value = next.toFixed(2);
  if (next === forgeEfficiency) { renderForgeEff(); return; }
  forgeEfficiency = next;
  syncForgeEfficiency();
  _lastGraph = null; _lastFacilityCounts = null; _lastPlacementCounts = null;
  recomputeAllMax();
  saveStateNow();
  renderAll();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

// Forge layout mode controls, under the efficiency slider. In layout mode the
// slider has no effect, so it is disabled and says so.
function renderForgeLayoutControls() {
  const row = document.getElementById('forge-layout-row');
  if (!row) return;
  row.hidden = !forgeLayoutsAvailable();
  const tog = document.getElementById('forge-layout-toggle');
  if (tog) tog.checked = forgeLayoutMode;
  const opts = document.getElementById('forge-layout-opts');
  if (opts) opts.hidden = !forgeLayoutMode;
  const regions = document.getElementById('forge-regions');
  if (regions) {
    regions.max = forgeRegionsMax();
    if (document.activeElement !== regions) regions.value = forgeRegions;
  }
  const core = document.getElementById('forge-core-toggle');
  if (core) core.checked = forgeCoreArea;
  // The same two switches sit in Advanced Settings and the Forge Plan header.
  ['forge-whole-fuel-toggle', 'fp-whole-fuel-toggle'].forEach(id => {
    const whole = document.getElementById(id);
    if (whole) whole.checked = forgeWholeFuel;
  });
  ['forge-pure-toggle', 'fp-pure-toggle'].forEach(id => {
    const pure = document.getElementById(id);
    if (pure) pure.checked = forgePureAreas;
  });
  // The Forge plan button beside the result tabs, while layout mode is on.
  const tabBtn = document.getElementById('uv-forge-tab');
  if (tabBtn) tabBtn.hidden = !(forgeLayoutMode && forgeLayoutsAvailable());
  document.querySelector('.forge-eff-row')?.classList.toggle('is-off', forgeLayoutMode);
  ['forge-eff', 'forge-eff-num'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = forgeLayoutMode;
  });
  const cap = document.getElementById('forge-eff-caption');
  if (cap && forgeLayoutMode) cap.textContent = 'Set by the forge layouts';
}
function _forgeSettingChanged() {
  syncForgeEfficiency();
  _lastGraph = null; _lastFacilityCounts = null; _lastPlacementCounts = null;
  recomputeAllMax();
  saveStateNow();
  renderAll();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}
// Turning layout mode on starts its options at their defaults, on.
function handleForgeLayoutToggle() {
  forgeLayoutMode = !!document.getElementById('forge-layout-toggle')?.checked;
  if (forgeLayoutMode) { forgeWholeFuel = true; forgePureAreas = true; }
  renderForgeLayoutControls();
  _forgeSettingChanged();
}
// `el`: the switch that changed (Advanced Settings or the Forge Plan header).
function handleForgeWholeFuelToggle(el = document.getElementById('forge-whole-fuel-toggle')) {
  forgeWholeFuel = !!el?.checked;
  renderForgeLayoutControls();
  _forgeSettingChanged();
}
// A solver constraint (whole areas per item), so it re-solves.
function handleForgePureToggle(el = document.getElementById('forge-pure-toggle')) {
  forgePureAreas = !!el?.checked;
  renderForgeLayoutControls();
  _forgeSettingChanged();
}
function setForgeRegions(v) {
  const n = clampForgeRegions(v);
  const el = document.getElementById('forge-regions');
  if (el) el.value = n;
  if (n === forgeRegions) return;
  forgeRegions = n;
  _forgeSettingChanged();
}
// The core area counts among the regions: 3 with it on is 80, 65 and 50.
// Turning it off drops the top count (only four areas are left).
function handleForgeCoreToggle() {
  forgeCoreArea = !!document.getElementById('forge-core-toggle')?.checked;
  forgeRegions = clampForgeRegions(forgeRegions);
  renderForgeLayoutControls();
  _forgeSettingChanged();
}

function renderProducts() {
  renderPhaseButtons();
  renderForgeEff();
  renderForgeLayoutControls();
  if (_prodSortable) { _prodSortable.destroy(); _prodSortable = null; }
  const el = document.getElementById('prod-list');
  el.innerHTML = '';
  if (!production.length) {
    el.innerHTML = '<div class="empty-state">Search for items above to add production targets</div>';
    document.getElementById('prod-pill').textContent = '0';
    return;
  }
  production.forEach(p => {
    if (p.maxRate === undefined) recomputeMax(p);
    const it = itemById[p.id];
    if (!it) return;
    const mx = p.maxRate ?? 1e6;   // a ceiling of 0 is a real one: nothing can be made
    const isTemp = tempPinnedId === p.id;
    // A pin the current limits cannot meet: the box keeps the rate it was
    // pinned at, marked, beside the ceiling it is held to (holdRateToMax).
    const unmet = p.locked && p.want != null && p.want > p.rate + 1e-9;
    const btnClass = p.locked ? 'lock-on' : isTemp ? 'pin-temp' : '';
    const iconName = (p.locked || isTemp) ? 'pin' : 'pin-off';
    const title = p.locked ? 'Unpin (free for solver)' : isTemp ? 'Make permanent pin' : 'Pin (fix for solver)';
    const recipe = recipeFor(p);
    const d = document.createElement('div');
    d.className = `prod-item-row ${rarityClass(it)}` + (p.locked || isTemp ? ' locked' : '');
    d.dataset.prodId = p.id;
    d.innerHTML = `
      <div class="drag-handle"><i data-lucide="grip-vertical" style="width:14px;height:14px;pointer-events:none;"></i></div>
      <div class="prod-item-icon">${itemIconHTML(it)}</div>
      <div class="prod-item-right">
        <div class="prod-item-top">
          <span class="item-name">${it.name}</span>
        </div>
        <div class="prod-item-bottom">
          <input class="prod-slider ${p.locked||isTemp?'locked':''}" type="range" min="0" max="${Math.min(mx,1e6).toFixed(3)}" step="any" value="${Math.min(p.rate,Math.min(mx,1e6)).toFixed(3)}">
          <input class="prod-rate-display${unmet ? ' unmet' : ''}" type="number" min="0" max="${Math.min(mx,1e6).toFixed(3)}" value="${(unmet ? p.want : p.rate).toFixed(3)}"${unmet
            ? ` title="Pinned at ${_fmtRate(p.want)}/min, but the current limits only allow ${_fmtRate(p.rate)}/min. The plan uses ${_fmtRate(p.rate)}; the pin comes back when the limits allow it."` : ''}>
          <span class="prod-max-label">/ ${mx < 1e5 ? mx.toFixed(1) : '∞'}</span>
        </div>
      </div>
      <div class="prod-item-actions">
        <button class="icon-btn del" onclick="removeFromProduction('${p.id}')">✕</button>
        <button class="icon-btn ${btnClass}" onclick="toggleProdLock('${p.id}')" title="${title}"><i data-lucide="${iconName}" style="width:13px;height:13px;pointer-events:none;"></i></button>
      </div>`;
    const slider = d.querySelector('.prod-slider');
    const display = d.querySelector('.prod-rate-display');
    const pid = p.id;
    if (pid === _infeasibleProdId) {
      slider.classList.add('infeasible');
      d.querySelector('.icon-btn:not(.del)')?.classList.add('infeasible');
    }
    slider.addEventListener('pointerdown', () => {
      _dragging = true;            // suppress the debounced settle until the drag ends
      clearTimeout(_controlSolveTimer); _controlSolveTimer = null;
      clearTimeout(_settleTimer);  // cancel a pending settle so a fresh grab never blocks
      const pe = prodEntry(pid);
      if (!pe.locked) {
        tempPinnedId = pid;
        const btn = d.querySelector('.icon-btn:not(.del)');
        if (btn) { btn.className = 'icon-btn pin-temp'; btn.title = 'Make permanent pin'; const ico = btn.querySelector('i'); if (ico) { ico.dataset.lucide = 'pin'; lucide.createIcons({el: btn}); } }
        document.querySelectorAll('.prod-item-row').forEach(row => {
          const rowId = row.dataset.prodId;
          const rp = rowId && rowId !== pid ? prodEntry(rowId) : null;
          if (!rp || rp.locked) return;
          const prevBtn = row.querySelector('.icon-btn:not(.del)');
          if (prevBtn && prevBtn.classList.contains('pin-temp')) { prevBtn.className = 'icon-btn'; prevBtn.title = 'Pin (fix for solver)'; const ico = prevBtn.querySelector('i'); if (ico) { ico.dataset.lucide = 'pin-off'; lucide.createIcons({el: prevBtn}); } }
        });
      }
    });
    slider.addEventListener('input', () => {
      _lastChangedProdId = pid;
      const pe = prodEntry(pid);
      // Keyboard-driven range input has no pointerdown to establish the
      // temporary pin; give it the same ownership semantics as mouse dragging.
      if (!pe.locked) tempPinnedId = pid;
      pe.rate = +slider.value; pe.optimized = false;
      delete pe.want; display.classList.remove('unmet'); display.removeAttribute('title');
      display.value = pe.rate.toFixed(3);
      setSliderFill(slider);
      if (autoSolveOn()) _lastInputT = performance.now();
      runSolverThrottled(true, !autoSolveOn());
      // Only the keyboard path debounces a settle here.  While a pointer drag is
      // in progress (_dragging) we must NOT — the heavy crucible re-pack would
      // fire on every mid-drag pause and freeze the slider.  Pointer drags settle
      // once, on pointerup/pointercancel.
      if (!_dragging) scheduleSettle();
    });
    const endDrag = () => {
      if (!_dragging) return;
      _dragging = false;
      // Settle immediately on release — waiting SETTLE_DELAY made letting go feel
      // laggy. A re-grab during the settle cancels it: pointerdown clears the
      // timers and flips _dragging, and runSolver's generation counter aborts any
      // in-flight worker round-trip whose result is no longer wanted.
      settleNow();
    };
    slider.addEventListener('pointerup', endDrag);
    slider.addEventListener('pointercancel', endDrag);
    display.addEventListener('change', () => {
      _lastChangedProdId = pid;
      const pe = prodEntry(pid);
      const mx2 = pe.maxRate ?? 1e6;
      pe.rate = Math.min(Math.min(mx2, 1e6), Math.max(0, +display.value));
      pe.optimized = false;
      delete pe.want; display.classList.remove('unmet'); display.removeAttribute('title');
      display.value = pe.rate.toFixed(3);
      slider.value = pe.rate.toFixed(3);
      if (autoSolveOn()) runSolver(); else runSolver(false, true);
    });
    el.appendChild(d);
  });
  document.getElementById('prod-pill').textContent = production.length;
  if (typeof lucide !== 'undefined') lucide.createIcons();
  const labels = el.querySelectorAll('.prod-max-label');
  labels.forEach(l => { l.style.width = ''; });
  let maxW = 0;
  labels.forEach(l => { maxW = Math.max(maxW, l.getBoundingClientRect().width); });
  if (maxW > 0) labels.forEach(l => { l.style.width = maxW + 'px'; });
  el.querySelectorAll('.prod-slider').forEach(setSliderFill);
  if (typeof Sortable !== 'undefined') {
    _prodSortable = Sortable.create(el, {
      animation: 150,
      handle: '.drag-handle',
      ghostClass: 'prod-ghost',
      chosenClass: 'prod-chosen',
      onEnd(evt) {
        if (evt.oldIndex === evt.newIndex) return;
        const [moved] = production.splice(evt.oldIndex, 1);
        production.splice(evt.newIndex, 0, moved);
        tempPinnedId = null;
        saveState();
        runSolver(false, !autoSolveOn());
      }
    });
  }
}

/* ═══════════════════════════════════════════════
   POWER BATTERIES PANEL
═══════════════════════════════════════════════ */
function getBatPortal() {
  let el = document.getElementById('bat-portal');
  if (!el) { el = document.createElement('div'); el.id = 'bat-portal'; el.className = 'mat-search-dropdown'; el.style.cssText = 'position:fixed;z-index:9999;display:none;'; document.body.appendChild(el); }
  return el;
}
function filterBatSearch() {
  const input = document.getElementById('power-bat-input'); if (!input) return;
  const dd = getBatPortal();
  const q = input.value.trim().toLowerCase();
  const added = new Set(powerBatteries.map(pb => pb.matId));
  const available = itemsDB.filter(it => !added.has(it.id) && (it.id.includes('battery') || it.id.includes('proc_battery')));
  const matches = q ? available.filter(it => it.name.toLowerCase().includes(q)) : available;
  dd.innerHTML = matches.length
    ? matches.slice(0, 20).map(it => `<div class="mat-search-item" onmousedown="pickBatMat('${it.id}')">${itemIconHTML(it)}<span>${it.name}</span></div>`).join('')
    : '<div class="mat-search-empty">No matching batteries</div>';
  dd.style.display = 'block';
  positionPortal(dd, input);
}
function closeBatSearch() { const dd = document.getElementById('bat-portal'); if (dd) dd.style.display = 'none'; }
function pickBatMat(mid) {
  const input = document.getElementById('power-bat-input'); if (input) input.value = '';
  closeBatSearch();
  if (!powerBatteries.find(pb => pb.matId === mid)) { powerBatteries.push({ matId: mid, rate: 1 }); renderPowerBatteries(); computeSummary(); }
}
function removePowerBattery(i) { powerBatteries.splice(i, 1); renderPowerBatteries(); computeSummary(); }
function renderPowerBatteries() {
  const el = document.getElementById('power-bat-list'); if (!el) return;
  if (!powerBatteries.length) { el.innerHTML = ''; return; }
  el.innerHTML = powerBatteries.map((pb, i) => {
    const it = itemById[pb.matId];
    if (!it) return '';
    const p = prodEntry(pb.matId);
    const prodRate = p ? p.rate : 0;
    const netRate = Math.max(0, pb.rate - prodRate);
    const costHr = netRate * priceOf(pb.matId) * 60;
    const fuel = powerFuelsDB[pb.matId];
    const banks = fuel ? pb.rate / fuel.fuelPerMinutePerBank : 0;
    const generation = fuel ? banks * fuel.powerGeneration : 0;
    return `<div class="power-bat-row">
      ${itemIconHTML(it)}
      <span style="flex:1;min-width:0;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${generation.toFixed(1)} power from ${banks.toFixed(2)} sustained Thermal Bank(s) · external fuel cost ${fmt(costHr)}/hr">${it.name}<small style="display:block;color:var(--text3);font-size:9px;">${generation.toFixed(1)} power · ${banks.toFixed(2)} bank</small></span>
      <input type="number" value="${pb.rate}" min="0" step="0.01" class="fac-num-input"
        onchange="powerBatteries[${i}].rate=Math.max(0,+this.value);renderPowerBatteries();computeSummary()">
      <span class="prod-max-label">/min</span>
      <button class="icon-btn del" onclick="removePowerBattery(${i})">✕</button>
    </div>`;
  }).join('');
}

/* ═══════════════════════════════════════════════
   PRICES TAB  (replaces old Materials tab)
═══════════════════════════════════════════════ */
function getPricePortal() {
  let el = document.getElementById('price-portal');
  if (!el) { el = document.createElement('div'); el.id = 'price-portal'; el.className = 'mat-search-dropdown'; el.style.cssText = 'position:fixed;z-index:9999;display:none;'; document.body.appendChild(el); }
  return el;
}
function filterPriceSearch() {
  const input = document.getElementById('price-search-input');
  if (!input) return;
  const dd = getPricePortal();
  const q = input.value.trim().toLowerCase();
  if (!q) { dd.style.display = 'none'; return; }
  const matches = itemsDB.filter(it => isTargetItem(it.id) && it.name.toLowerCase().includes(q)).slice(0, 24);
  dd.innerHTML = matches.length
    ? matches.map(it => `<div class="mat-search-item" onmousedown="addPriceEntry('${it.id}')">
        ${itemIconHTML(it)}<span>${it.name}</span>
        ${prices[it.id] ? `<span style="font-size:10px;color:var(--text3);margin-left:auto;">${prices[it.id]}</span>` : ''}
      </div>`).join('')
    : '<div class="mat-search-empty">No matching items</div>';
  dd.style.display = 'block';
  positionPortal(dd, input);
}
function closePriceSearch() { const dd = document.getElementById('price-portal'); if (dd) dd.style.display = 'none'; }
function addPriceEntry(id) {
  const input = document.getElementById('price-search-input'); if (input) input.value = '';
  closePriceSearch();
  if (!prices[id]) prices[id] = 0;
  renderPricesTab();
  saveState();   // a 0 price changes no solve, but the row should survive a refresh
}
// The region toggle, wherever it stands (.region-toggle: the top bar and the
// Prices dialog): one pill per price profile, the active one filled.
function renderRegionToggles() {
  const html = priceProfiles.map(p => {
    const color = regionProfile(p.id)?.color, on = p.id === priceProfileId;
    return `<button type="button" class="region-pill${on ? ' active' : ''}" aria-pressed="${on}"${color ? ` style="--region:${_esc(color)}"` : ''}
      onclick="setRegion('${p.id}', this)">${_esc(p.name)}</button>`;
  }).join('');
  document.querySelectorAll('.region-toggle').forEach(el => { el.innerHTML = html; });
}
function renderPriceProfileBar() {
  renderRegionToggles();
  const reset = document.getElementById('price-reset-btn');
  if (reset) reset.disabled = !Object.keys(priceOverrides(priceProfileId)).length;
}

// Puts the workspace on a region: its prices and its own side pane (see
// REGION PROFILES). The one being left is stashed as it stands, and comes
// back just so when the user returns to it. The toast says what moved, since
// one click changes the whole pane; in the Prices dialog the prices are the
// obvious part, so it mentions the rest.
// Picking the region already on reloads its raw limits if they have been
// edited, which is how Custom limits get back to the preset.
let _regionSwitching = false;
async function setRegion(id, from) {
  const region = regionProfile(id);
  // Read now: every re-render below replaces the pill that was clicked.
  const host = from?.closest?.('.region-toggle');
  const inDialog = !!host?.closest('#page-prices');
  const name = `<b>${_esc(region?.name || priceProfiles.find(p => p.id === id)?.name || id)}</b>`;
  const refocus = () => host?.querySelector('.region-pill.active')?.focus({ preventScroll: true });   // keep the keyboard's place
  if (id === priceProfileId) {
    if (!region || rawLimitsAre(region)) return;
    rawLimits = regionRawLimits(region);
    invalidateChainCache();
    renderResources(); recomputeMaxForRaw(); renderProducts();
    showToast(`Raw resource limits reset to ${name}`, region.color);
    setPrice();
    refocus();
    return;
  }
  if (_regionSwitching || !priceProfiles.some(p => p.id === id)) return;
  _regionSwitching = true;
  try {
    const next = regionStash[id] || await regionDefaultPanels(id);
    regionStash[priceProfileId] = captureRegionPanels();
    delete regionStash[id];
    selectPriceProfile(id);
    applyRegionPanels(next);
    if (document.getElementById('page-prices')?.classList.contains('open')) renderPricesTab();
    refreshOutpostsIfOpen();
    showToast(inDialog ? `Production and limits also switched to ${name}`
      : `Now on ${name}: its own production, limits and prices`, region?.color);
    _productionChanged();
    refocus();
  } finally {
    _regionSwitching = false;
  }
}
function resetPriceProfile() {
  const name = priceProfiles.find(p => p.id === priceProfileId)?.name || priceProfileId;
  if (!confirm(`Reset the ${name} prices to their defaults?`)) return;
  applyPriceOverrides(priceProfileId, {});
  selectPriceProfile(priceProfileId);
  renderPricesTab();
  setPrice();
}
function renderPricesTab() {
  renderPriceProfileBar();
  const el = document.getElementById('price-config-list'); if (!el) return;
  const priced = Object.keys(prices).filter(id => itemById[id]);
  if (!priced.length) { el.innerHTML = '<div class="empty-state">Search for items above to set their sell price</div>'; return; }
  el.innerHTML = '';
  priced.forEach(id => {
    const it = itemById[id];
    const d = document.createElement('div');
    d.className = 'item-row';
    d.style.gridTemplateColumns = 'auto 1fr 80px auto';
    d.style.gap = '0.5rem';
    d.innerHTML = `${itemIconHTML(it)}
      <span class="item-name">${it.name}</span>
      <input class="num-input" type="number" value="${prices[id]}" min="0"
        onchange="prices['${id}']=+this.value;setPrice()">
      <button class="icon-btn del" onclick="deletePriceEntry('${id}')">✕</button>`;
    el.appendChild(d);
  });
}
// Prices are the LP's objective coefficients, so editing one changes which mix
// is optimal — not just the bill shown for the existing one. computeSummary()
// alone only re-renders the last solve's rates, which left the plan stale until
// some unrelated action happened to re-solve.
function setPrice() {
  renderPriceProfileBar();
  saveState();
  computeSummary();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

function deletePriceEntry(id) { delete prices[id]; renderPricesTab(); setPrice(); }

/* ═══════════════════════════════════════════════
   RECIPES TAB
   Every recipe is enabled by default; switching one off removes it from the
   graph entirely, so the LP may not route through it.
═══════════════════════════════════════════════ */

// Recipes grouped by producing facility, smallest group first — the short
// sections stay reachable near the top instead of being buried under the
// 74- and 80-recipe machines. Facility name breaks ties so the order is stable.
function recipesByFacility() {
  const groups = new Map();
  liveRecipesDB.forEach(r => {
    if (!groups.has(r.facilityId)) groups.set(r.facilityId, []);
    groups.get(r.facilityId).push(r);
  });
  const facName = id => facilityTypeById[id]?.name || id;
  return [...groups.entries()]
    .sort(([a, ra], [b, rb]) => ra.length - rb.length || facName(a).localeCompare(facName(b)))
    .map(([facilityId, recipes]) => ({
      facilityId,
      name: facilityTypeById[facilityId]?.name || facilityId,
      recipes: recipes.slice().sort((x, y) => recipeDisplayName(x).localeCompare(recipeDisplayName(y))),
    }));
}

// The four synthesised sink/plant recipes have no formulaDesc in the game data,
// so they would otherwise show a raw id. Name them the way the game names the
// rest, from what they actually do. Their id still shows in the card tooltip.
function recipeDisplayName(r) {
  const named = recipeNamesDB[r.id];
  if (named) return named;
  const nameOf = io => itemById[io.itemId]?.name || io.itemId;
  if (!(r.outputs || []).length && (r.inputs || []).length)
    return `${nameOf(r.inputs[0])} Disposal`;
  if ((r.outputs || []).length) return `${nameOf(r.outputs[0])} Production`;
  return r.id;
}

// The game always shows at least two ingredient and two product slots, filling
// the unused ones with a struck-through placeholder. Matching that keeps every
// card's slot row the same shape instead of leaving a single tile floating in
// the space the uniform card width reserves.
const RECIPE_SLOT_MIN = 2;

// One ingredient/product slot, mirroring the in-game formula card: square tile,
// count in the corner, rarity bar along the bottom edge. `fmtAmount` formats
// the count (the Summary's building hover card passes per-minute rates).
// A slot is the game's tile: the amount along its bottom, a rolled item's
// chance in its top-right corner. `feed` (forge array inputs) is the rate the
// belt must carry for the chance to deliver `amount`; what fails its roll
// comes back out as the same item, so the tile itself shows the net amount.
function _recipeSlotsHTML(list, fmtAmount = _fmtN) {
  const slots = (list || []).map(io => {
    const it = itemById[io.itemId];
    const icon = itemIconHTML(it, 'rcp-slot-img');
    // A rolled item carries its expected amount; say so on hover.
    const title = (it?.name || io.itemId) + (io.chance > 0 && io.chance < 1 ? ' (average shown)' : '');
    const pct = io.chance > 0 ? `<span class="rcp-slot-pct">${Math.round(io.chance * 100)}%</span>` : '';
    const tile = `<span class="rcp-slot ${rarityClass(it)}" title="${_esc(title)}">`
      + `${icon}<span class="rcp-slot-n">${fmtAmount(io.amount)}</span>${pct}</span>`;
    return io.feed > 0
      ? `<span class="rcp-slot-col">${tile}<span class="rcp-slot-feed">${fmtAmount(io.feed)}/min</span></span>`
      : tile;
  });
  while (slots.length < RECIPE_SLOT_MIN) slots.push('<span class="rcp-slot rcp-slot-empty"></span>');
  return slots.join('');
}

function _esc(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Shared tail for every recipe-filter change: rebuild the indexes, drop the
// caches keyed on graph topology, clear pins that point at a now-disabled
// recipe, then persist, re-render and re-solve like any other panel mutation.
function applyRecipeToggles() {
  rebuildRecipeIndexes();
  invalidateGraphCache();
  invalidateChainCache();
  _lastGraph = null; _lastFacilityCounts = null; _lastPlacementCounts = null;
  production.forEach(p => { if (p.recipeId && !isRecipeEnabled(p.recipeId)) p.recipeId = ''; });
  recomputeAllMax();
  saveStateNow();
  renderAll();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}

function toggleRecipeEnabled(id, on) {
  if (on) disabledRecipes.delete(id); else disabledRecipes.add(id);
  applyRecipeToggles();
  // Patch the affected group's counter in place rather than re-rendering the
  // whole list, which would drop the user's scroll position mid-review.
  const r = recipeById[id];
  if (r) updateRecipeGroupHead(r.facilityId);
  // Under "Only disabled" the card has just left (or joined) the filtered set.
  if (document.getElementById('recipe-only-disabled')?.checked) filterRecipeList();
}

function setFacilityRecipesEnabled(facilityId, on) {
  liveRecipesDB.forEach(r => {
    if (r.facilityId !== facilityId) return;
    if (on) disabledRecipes.delete(r.id); else disabledRecipes.add(r.id);
  });
  applyRecipeToggles();
  renderRecipesTab();
}

function setAllRecipesEnabled(on) {
  if (on) disabledRecipes.clear();
  else liveRecipesDB.forEach(r => disabledRecipes.add(r.id));
  applyRecipeToggles();
  renderRecipesTab();
}

function updateRecipeGroupHead(facilityId) {
  const all = liveRecipesDB.filter(r => r.facilityId === facilityId);
  const on  = all.filter(r => isRecipeEnabled(r.id)).length;
  const countEl = document.querySelector(`.rcp-group-count[data-fac="${facilityId}"]`);
  if (countEl) {
    countEl.textContent = `${on} / ${all.length}`;
    countEl.classList.toggle('rcp-count-off', on < all.length);
  }
  const groupCb = document.querySelector(`.rcp-group-cb[data-fac="${facilityId}"]`);
  if (groupCb) groupCb.checked = on === all.length;
}

function filterRecipeList() {
  const q = (document.getElementById('recipe-search-input')?.value || '').trim().toLowerCase();
  const onlyDisabled = !!document.getElementById('recipe-only-disabled')?.checked;
  document.querySelectorAll('#recipe-config-list .rcp-group').forEach(group => {
    let visible = 0;
    group.querySelectorAll('.rcp-card').forEach(card => {
      const hit = (!q || (card.dataset.search || '').includes(q))
        && (!onlyDisabled || !isRecipeEnabled(card.dataset.recipe));
      card.hidden = !hit;
      if (hit) visible++;
    });
    group.hidden = visible === 0;
  });
  const empty = document.getElementById('recipe-empty-state');
  if (empty) {
    const anyVisible = [...document.querySelectorAll('#recipe-config-list .rcp-group')].some(g => !g.hidden);
    empty.hidden = anyVisible;
    empty.textContent = onlyDisabled && !q
      ? 'No recipes are disabled'
      : 'No recipes match this search';
  }
}

function renderRecipesTab() {
  const el = document.getElementById('recipe-config-list');
  if (!el) return;
  el.innerHTML = recipesByFacility().map(g => {
    const on = g.recipes.filter(r => isRecipeEnabled(r.id)).length;
    const rows = g.recipes.map(r => {
      const enabled = isRecipeEnabled(r.id);
      const name = recipeDisplayName(r);
      // Title and facility. Ingredients stay out: matching on them made
      // "cuprium" return most of the catalogue and buried the recipe being
      // looked for, whereas the facility is how you narrow to a machine.
      const hay = `${name} ${g.name}`.toLowerCase();
      return `<div class="rcp-card${enabled ? '' : ' rcp-off'}" data-recipe="${_esc(r.id)}" data-search="${_esc(hay)}">
        <div class="rcp-card-title" title="${_esc(r.id)}">${_esc(name)}</div>
        <div class="rcp-card-body">
          <span class="rcp-slots">${_recipeSlotsHTML(r.inputs)}</span>
          <span class="rcp-conv">
            <span class="rcp-arrow">&#9656;&#9656;&#9656;</span>
            <span class="rcp-time">${_fmtN(r.craftingTime)}s</span>
          </span>
          <span class="rcp-slots">${_recipeSlotsHTML(r.outputs)}</span>
          <label class="tog-wrap rcp-card-tog" title="${enabled ? 'Disable this recipe' : 'Enable this recipe'}">
            <input type="checkbox" class="tog-cb" ${enabled ? 'checked' : ''}
              onchange="this.closest('.rcp-card').classList.toggle('rcp-off',!this.checked);toggleRecipeEnabled('${r.id}',this.checked)">
            <span class="tog-track"></span>
          </label>
        </div>
      </div>`;
    }).join('');
    return `<div class="rcp-group">
      <div class="rcp-group-head">
        ${facIcon(g.facilityId)}
        <span class="rcp-group-name">${_esc(g.name)}</span>
        <span class="rcp-group-count${on < g.recipes.length ? ' rcp-count-off' : ''}" data-fac="${g.facilityId}">${on} / ${g.recipes.length}</span>
        <label class="tog-wrap" title="Toggle every recipe in this facility">
          <input type="checkbox" class="tog-cb rcp-group-cb" data-fac="${g.facilityId}" ${on === g.recipes.length ? 'checked' : ''}
            onchange="setFacilityRecipesEnabled('${g.facilityId}',this.checked)">
          <span class="tog-track"></span>
        </label>
      </div>
      <div class="rcp-cards">${rows}</div>
    </div>`;
  }).join('');
  filterRecipeList();
}

/* Pipeline helpers, graph builder, flow analysis, solver state, runSolverThrottled → solver_pipeline.js §§ 3–6 */

// Returns a function (recipe → scale factor) based on the ratio of current
// production rates to the rates that were in effect during the last LP solve.
// Used to update resource/facility usage when sliders change without re-solving.
function getSolvedScale() {
  if (!_lastSolvedRates || !production.length) return () => 1;
  const itemScale = {};
  production.forEach(p => {
    const solved = _lastSolvedRates[p.id];
    if (solved != null && solved > 1e-9) itemScale[p.id] = p.rate / solved;
  });
  const vals = Object.values(itemScale);
  const avgScale = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 1;
  return r => {
    const primaryOut = (r.outputs || [])[0];
    if (primaryOut && itemScale[primaryOut.itemId] !== undefined)
      return itemScale[primaryOut.itemId];
    return avgScale;
  };
}

let _lastSummaryRenderMs = 0;
let _lastUsageRenderMs = 0;

function computeSummary() {
  const liveUpdate = !!_solverDragging;
  const getScale = getSolvedScale();
  _lastPlanAggregates = _lastGraph && _lastFacilityCounts
    ? buildPlanAggregates(_lastFacilityCounts, _lastGraph, _lastPlacementCounts, {
        getScale,
        ceilMode: roundUpFacilities,
        lite: _solverDragging,
        metastorageImport: _lastMetastorageImport,
        batteries: powerBatteries,
      })
    : null;
  // Always derive summary rates from p.rate — Phase 6 already snaps LP residuals
  // below 1e-3 to 0, so sliders and summary always agree.
  const netRates = Object.fromEntries(production.map(p => [p.id, Math.max(0, p.rate || 0)]));
  // Subtract power consumption — may push items negative (pure cost) or reduce net.
  // Battery-only entries (not in production) start at 0 and go negative.
  powerBatteries.forEach(pb => {
    netRates[pb.matId] = (netRates[pb.matId] || 0) - pb.rate;
  });
  // The table and the two panes beside it share a grid row: when a new plan
  // changes how many rows any of them has, they glide to their new heights
  // and Buildings slides with them rather than jumping.
  easeHeights(['summary-body', 'ov-raw', 'ov-side'].map(id => document.getElementById(id)), () => {
    const summaryStarted = performance.now();
    renderSummaryTable(netRates, liveUpdate);
    _lastSummaryRenderMs = performance.now() - summaryStarted;
    const usageStarted = performance.now();
    renderUsagePanel(_lastPlanAggregates, liveUpdate);
    _lastUsageRenderMs = performance.now() - usageStarted;
  });
  // A settled solve persists the final slider state. Intermediate pointer
  // positions do not need to churn the persistence debounce timer.
  if (!liveUpdate) { saveState(); refreshOutpostsIfOpen(); }
  // The hoard charts follow every solve, in place during a drag too.
  if (typeof refreshHoardCharts === 'function') {
    if (liveUpdate) refreshHoardCharts(); else renderHoardPanel();
  }
}

/* ═══════════════════════════════════════════════
   SUMMARY TABLE
═══════════════════════════════════════════════ */
const SUM_COLS = { product: 260, perMin: 220, price: 120, bill: 140 };
function sumGridCols() {
  const t = (n) => `minmax(min-content,${n}fr)`;
  return `${t(SUM_COLS.product)} ${t(SUM_COLS.perMin)} ${t(SUM_COLS.price)} ${t(SUM_COLS.bill)}`;
}
function sumGridWidth() { return SUM_COLS.product + SUM_COLS.perMin + SUM_COLS.price + SUM_COLS.bill; }

function buildSumProductRow(itemId, iconFile, name, perMinCell, sell, ihr, fillIcon) {
  return `<div class="sg-cell td-name">${iconImgHTML(iconFile, fillIcon)}${name}</div>
    <div class="sg-cell" data-summary-rate="${itemId}">${perMinCell}</div>
    <div class="sg-cell sg-right" style="color:var(--text2);">${sell}</div>
    <div class="sg-cell sg-right ${ihr > 0 ? 'td-pos' : ihr < 0 ? 'td-neg' : ''}" data-summary-bill="${itemId}">${fmt(ihr)}</div>`;
}

// totals: [{label, labelStyle?, valueCls?, valueHTML}]  — last item gets sg-last automatically
function buildSumTotalRows(totals) {
  return totals.map((t, i) => {
    const last = i === totals.length - 1 ? ' sg-last' : '';
    const vCls = t.valueCls != null ? t.valueCls : 'sg-right';
    return `<div class="sg-cell sg-total${last} sg-right" style="grid-column:1/4;font-weight:600;${t.labelStyle || ''}">${t.label}</div>
    <div class="sg-cell sg-total${last} ${vCls}" data-summary-total="${t.key || ''}" style="font-weight:600;">${t.valueHTML}</div>`;
  }).join('');
}

// Per minute shows either "made (-used)" (the default) or just what is sold.
// Clicking the column flips it; the choice is this browser's, kept out of the
// shared URL and the saved state.
const SUMMARY_RATE_VIEW_KEY = 'epc_summary_rate_view';
let _summaryShowsMade = (() => {
  try { return localStorage.getItem(SUMMARY_RATE_VIEW_KEY) !== 'sold'; } catch (e) { return true; }
})();
let _lastSummaryNetRates = null;
function toggleSummaryRateView() {
  _summaryShowsMade = !_summaryShowsMade;
  try { localStorage.setItem(SUMMARY_RATE_VIEW_KEY, _summaryShowsMade ? 'made' : 'sold'); } catch (e) {}
  if (_lastSummaryNetRates) renderSummaryTable(_lastSummaryNetRates);
  if (document.querySelector('#saved-list .snap-row')) renderSavedTab();
}

// What the plan's own recipes eat of a product it also sells, per minute: the
// Heavy Xiranite a Heavy IC line takes before the rest goes to the depot. Only
// what the plan makes beyond the sold rate counts, so stock that comes in from
// elsewhere (raw Xiranite, a depot supply) never shows as made.
function summaryInternalUse(itemId, soldRate) {
  const flow = _lastPlanAggregates?.resourceFlows?.[itemId];
  if (!flow) return 0;
  const used = Math.max(0, Math.min(flow.consumed || 0, (flow.generated || 0) - soldRate));
  return used >= 5e-4 ? used : 0;
}

// The Per minute cell of a product the plan also uses: "made (-used)", where
// made is what leaves its machines and used what other recipes and the
// batteries take, so the difference is what is sold. Bill / hour stays on the
// sold rate.
function summaryRateHTML(made, used, title, fmtRate) {
  const tip = title ? ` title="${_esc(title)}"` : '';
  return used > 0
    ? `<span class="summary-rate-primary"${tip}>${fmtRate(made)}</span><span class="summary-rate-battery"${tip} style="color:var(--text3);margin-left:0.3em;">(-${fmtRate(used)})</span>`
    : `<span class="summary-rate-primary">${fmtRate(made)}</span>`;
}
// What is left after the deduction: sold if it has a price, else stored.
function summaryRateTitle(itemId, net) {
  return `${_fmtRate(net)}/min ${priceOf(itemId) > 0 ? 'sold' : 'stored'}`;
}

function renderSummaryTable(netRates, incremental = false) {
  _lastSummaryNetRates = netRates;
  const el = document.getElementById('summary-body');
  const batRateMap = Object.fromEntries(powerBatteries.map(pb => [pb.matId, pb.rate]));
  const prodIds = new Set(production.map(p => p.id));
  const batOnlyRows = powerBatteries
    .filter(pb => !prodIds.has(pb.matId))
    .map(pb => ({ it: itemById[pb.matId], net: -pb.rate, ihr: -pb.rate * priceOf(pb.matId) * 60 }))
    .filter(r => r.it && Math.abs(r.net) >= 5e-4);
  // A product that nets to nothing has no row, unless power burns it: that one
  // always shows, as "made (-burned)", so a plan that makes exactly what its
  // batteries eat still says where the power comes from.
  const visibleProd = production.filter(p => Math.abs(netRates[p.id] || 0) >= 5e-4 || batRateMap[p.id] > 0);
  // Copy / Save sit under the table, outside it: they are not redrawn with it.
  const actions = document.getElementById('summary-actions');
  if (actions) actions.hidden = !visibleProd.length && !batOnlyRows.length;
  if (!visibleProd.length && !batOnlyRows.length) {
    el.innerHTML = '<div class="empty-state">No production items added yet</div>';
    delete el.dataset.summaryStructure;
    _lastSummaryTotals = null;
    return;
  }
  const gridCols = sumGridCols(), totalW = sumGridWidth();
  // Production Summary and every result window beneath it share this width.
  document.documentElement.style.setProperty('--main-window-width', `${totalW}px`);
  document.querySelectorAll('#page-main .production-summary-wrap').forEach(w => {
    w.style.width = '100%'; w.style.maxWidth = totalW + 'px';
  });
  // Income is what the products credit, the outpost bill what the outposts
  // take of it, and the net what is left in the depot (outposts.js).
  const { ledger, incomeHr: totalIhr, billHr, paysHr, netHr } = summaryMoney(netRates);
  const rows = [];
  production.forEach(p => {
    const net = netRates[p.id] || 0;
    const batRate = batRateMap[p.id] || 0;
    if (Math.abs(net) < 5e-4 && !(batRate > 0)) return;
    const it = itemById[p.id]; if (!it) return;
    const ihr = summaryRowValueHr(p.id, net, ledger);
    let statusIcon = p.locked
      ? `<i data-lucide="lock" class="status-icon" style="color:var(--locked);"></i>`
      : p.optimized ? `<i data-lucide="badge-check" class="status-icon" style="color:var(--positive);"></i>` : '';
    const iconOrPlaceholder = statusIcon || `<span class="status-icon status-icon-placeholder"></span>`;
    // p.rate is what the plan delivers (batteries then burn part of it);
    // what its own recipes eat on the way is added back to show the full make.
    const internal = _summaryShowsMade ? summaryInternalUse(p.id, p.rate || 0) : 0;
    const used = internal + batRate;
    const made = used > 0 ? (p.rate || 0) + internal : net;
    const title = summaryRateTitle(p.id, net);
    const rateSpan = summaryRateHTML(made, used, title, _fmtRate);
    rows.push({ id: p.id, it, ihr, displayRate: made, usedRate: used, title, perMinCell: `<span class="per-min-wrap">${iconOrPlaceholder}${rateSpan}</span>` });
  });
  batOnlyRows.forEach(({ it, net, ihr }) => {
    rows.push({ id: it.id, it, ihr, displayRate: net, usedRate: 0, perMinCell: `<span class="per-min-wrap"><span class="status-icon status-icon-placeholder"></span><span class="summary-rate-primary">${_fmtRate(net)}</span></span>` });
  });
  // The workspace stats bar shows these on every tab (usage_views.js).
  _lastSummaryTotals = { income: totalIhr, bill: billHr, net: netHr };
  const short = paysHr - billHr > 1;
  const billHTML = () => `-${fmt(billHr)}${short ? `<span class="sg-bill-of">of ${fmt(paysHr)}</span>` : ''}`;
  const totals = [
    { key: 'income', label: 'Income', labelStyle: 'color:var(--text2);', valueCls: 'sg-right td-pos', valueHTML: fmt(totalIhr) },
    outpostsOn
      ? { key: 'outpost', label: `<button type="button" class="sg-link" onclick="switchTab('outposts')">Outpost bill</button>`,
          labelStyle: 'color:var(--text2);', valueCls: 'sg-right td-neg', valueHTML: billHTML() }
      // Not modelled: the bill is a fixed amount the player enters.
      : { key: 'outpost', label: 'Outpost bill', labelStyle: 'color:var(--text2);', valueCls: 'sg-outpost-cell td-neg',
          valueHTML: `<span>-</span><input type="text" inputmode="numeric" id="outpost-cost" aria-label="Outpost bill per hour" value="${billHr.toLocaleString('en',{maximumFractionDigits:1})}" class="fac-num-input outpost-input" onchange="outpostCostDefault=parseFloat(this.value.replace(/,/g,''))||0;this.value=outpostCostDefault.toLocaleString('en',{maximumFractionDigits:1});saveState();computeSummary()">` },
    { key: 'net', label: 'Net profit', valueCls: `sg-right ${netHr >= 0 ? 'td-pos' : 'td-neg'}`, valueHTML: `${netHr >= 0 ? '+' : ''}${fmt(netHr)}` },
  ];

  const structure = rows.map(row => `${row.id}:${row.usedRate > 0 ? 1 : 0}`).join('|');
  if (incremental && el.dataset.summaryStructure === structure) {
    const rateCells = new Map([...el.querySelectorAll('[data-summary-rate]')]
      .map(cell => [cell.dataset.summaryRate, cell]));
    const billCells = new Map([...el.querySelectorAll('[data-summary-bill]')]
      .map(cell => [cell.dataset.summaryBill, cell]));
    rows.forEach(row => {
      const rate = rateCells.get(row.id)?.querySelector('.summary-rate-primary');
      if (rate) rate.textContent = _fmtRate(row.displayRate);
      const battery = rateCells.get(row.id)?.querySelector('.summary-rate-battery');
      if (battery) battery.textContent = `(-${_fmtRate(row.usedRate)})`;
      if (row.usedRate > 0) [rate, battery].forEach(n => n && (n.title = row.title));
      const bill = billCells.get(row.id);
      if (bill) {
        bill.textContent = fmt(row.ihr);
        bill.className = `sg-cell sg-right ${row.ihr > 0 ? 'td-pos' : row.ihr < 0 ? 'td-neg' : ''}`;
      }
    });
    const income = el.querySelector('[data-summary-total="income"]');
    if (income) income.textContent = fmt(totalIhr);
    const bill = el.querySelector('[data-summary-total="outpost"]');
    if (bill && outpostsOn) bill.innerHTML = billHTML();
    const net = el.querySelector('[data-summary-total="net"]');
    if (net) {
      net.textContent = `${netHr >= 0 ? '+' : ''}${fmt(netHr)}`;
      net.className = `sg-cell sg-total sg-last sg-right ${netHr >= 0 ? 'td-pos' : 'td-neg'}`;
    }
    return;
  }
  el.innerHTML = `<div class="sum-grid" style="grid-template-columns:${gridCols}">
    <div class="sg-cell sg-head">Product</div>
    <div class="sg-cell sg-head sg-rate-head">Per minute</div>
    <div class="sg-cell sg-head sg-right">Price</div>
    <div class="sg-cell sg-head sg-right">Bill / hour</div>
    ${rows.map(({ id, it, ihr, perMinCell }) => buildSumProductRow(id, it.iconFile, it.name, perMinCell, priceOf(it.id), ihr, it.fillIcon)).join('')}
    ${buildSumTotalRows(totals)}
  </div>`;
  el.dataset.summaryStructure = structure;
  // A click anywhere in the Per minute column flips its format. Its text can
  // still be drag-selected (that ends without a flip), but a double click
  // does not select a word.
  const inRateCol = e => e.target.closest('.sg-rate-head, [data-summary-rate]');
  el.onmousedown = e => { if (e.detail > 1 && inRateCol(e)) e.preventDefault(); };
  el.onclick = e => {
    if (inRateCol(e) && !String(window.getSelection?.() || '')) toggleSummaryRateView();
  };
  if (typeof lucide !== 'undefined') lucide.createIcons({ el });
}

/* ═══════════════════════════════════════════════
   COPY SUMMARY AS IMAGE
   Renders the Products section (header, table, totals; not the buttons) to a
   PNG and puts it on the clipboard. html-to-image does the render and is
   fetched on first use. Where the clipboard cannot take an image (no HTTPS,
   or an older browser) the PNG is downloaded instead.
═══════════════════════════════════════════════ */
let _htmlToImage = null;
function loadHtmlToImage() {
  return _htmlToImage ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/html-to-image@1.11.11/dist/html-to-image.js';
    s.onload = () => window.htmlToImage ? resolve(window.htmlToImage) : reject(new Error('html-to-image did not load'));
    s.onerror = () => { _htmlToImage = null; s.remove(); reject(new Error('html-to-image did not load')); };
    document.head.appendChild(s);
  });
}

async function renderSummaryImage() {
  const section = document.querySelector('.ov-a-products');
  const body = document.getElementById('summary-body');
  const lib = await loadHtmlToImage();
  endRegionSweep();   // a sweep caught mid-way would be rendered from its first frame
  // The section can be stretched taller than its table by the grid row it
  // shares, and wider once the panes beside it are folded: crop to the
  // table's last row and to the header's width (the render lays the section
  // out at that width, so the centred block fills it).
  const box = section.querySelector('.ov-head').getBoundingClientRect();
  const blob = await lib.toBlob(section, {
    width: Math.ceil(box.width),
    height: Math.ceil(body.getBoundingClientRect().bottom - box.top),
    pixelRatio: 2,
    backgroundColor: '#09090b',
    filter: node => node.id !== 'summary-actions',
  });
  if (!blob) throw new Error('empty render');
  return blob;
}

let _copyDoneTimer = null;
async function copySummaryImage(btn) {
  if (btn.classList.contains('busy')) return;
  btn.classList.add('busy');
  const render = renderSummaryImage();
  try {
    // The clipboard is handed the pending render rather than its result, so
    // the write still counts as part of this click once the render is done.
    let copied = false;
    if (navigator.clipboard?.write && window.ClipboardItem) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': render })]);
        copied = true;
      } catch (e) {}
    }
    const blob = await render;
    if (copied) {
      showToast('Production summary copied as an image', _regionShown);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'production-summary.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      showToast('Clipboard unavailable here, so the image was downloaded', _regionShown);
    }
    btn.classList.add('done');
    clearTimeout(_copyDoneTimer);
    _copyDoneTimer = setTimeout(() => btn.classList.remove('done'), 1600);
  } catch (e) {
    showToast('Could not render the production summary', 'var(--danger)');
  } finally {
    btn.classList.remove('busy');
  }
}

/* Solver core (logS, updateSlidersInPlace, runSolver) → solver_pipeline.js § 7 */
/* ═══════════════════════════════════════════════
   SAVED PRODUCTIONS

   A snapshot captures:
     • A `state` blob — every sidenav input (rawLimits, facilityLimits,
       production with pinned flags + recipe overrides, powerBatteries,
       the Outposts settings). This is what loadSnapshot restores.
     • A pre-rendered `rows` + totals — frozen display for the saved tab,
       so it stays readable even if recipe data later changes.
═══════════════════════════════════════════════ */
const SNAPSHOTS_KEY = 'epc_snapshots_v1';
function loadSnapshots() { try { return JSON.parse(localStorage.getItem(SNAPSHOTS_KEY)) || []; } catch { return []; } }
function saveSnapshots(snaps) { localStorage.setItem(SNAPSHOTS_KEY, JSON.stringify(snaps)); }

// Build display rows + per-battery shortfall from the current solver state,
// mirroring renderSummaryTable so the saved card shows the same numbers as
// the live "Production Summary" panel. If we haven't solved yet, fall back
// to the raw per-target rates from production[].
function snapshotRowsFromCurrent() {
  const prodIds = new Set(production.map(p => p.id));
  // net rates: p.rate already snapped; subtract battery consumption
  const netRates = Object.fromEntries(production.map(p => [p.id, Math.max(0, p.rate || 0)]));
  powerBatteries.forEach(pb => { netRates[pb.matId] = (netRates[pb.matId] || 0) - pb.rate; });

  const batRateMap = Object.fromEntries(powerBatteries.map(pb => [pb.matId, pb.rate]));
  const ledger = outpostLedger(netRates);
  const rows = [];
  production.forEach(p => {
    const net = netRates[p.id] || 0;
    const batRate = batRateMap[p.id] || 0;
    if (Math.abs(net) < 5e-4 && !(batRate > 0)) return;   // as in renderSummaryTable
    const it = itemById[p.id]; if (!it) return;
    const internal = summaryInternalUse(p.id, p.rate || 0);
    rows.push({ name: it.name, iconFile: it.iconFile, fillIcon: it.fillIcon, rate: net, grossRate: p.rate || 0, batRate, internalRate: internal, sell: priceOf(p.id), ihr: summaryRowValueHr(p.id, net, ledger), locked: !!p.locked });
  });
  // Battery-only rows
  powerBatteries.forEach(pb => {
    if (prodIds.has(pb.matId)) return; // already included above
    const it = itemById[pb.matId]; if (!it) return;
    const net = -pb.rate;
    if (Math.abs(net) < 5e-4) return;
    rows.push({ name: it.name, iconFile: it.iconFile, fillIcon: it.fillIcon, rate: net, grossRate: 0, batRate: 0, sell: priceOf(pb.matId), ihr: priceOf(pb.matId) * net * 60, locked: false });
  });
  return rows;
}

function saveSnapshot() {
  const name = prompt('Name this production snapshot:', 'Snapshot ' + new Date().toLocaleString());
  if (!name) return;

  const rows      = snapshotRowsFromCurrent();
  const totalIhr  = rows.reduce((s, r) => s + r.ihr, 0);
  const fixedCost = summaryMoney().billHr;   // what the outposts take
  const netHr     = totalIhr - fixedCost;

  const snap = {
    id: uid(),
    name,
    date: new Date().toISOString(),
    rows, totalIhr, fixedCost, netHr,
    state: {
      production:     JSON.parse(JSON.stringify(production)),
      rawLimits:      JSON.parse(JSON.stringify(rawLimits)),
      facilityLimits: JSON.parse(JSON.stringify(facilityLimits)),
      powerBatteries: JSON.parse(JSON.stringify(powerBatteries)),
      depotItems:     JSON.parse(JSON.stringify(depotItems)),
      autoMetaTransfer,
      roundUpFacilities,
      forgeEfficiency,
      forgeLayoutMode,
      forgeRegions,
      forgeCoreArea,
      forgeWholeFuel,
      forgePureAreas,
      rebuildPhase,
      xiraniteAsRaw,
      defragSources,
      disabledRecipes: [...disabledRecipes],
      rawLimitSchemaVersion: RAW_LIMIT_SCHEMA_VERSION,
      outposts: outpostStateForSave(),
      ...outpostOptionsForSave(),
      outpostCost: outpostCostDefault,
    },
  };
  const snaps = loadSnapshots(); snaps.push(snap); saveSnapshots(snaps);
  switchTab('saved');
  renderSavedTab();
}

// Restore a snapshot's full sidenav state and re-solve.
function loadSnapshot(id) {
  const snap = loadSnapshots().find(s => s.id === id);
  if (!snap || !snap.state) return;
  if (!confirm(`Load "${snap.name}"?\nThis will replace your current setup (resources, facilities, production, batteries, outpost settings).`)) return;

  production     = remapRetiredPins(JSON.parse(JSON.stringify(snap.state.production || [])));
  rawLimits      = migrateRawLimits(
    JSON.parse(JSON.stringify(snap.state.rawLimits || [])),
    snap.state.rawLimitSchemaVersion,
  );
  facilityLimits = JSON.parse(JSON.stringify(snap.state.facilityLimits || []));
  powerBatteries = JSON.parse(JSON.stringify(snap.state.powerBatteries || []));
  depotItems     = normalizeDepot(snap.state.depotItems);
  autoMetaTransfer = !!snap.state.autoMetaTransfer;
  roundUpFacilities = !!snap.state.roundUpFacilities;
  rebuildPhase = rebuildPhaseByNo(snap.state.rebuildPhase)?.phase ?? null;
  _phaseDisplaced = {};
  syncRebuildPhase();
  xiraniteAsRaw = !!snap.state.xiraniteAsRaw;
  syncXiraniteAsRaw();
  defragSources = !!snap.state.defragSources;
  forgeEfficiency = snap.state.forgeEfficiency != null ? clampForgeEff(snap.state.forgeEfficiency) : FORGE_EFF.default;
  forgeLayoutMode = !!snap.state.forgeLayoutMode;
  forgeCoreArea = !!snap.state.forgeCoreArea;
  forgeRegions = snap.state.forgeRegions != null ? clampForgeRegions(snap.state.forgeRegions) : 1;
  forgeWholeFuel = snap.state.forgeWholeFuel !== false;
  forgePureAreas = snap.state.forgePureAreas !== false;
  syncForgeEfficiency();
  setDisabledRecipes(snap.state.disabledRecipes);
  // Snapshots from before outposts were modelled carry only the fixed
  // outpost cost: they keep the current outpost profile and Model outposts.
  if (snap.state.outposts) applyOutpostState(snap.state.outposts);
  if (snap.state.outpostCost != null) outpostCostDefault = snap.state.outpostCost;
  if (snap.state.outpostsOn != null) applyOutpostOptions(snap.state);

  tempPinnedId = null;
  _lastGraph = null;
  _lastFacilityCounts = null;
  _lastPlacementCounts = null;
  invalidateChainCache();
  invalidateMaxCache();

  saveStateNow();
  switchTab('main');
  recomputeAllMax();
  renderAll();
  if (autoSolveOn()) runSolver();
}

function deleteSnapshot(id) {
  const snaps = loadSnapshots().filter(s => s.id !== id);
  saveSnapshots(snaps);
  if (!snaps.length) switchTab('main'); else renderSavedTab();
}

// One compact row per snapshot — name, when, what it makes, net profit, Load —
// that expands to its full product table. Deleting asks first.
function renderSavedTab() {
  const el = document.getElementById('saved-list');
  const snaps = loadSnapshots();
  if (!snaps.length) { el.innerHTML = '<div class="empty-state">No saved productions yet. Use “Save Production” under the product table.</div>'; return; }
  const gridCols = sumGridCols();
  el.innerHTML = snaps.slice().reverse().map(snap => {
    const canLoad = !!snap.state;
    const productRowsHTML = snap.rows.map((r, rowIndex) => {
      const lockMark = r.locked
        ? `<i data-lucide="lock" class="status-icon" style="color:var(--locked);"></i>`
        : `<span class="status-icon status-icon-placeholder"></span>`;
      // Snapshots from before internal use was shown carry only the battery burn.
      const internal = _summaryShowsMade ? r.internalRate || 0 : 0;
      const used = internal + (r.batRate || 0);
      const rateSpan = summaryRateHTML(used > 0 ? (r.grossRate || 0) + internal : r.rate, used, '', _fmtN);
      return buildSumProductRow(`snapshot_${rowIndex}`, r.iconFile, r.name, `<span class="per-min-wrap">${lockMark}${rateSpan}</span>`, r.sell, r.ihr, r.fillIcon);
    }).join('');
    const totals = [
      { label: 'Income', labelStyle: 'color:var(--text2);', valueCls: 'sg-right td-pos', valueHTML: fmt(snap.totalIhr) },
      { label: 'Outpost bill', labelStyle: 'color:var(--text2);', valueCls: 'sg-right td-neg', valueHTML: snap.fixedCost ? `-${fmt(snap.fixedCost)}` : '-' },
      { label: 'Net profit', valueCls: `sg-right ${snap.netHr >= 0 ? 'td-pos' : 'td-neg'}`, valueHTML: `${snap.netHr >= 0 ? '+' : ''}${fmt(snap.netHr)}` },
    ];
    const when = snap.date ? new Date(snap.date).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
    const icons = snap.rows.slice(0, 6).map(r => iconImgHTML(r.iconFile, r.fillIcon, 'snap-ico')).join('');
    return `<details class="snap-row">
      <summary>
        <i data-lucide="chevron-right" class="snap-caret"></i>
        <span class="snap-name">${_esc(snap.name)}</span>
        <span class="snap-when">${_esc(when)}</span>
        <span class="snap-icons">${icons}${snap.rows.length > 6 ? `<span class="snap-more">+${snap.rows.length - 6}</span>` : ''}</span>
        <span class="snap-net ${snap.netHr >= 0 ? 'td-pos' : 'td-neg'}">${snap.netHr >= 0 ? '+' : ''}${fmt(snap.netHr)}<small>/hr</small></span>
        ${canLoad
          ? `<button type="button" class="btn-load-snapshot" onclick="event.preventDefault();loadSnapshot('${snap.id}')">Load</button>`
          : '<span class="snap-legacy">No inputs saved</span>'}
        <button type="button" class="snap-del" onclick="event.preventDefault();deleteSnapshotConfirm('${snap.id}')" aria-label="Delete ${_esc(snap.name)}"><i data-lucide="trash-2"></i></button>
      </summary>
      <div class="sum-grid-scroll"><div class="sum-grid" style="grid-template-columns:${gridCols}">
        <div class="sg-cell sg-head">Product</div>
        <div class="sg-cell sg-head">Per minute</div>
        <div class="sg-cell sg-head sg-right">Price</div>
        <div class="sg-cell sg-head sg-right">Bill / hour</div>
        ${productRowsHTML}
        ${buildSumTotalRows(totals)}
      </div></div>
    </details>`;
  }).join('');
  if (typeof lucide !== 'undefined') lucide.createIcons({ el });
}
function deleteSnapshotConfirm(id) {
  const snap = loadSnapshots().find(s => s.id === id);
  if (snap && confirm(`Delete "${snap.name}"? This can't be undone.`)) deleteSnapshot(id);
}

/* ═══════════════════════════════════════════════
   INIT
═══════════════════════════════════════════════ */
function renderAll() {
  const metaTog = document.getElementById('auto-meta-toggle');
  if (metaTog) metaTog.checked = autoMetaTransfer;
  const xrTog = document.getElementById('xiranite-raw-toggle');
  if (xrTog) xrTog.checked = xiraniteAsRaw;
  const dfTog = document.getElementById('defrag-toggle');
  if (dfTog) dfTog.checked = defragSources;
  syncOutpostsToggle();
  const ceilTog = document.getElementById('round-facilities-toggle');
  if (ceilTog) ceilTog.checked = roundUpFacilities;
  renderResources();
  renderDepot();
  renderFacilities();
  renderProducts();
  renderPowerBatteries();
  computeSummary();
}

// The sidenav is fixed beneath the sticky header and scrolls independently.
// Keep its top edge tied to the header's rendered height across zoom and wraps.
function syncTopNavHeight() {
  const nav = document.querySelector('header.top-nav');
  if (!nav) return;
  document.documentElement.style.setProperty(
    '--top-nav-height', `${nav.getBoundingClientRect().height}px`,
  );
}
syncTopNavHeight();
syncSidePaneInert();
window.addEventListener('resize', syncTopNavHeight, { passive: true });
if (typeof ResizeObserver !== 'undefined') {
  const topNav = document.querySelector('header.top-nav');
  if (topNav) new ResizeObserver(syncTopNavHeight).observe(topNav);
}

// Global click handler — close all search portals
document.addEventListener('click', e => {
  const depotPortal = document.getElementById('depot-portal');
  if (depotPortal && depotPortal.style.display !== 'none') {
    const input = document.getElementById('new-depot-input');
    if (input && !input.contains(e.target) && !depotPortal.contains(e.target)) closeDepotSearch();
  }
  const pricePortal = document.getElementById('price-portal');
  if (pricePortal && pricePortal.style.display !== 'none') {
    const input = document.getElementById('price-search-input');
    if (input && !input.contains(e.target) && !pricePortal.contains(e.target)) closePriceSearch();
  }
  const rawportal = document.getElementById('raw-portal');
  if (rawportal && rawportal.style.display !== 'none') {
    const input = document.getElementById('new-raw-input');
    if (input && !input.contains(e.target) && !rawportal.contains(e.target)) closeRawSearch();
  }
  const ftportal = document.getElementById('ft-portal');
  if (ftportal && ftportal.style.display !== 'none') {
    const input = document.getElementById('new-fac-name');
    if (input && !input.contains(e.target) && !ftportal.contains(e.target)) closeFacTypeSearch();
  }
  const pportal = document.getElementById('prod-portal');
  if (pportal && pportal.style.display !== 'none') {
    const input = document.getElementById('new-prod-input');
    if (input && !input.contains(e.target) && !pportal.contains(e.target)) closeProdSearch();
  }
  const bportal = document.getElementById('bat-portal');
  if (bportal && bportal.style.display !== 'none') {
    const input = document.getElementById('power-bat-input');
    if (input && !input.contains(e.target) && !bportal.contains(e.target)) closeBatSearch();
  }
});

Promise.all([loadPrices(), loadState()]).then(() => {
  initPriceProfiles();
  encodeStateToUrl(); // normalize URL to compact base36 format on load
  renderAll();
  // Always run once on load to populate usage bars. When auto-solve is off,
  // use pinAll=true so all rates are treated as fixed — no state is modified.
  if (isHighsReady() && production.length) runSolver(false, !autoSolveOn());
});
