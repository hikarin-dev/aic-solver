/* ═══════════════════════════════════════════════════════════════
   usage_views.js — Tree, Graph and Cost views of the
   Resource & Facility Usage panel.

   Loaded before endfield_calculator.js. Everything here is a
   declaration; the data globals it reads (itemById, recipeById,
   production, powerBatteries, rawLimits, roundUpFacilities, …) are
   only touched at call time, by which point they all exist.

   §1  View state and switching
   §2  Flow model — item graph, sinks, per-sink attribution
   §3  Shared helpers
   §4  Panel chrome — view tabs, KPI strip, building chips
   §5  Tree view
   §6  Graph view — layout, viewport, minimap, inspector, PNG, fullscreen
   §7  Cost view
   §8  Dispatcher (renderUsagePanel)
═══════════════════════════════════════════════════════════════ */


/* ── §1  VIEW STATE ───────────────────────────────────────────── */

const USAGE_VIEW_KEY = 'epc_usage_view';
// The Summary tab carries the product table and the resource/building bars
// (formerly their own "Bars" tab) side by side.
const USAGE_VIEW_IDS = ['summary', 'tree', 'graph', 'cost'];
const USAGE_VIEW_LABELS = { summary: 'Summary', tree: 'Tree', graph: 'Graph', cost: 'Cost' };

// A UI preference, not part of the shared build, so it lives outside the
// epc_v2 blob and the URL hash (which always wins on reload).
let usageView = (() => {
  try {
    const v = localStorage.getItem(USAGE_VIEW_KEY);
    return USAGE_VIEW_IDS.includes(v) ? v : 'summary';
  } catch { return 'summary'; }
})();

// Income / outpost bill / net profit from the last renderSummaryTable, for
// the stats bar that sits above every tab.
let _lastSummaryTotals = null;

function setUsageView(view) {
  if (!USAGE_VIEW_IDS.includes(view) || view === usageView) return;
  usageView = view;
  try { localStorage.setItem(USAGE_VIEW_KEY, view); } catch {}
  renderUsagePanel(_lastPlanAggregates, false);
}


/* ── §2  FLOW MODEL ───────────────────────────────────────────────

   Items are the nodes. Each active recipe names one *main* output — the
   first output something in the plan actually needs — and its inputs flow
   into that main output. Every other output is a byproduct: it arrives free
   and costs nothing upstream. Recipes with no outputs (water treatment,
   vaporisers) feed a single "Waste disposal" sink.

   Each unit leaving the plan goes to a sink: a product being sold, fuel in
   a Thermal Bank, or surplus. usageUpstream() pushes a sink's demand back
   through the producers in proportion to how much of each item they make,
   so recipe loops converge rather than recurse forever.
──────────────────────────────────────────────────────────────── */

const USAGE_EPS = 1e-6;
// A leftover smaller than this rounds to "0" in uvRate (two decimals), so it
// is LP noise rather than surplus -- notably in pin-all solves while sliding
// with the auto solver off.
const SURPLUS_EPS = 0.005;
// Items never reported as surplus. Inergen vents out-supply any plan, so
// leftover Inergen is untapped capacity, not waste worth flagging.
const SURPLUS_HIDDEN = new Set(['item_gas_inert']);
const SINK_POWER = '@power';
const SINK_SURPLUS = '@surplus';
const SINK_DISPOSAL = '@disposal';
const PSEUDO_SELL = '@sell';
const PSEUDO_IMPORT = '@import';
const SINK_COLORS = ['#60a5fa', '#f97316', '#4ade80', '#c084fc', '#f472b6', '#2dd4bf', '#facc15', '#fb7185', '#a3e635', '#38bdf8', '#e879f9', '#fdba74'];
const SINK_FIXED_COLORS = { [SINK_POWER]: '#fbbf24', [SINK_SURPLUS]: '#a1a1aa', [SINK_DISPOSAL]: '#78716c' };

function buildUsageModel(plan) {
  if (!plan?.scaledCounts?.size) return null;
  const items = new Map();
  const node = id => {
    let n = items.get(id);
    if (!n) {
      n = {
        id, gen: 0, mainGen: 0, byGen: 0, imported: 0, con: 0, supply: 0, out: 0,
        raw: false, leaf: false, target: 0, sell: 0, power: 0, surplus: 0,
        producers: [], consumers: [], byFrom: [],
      };
      items.set(id, n);
    }
    return n;
  };

  const recipes = [];
  plan.scaledCounts.forEach((active, rid) => {
    const recipe = _lastGraph?.recipeNodes?.get(rid) || recipeById[rid];
    if (!recipe || !(active > 1e-9)) return;
    const t = recipe.craftingTime || 1;
    const ins = (recipe.inputs || []).map(x => ({ itemId: x.itemId, rate: calcRate(x.amount, t) * active }));
    const drain = sustainDrainForRecipe(recipe);
    if (drain) ins.push({ itemId: drain.itemId, rate: drain.ratePerMinute * active, catalyst: true });
    const outs = (recipe.outputs || []).map(x => ({ itemId: x.itemId, rate: calcRate(x.amount, t) * active }));
    const r = { rid, recipe, active, facilityId: recipe.facilityId, ins, outs, main: null };
    recipes.push(r);
    ins.forEach(x => { const n = node(x.itemId); n.con += x.rate; n.consumers.push({ r, rate: x.rate }); });
    outs.forEach(x => { node(x.itemId).gen += x.rate; });
  });

  production.forEach(p => { if (p.rate > USAGE_EPS) node(p.id).target += p.rate; });
  const batteryRate = {};
  powerBatteries.forEach(b => {
    const rate = Math.max(0, Number(b.rate) || 0);
    if (rate > USAGE_EPS) { batteryRate[b.matId] = (batteryRate[b.matId] || 0) + rate; node(b.matId); }
  });
  const meta = plan.metastorageImport;
  if (meta?.itemId && meta.ratePerMinute > 1e-9) {
    const n = node(meta.itemId);
    n.imported += meta.ratePerMinute;
    n.gen += meta.ratePerMinute;
  }

  items.forEach(n => {
    const rawUse = plan.rawUse?.[n.id] || 0;
    n.raw = rawUse > 1e-9 || (forcedRawSet.has(n.id) && n.gen <= 1e-9);
    n.supply = n.raw ? Math.max(rawUse, n.con) : n.gen;
    n.leaf = n.raw || n.gen <= 1e-9;
  });

  const disposalRecipes = [];
  recipes.forEach(r => {
    if (!r.outs.length) { r.main = SINK_DISPOSAL; disposalRecipes.push(r); return; }
    const needed = r.outs.find(o => {
      const n = items.get(o.itemId);
      return !n.raw && (n.con > 1e-9 || n.target > 1e-9 || batteryRate[o.itemId]);
    });
    r.main = (needed || r.outs[0]).itemId;
    r.outs.forEach(o => {
      const n = items.get(o.itemId);
      if (o.itemId === r.main) { n.mainGen += o.rate; n.producers.push({ r, rate: o.rate }); }
      else { n.byGen += o.rate; n.byFrom.push({ r, from: r.main, rate: o.rate }); }
    });
  });

  items.forEach(n => {
    let left = Math.max(0, n.supply - n.con);
    const bat = batteryRate[n.id] || 0;
    n.power = Math.min(bat, left); left -= n.power;
    n.sell = Math.min(Math.max(0, n.target - bat), left); left -= n.sell;
    n.surplus = left >= SURPLUS_EPS && !SURPLUS_HIDDEN.has(n.id) ? left : 0;
    n.out = n.raw ? n.supply : Math.max(n.gen, n.con + n.power + n.sell + n.surplus);
  });

  // Edges between items, keyed from>to.
  const edges = new Map();
  const addEdge = (from, to, rate, kind) => {
    if (from === to || !(rate > USAGE_EPS)) return;
    const key = `${from}>${to}`;
    const e = edges.get(key);
    if (e) { e.rate += rate; if (kind === 'input') e.kind = 'input'; }
    else edges.set(key, { key, from, to, rate, kind });
  };
  recipes.forEach(r => {
    r.ins.forEach(x => addEdge(x.itemId, r.main, x.rate, r.main === SINK_DISPOSAL ? 'disposal' : x.catalyst ? 'catalyst' : 'input'));
    r.outs.forEach(o => {
      if (o.itemId !== r.main && !items.get(o.itemId).raw) addEdge(r.main, o.itemId, o.rate, 'byproduct');
    });
  });
  items.forEach(n => { if (n.power > USAGE_EPS) addEdge(n.id, SINK_POWER, n.power, 'power'); });

  // Sinks, in production-list order so colours follow the side pane.
  const sinks = [];
  const seen = new Set();
  production.forEach(p => {
    const n = items.get(p.id);
    if (!n || !(n.sell > USAGE_EPS) || seen.has(p.id)) return;
    seen.add(p.id);
    sinks.push({ id: p.id, kind: 'product', rate: n.sell, demands: [[p.id, n.sell]], recipes: [] });
  });
  const sumOf = key => [...items.values()].filter(n => n[key] > USAGE_EPS);
  const powerItems = sumOf('power');
  if (powerItems.length) sinks.push({
    id: SINK_POWER, kind: 'power', rate: powerItems.reduce((s, n) => s + n.power, 0),
    demands: powerItems.map(n => [n.id, n.power]), recipes: [],
  });
  const surplusItems = sumOf('surplus');
  if (surplusItems.length) sinks.push({
    id: SINK_SURPLUS, kind: 'surplus', rate: surplusItems.reduce((s, n) => s + n.surplus, 0),
    demands: surplusItems.map(n => [n.id, n.surplus]), recipes: [],
  });
  if (disposalRecipes.length) sinks.push({
    id: SINK_DISPOSAL, kind: 'disposal', rate: 0, demands: [], recipes: disposalRecipes.map(r => [r, 1]),
  });
  sinks.forEach((s, i) => { s.color = SINK_FIXED_COLORS[s.id] || SINK_COLORS[i % SINK_COLORS.length]; });

  const model = { plan, items, recipes, edges, sinks, disposalRecipes, batteryRate, mix: null };
  model.sinkById = new Map(sinks.map(s => [s.id, s]));
  const defrag = typeof defragSources !== 'undefined' && defragSources ? usageDefrag(model) : null;
  model.mix = defrag ? defrag.mix : null;
  model.attr = new Map(sinks.map((s, i) => [s.id, defrag ? defrag.attr[i] : usageUpstream(model, s.demands, s.recipes)]));
  return model;
}

/* Defrag ("Defrag sources" in Advanced Settings). By default an item made
   several ways reaches everything that uses it as the same blend of all its
   sources: with Xiranite from both the forges and a Transmuting Unit, every
   product is charged a little of each. Defrag hands each sink its own source
   where it can, so most draw from one and at most a few are left blended.

   It is bookkeeping only: how much every recipe runs is the solve's and does
   not move. What changes is which sink each unit is counted against, which is
   what Tree, Graph colours and Cost read.

   Per item with several sources, the sinks' demands are fitted into the
   sources' outputs largest demand first: into the smallest source that still
   holds it whole, or failing that the largest remaining one, spilling the
   rest on. That leaves at most (sinks + sources - 1) links where the blend
   has (sinks x sources). A sink's demand on an item depends on how the items
   downstream of it were sourced, so the fit is repeated until the demands
   stop moving: one pass per level of such items, more only around a recipe
   loop. If it does not settle, the plan keeps the plain blend.

   Returns { mix, attr }: mix is sinkId -> itemId -> (source -> share of that
   sink's demand), a source being a producing recipe or USAGE_FREE (byproducts
   and imports together); attr is each sink's attribution under that mix, in
   model.sinks order. Null when nothing is made more than one way. */
const USAGE_FREE = '@free';
const USAGE_DEFRAG_PASSES = 8;

function usageDefrag(model) {
  const multi = [...model.items.values()].filter(n =>
    !n.leaf && n.gen > 1e-9 && n.producers.length + (n.byGen + n.imported > USAGE_EPS ? 1 : 0) > 1);
  if (!multi.length) return null;
  const mix = new Map(model.sinks.map(s => [s.id, new Map()]));
  let before = null;
  for (let pass = 0; pass < USAGE_DEFRAG_PASSES; pass++) {
    const attr = model.sinks.map(s => usageUpstream(model, s.demands, s.recipes, mix.get(s.id)));
    const demand = multi.map(n => attr.map(a => a.total.get(n.id) || 0));
    if (before && demand.every((row, k) => row.every((v, i) => Math.abs(v - before[k][i]) < 1e-6)))
      return { mix, attr };
    multi.forEach((n, k) => usageDefragItem(model, n, demand[k], mix));
    before = demand;
  }
  return null;
}

// Fit one item's per-sink demands into its sources and record each sink's mix.
function usageDefragItem(model, n, demand, mix) {
  const sources = n.producers.map(({ r, rate }) => ({ key: r, left: rate }));
  if (n.byGen + n.imported > USAGE_EPS) sources.push({ key: USAGE_FREE, left: n.byGen + n.imported });
  // Demand and supply agree but for rounding; scale so every source is used up.
  const want = demand.reduce((s, v) => s + v, 0);
  const have = sources.reduce((s, x) => s + x.left, 0);
  if (!(want > 1e-9) || !(have > 1e-9)) return;
  sources.forEach(x => { x.left *= want / have; });
  const tol = 1e-9 * want;
  demand.map((v, i) => [v, i]).filter(([v]) => v > tol).sort((a, b) => b[0] - a[0] || a[1] - b[1]).forEach(([need, i]) => {
    const share = new Map();
    let rest = need;
    while (rest > tol) {
      const open = sources.filter(x => x.left > tol);
      if (!open.length) break;
      const fits = open.filter(x => x.left >= rest - tol).sort((a, b) => a.left - b.left)[0];
      const from = fits || open.sort((a, b) => b.left - a.left)[0];
      const take = Math.min(rest, from.left);
      share.set(from.key, (share.get(from.key) || 0) + take / need);
      from.left -= take;
      rest -= take;
    }
    mix.get(model.sinks[i].id).set(n.id, share);
  });
}

// How `q`/min of item n is sourced: the fraction of each producing recipe's
// activity it takes, and of the item's free supply (byproducts, imports).
// Inside a sink's branch under defrag that follows the sink's own mix;
// otherwise every source gives the same fraction.
function usageSourcesFor(model, n, q, sinkId = null) {
  const share = sinkId ? model.mix?.get(sinkId)?.get(n.id) : null;
  if (!share) {
    const f = q / n.gen;
    return { parts: n.producers.map(({ r }) => ({ r, frac: f })), freeFrac: f };
  }
  const free = n.byGen + n.imported;
  return {
    parts: n.producers.map(({ r, rate }) => ({ r, frac: q * (share.get(r) || 0) / rate })).filter(p => p.frac > 1e-12),
    freeFrac: free > USAGE_EPS ? q * (share.get(USAGE_FREE) || 0) / free : 0,
  };
}

// Push `demands` ([itemId, rate]) and whole-recipe fractions back to raw
// materials. Returns total demand per item and the fraction of each recipe's
// activity the demand accounts for. `mix` (itemId -> source shares, one
// sink's from usageDefrag) says which sources serve the demand on an item;
// an item it does not list draws on all of its sources alike.
function usageUpstream(model, demands, recipeFracs = [], mix = null) {
  const total = new Map();
  const recFrac = new Map();
  const pending = new Map();
  const queue = [];
  const push = (id, v) => {
    if (!(v > 1e-12)) return;
    const had = pending.get(id) || 0;
    pending.set(id, had + v);
    if (!had) queue.push(id);
  };
  const pushRecipe = (r, frac) => {
    recFrac.set(r, (recFrac.get(r) || 0) + frac);
    r.ins.forEach(x => push(x.itemId, x.rate * frac));
  };
  demands.forEach(([id, v]) => push(id, v));
  recipeFracs.forEach(([r, f]) => pushRecipe(r, f));
  // A pure recycling loop has gain 1 and never drains; the step cap bounds it.
  let steps = 0;
  while (queue.length && steps++ < 200000) {
    const id = queue.shift();
    const p = pending.get(id) || 0;
    pending.delete(id);
    total.set(id, (total.get(id) || 0) + p);
    const n = model.items.get(id);
    if (!n || n.leaf || !(n.gen > 1e-12)) continue;
    const share = mix?.get(id);
    if (share) {
      n.producers.forEach(({ r, rate }) => {
        const part = share.get(r);
        if (part > 0 && rate > 1e-12) pushRecipe(r, p * part / rate);
      });
      continue;
    }
    const f = p / n.gen;
    if (!(f > 1e-12)) continue;
    n.producers.forEach(({ r }) => pushRecipe(r, f));
  }
  return { total, recFrac };
}

// Share of an item's whole outflow that ends up in each sink.
function usageSinkShares(model, itemId) {
  const n = model.items.get(itemId);
  const denom = n?.out || 0;
  if (!(denom > 1e-9)) return [];
  return model.sinks
    .map(s => ({ sink: s, share: Math.min(1, (model.attr.get(s.id).total.get(itemId) || 0) / denom) }))
    .filter(x => x.share > 1e-4);
}

// Raw materials pulled by `rate` of `itemId`, largest first. Under defrag the
// answer depends on whose it is: inside a sink's branch (`sinkId`) it follows
// that sink's sources, and for the item at large each sink's part of it is
// traced its own way.
function usageRawCost(model, itemId, rate, sinkId = null) {
  const total = new Map();
  const add = (v, mix = null) => usageUpstream(model, [[itemId, v]], [], mix).total
    .forEach((x, id) => total.set(id, (total.get(id) || 0) + x));
  const parts = model.mix && !sinkId
    ? model.sinks.map(s => [s.id, model.attr.get(s.id).total.get(itemId) || 0]).filter(([, v]) => v > 1e-9)
    : [];
  const whole = parts.reduce((s, [, v]) => s + v, 0);
  if (model.mix && sinkId) add(rate, model.mix.get(sinkId));
  else if (whole > 1e-9) parts.forEach(([sid, v]) => add(rate * v / whole, model.mix.get(sid)));
  else add(rate);
  return [...total.entries()]
    .filter(([id, v]) => id !== itemId && model.items.get(id)?.raw && v > 1e-6)
    .sort((a, b) => b[1] - a[1]);
}

// Under defrag, the share of an edge's flow each sink accounts for: the edge
// from > to runs through the recipes that make `to` from `from`, and a sink
// owns whatever part of each recipe its attribution does. Null for edges that
// are not a recipe's intake (byproducts, power), which keep the item's shares.
function usageEdgeSinkShares(model, e) {
  if (!model.mix || (e.kind !== 'input' && e.kind !== 'catalyst')) return null;
  const through = [];
  model.recipes.forEach(r => {
    if (r.main !== e.to) return;
    r.ins.forEach(x => { if (x.itemId === e.from) through.push([r, x.rate]); });
  });
  if (!through.length || !(e.rate > 1e-9)) return null;
  return model.sinks
    .map(s => {
      const frac = model.attr.get(s.id).recFrac;
      return { sink: s, share: Math.min(1, through.reduce((sum, [r, rate]) => sum + rate * (frac.get(r) || 0), 0) / e.rate) };
    })
    .filter(x => x.share > 1e-4);
}

// Facility counts behind a recipe-fraction map plus raw pickups, keyed by facility.
function usageFacilitiesFor(model, attribution) {
  const out = new Map();
  const add = (fid, v) => { if (fid && v > 1e-9) out.set(fid, (out.get(fid) || 0) + v); };
  attribution.recFrac.forEach((f, r) => add(r.facilityId, f * r.active));
  attribution.total.forEach((v, id) => {
    const n = model.items.get(id);
    if (!n?.raw) return;
    const src = rawMaterialSourcesDB[id];
    if (src?.ratePerMinute > 0) add(src.facilityId, v / src.ratePerMinute);
  });
  return out;
}


/* ── §3  SHARED HELPERS ───────────────────────────────────────── */

// The hints say "tap" on a screen that cannot hover (a tap sends the same
// mouseover / mouseenter the hover handlers listen for).
const UV_NO_HOVER = window.matchMedia('(hover: none)');
const uvHover = cap => UV_NO_HOVER.matches ? (cap ? 'Tap' : 'tap') : (cap ? 'Hover' : 'hover');
// Numbers drop zero decimals: 600.0 → "600", 2.50 → "2.5".
const uvTrimZeros = s => s.includes('.') ? s.replace(/\.?0+$/, '') : s;
function uvRate(v) {
  if (!(Math.abs(v) > 1e-9)) return '0';
  const a = Math.abs(v);
  if (a >= 1000) return Math.round(v).toLocaleString('en');
  if (a >= 10) return uvTrimZeros(v.toFixed(1));
  return uvTrimZeros(v.toFixed(2));
}
// Power in watts, with thousands separators and at most one decimal.
function uvPower(v, signed = false) {
  const s = (Math.round(v * 10) / 10).toLocaleString('en', { maximumFractionDigits: 1 });
  return `${signed && v >= 0 ? '+' : ''}${s} W`;
}
function uvPct(share) {
  return share > 0 && share < 0.01 ? '&lt;1%' : `${(share * 100).toFixed(0)}%`;
}
// Building counts, with thousands separators like the stats bar's total.
function uvCount(v) {
  if (!(v > 1e-9)) return '—';
  if (roundUpFacilities) return Math.ceil(v - 1e-9).toLocaleString('en');
  return v >= 100 ? Number(v.toFixed(0)).toLocaleString('en') : uvTrimZeros(v >= 10 ? v.toFixed(1) : v.toFixed(2));
}

function uvNodeInfo(model, id) {
  if (id === SINK_POWER) return { name: 'Thermal Banks', facIcon: facilityTypeById.power_station_1?.iconFile || 'power_station_1.webp' };
  if (id === SINK_SURPLUS) return { name: 'Surplus' };
  if (id === PSEUDO_SELL) return { name: 'Sold as product' };
  if (id === PSEUDO_IMPORT) return { name: 'Metastorage import' };
  if (id === SINK_DISPOSAL) {
    const fid = model?.disposalRecipes[0]?.facilityId;
    return { name: 'Waste disposal', facIcon: fid ? facilityTypeById[fid]?.iconFile : null };
  }
  const item = itemById[id];
  const n = model?.items.get(id);
  return {
    name: n?.raw ? rawMaterialDisplayName(item || id) : (item?.name || id),
    iconFile: item?.iconFile, fillIcon: item?.fillIcon, item,
  };
}
function uvIconHTML(model, id, cls = 'uv-ico') {
  const info = uvNodeInfo(model, id);
  if (info.item) return itemIconHTML(info.item, cls);
  if (info.facIcon) return `<img src="assets/icons/facilities/${info.facIcon}" class="${cls}" alt="">`;
  return `<span class="${cls} uv-ico-blank"></span>`;
}
function uvFacIconHTML(fid, cls = 'uv-ico-s') {
  const file = facilityTypeById[fid]?.iconFile || `${fid}.webp`;
  return `<img src="assets/icons/facilities/${file}" class="${cls}" alt="" onerror="this.style.visibility='hidden'">`;
}
function uvSinkName(model, sink) { return uvNodeInfo(model, sink.id).name; }

function uvRawCap(itemId) {
  // Forge Xiranite has no raw limit of its own: the forge count caps it.
  if (itemId === FORGE_XIRANITE_ID) return forgeXiraniteCap();
  const rl = rawLimits.find(r => r.matId === itemId);
  return rl && rl.cap != null && rl.cap !== '' ? Number(rl.cap) : null;
}
function uvCapMeter(itemId, used) {
  const cap = uvRawCap(itemId);
  if (cap == null || !(cap > 0)) return '';
  const r = used / cap;
  const cls = r > 1 + 1e-6 ? 'over' : r >= 0.98 ? 'full' : r >= 0.85 ? 'near' : '';
  return `<span class="uv-cap ${cls}"><span class="uv-cap-bar"><i style="width:${Math.min(100, r * 100).toFixed(1)}%"></i></span><span class="uv-num">${uvRate(used)}/${cap}</span></span>`;
}
// Facilities making an item, as [fid, count] for `frac` of its production.
function uvProducerFacilities(n, frac = 1) {
  const m = new Map();
  n.producers.forEach(({ r }) => m.set(r.facilityId, (m.get(r.facilityId) || 0) + r.active * frac));
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}
function uvRawPickup(n, rate) {
  const src = rawMaterialSourcesDB[n.id];
  return src?.ratePerMinute > 0 ? [[src.facilityId, rate / src.ratePerMinute]] : [];
}
function uvFacCell(list, dim = false) {
  if (!list.length) return '<span class="uv-muted">—</span>';
  const [fid, c] = list[0];
  const more = list.length > 1 ? `<span class="uv-muted">+${list.length - 1}</span>` : '';
  // The cell shows an icon and one count: name the building(s), and give the
  // other buildings' counts, which are not on screen.
  const title = list.length > 1
    ? list.map(([f, v]) => `${facilityTypeById[f]?.name || f} ×${uvCount(v)}`).join(', ')
    : facilityTypeById[fid]?.name || fid;
  return `<span class="uv-fac${dim ? ' dim' : ''}" aria-label="${_esc(title)}">${uvFacIconHTML(fid)}<span class="uv-num">×${uvCount(c)}</span>${more}</span>`;
}


/* ── §4  PANEL CHROME ─────────────────────────────────────────── */

function renderUsageToolbar() {
  const el = document.getElementById('usage-toolbar');
  if (!el) return;
  if (!el.dataset.built) {
    el.dataset.built = '1';
    el.innerHTML = `
      <div class="tabs uv-tabs" role="tablist" aria-label="Usage view">
        ${USAGE_VIEW_IDS.map(v => `<button type="button" class="tab" role="tab" data-usage-view="${v}" onclick="setUsageView('${v}')">${USAGE_VIEW_LABELS[v]}</button>`).join('')}
      </div>
      <div class="tabs uv-forge-tab" id="uv-forge-tab" hidden>
        <button type="button" class="tab" onclick="switchTab('forge')" aria-haspopup="dialog">Forge plan</button>
      </div>`;
    const round = document.getElementById('usage-round');
    if (round) round.innerHTML = `
      <label class="usage-header-toggle uv-round">
        <span>Round up facilities</span>
        <span class="tog-wrap">
          <input type="checkbox" class="tog-cb" id="round-facilities-toggle"
            onchange="roundUpFacilities=this.checked;saveState();computeSummary()">
          <span class="tog-track"></span>
        </span>
      </label>`;
  }
  el.querySelectorAll('[data-usage-view]').forEach(b => {
    const on = b.dataset.usageView === usageView;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  const tog = document.getElementById('round-facilities-toggle');
  if (tog) tog.checked = roundUpFacilities;
  const forgeTab = document.getElementById('uv-forge-tab');
  if (forgeTab) forgeTab.hidden = !(forgeLayoutMode && forgeLayoutsAvailable());
}

// One thin row above every tab: money on the left, buildings and power on
// the right. Built once, then only its numbers change, so a slider drag
// never rebuilds it.
function renderUsageKpis(plan) {
  const el = document.getElementById('usage-kpis');
  if (!el) return;
  const count = v => roundUpFacilities
    ? Math.ceil(Math.max(0, v) - 1e-9).toLocaleString('en')
    : (Math.max(0, v) || 0).toLocaleString('en', { maximumFractionDigits: 2 });
  const signed = v => `${v >= 0 ? '+' : ''}${fmt(v)}`;
  const t = _lastSummaryTotals;
  const stats = [
    ['income', 'Income / hr', t ? fmt(t.income) : '—', t && t.income > 0 ? 'td-pos' : ''],
    ['bill', 'Outpost bill', t ? `−${fmt(t.bill)}` : '—', t ? 'td-neg' : ''],
    ['net', 'Net profit', t ? signed(t.net) : '—', t ? (t.net >= 0 ? 'td-pos' : 'td-neg') : ''],
    ['facilities', 'Facilities', plan ? count(plan.totalFacilities) : '—', ''],
    ['draw', 'Power draw', plan ? uvPower(plan.totalPowerConsumption) : '—', ''],
    ['generated', 'Power generated', plan ? uvPower(plan.totalPowerGeneration) : '—', ''],
    ['balance', 'Power balance', plan ? uvPower(plan.netPower, true) : '—', plan ? (plan.netPower >= 0 ? 'td-pos' : 'td-neg') : ''],
  ];
  if (!el.dataset.built) {
    el.dataset.built = '1';
    el.innerHTML = stats.map(([key, label], i) =>
      `${i === 3 ? '<span class="ws-stat-sep" aria-hidden="true"></span>' : ''}<div class="ws-stat" data-usage-kpi="${key}"><span>${label}</span><strong class="uv-num"></strong></div>`).join('');
  }
  stats.forEach(([key, , value, cls]) => {
    const strong = el.querySelector(`[data-usage-kpi="${key}"] strong`);
    if (!strong) return;
    strong.textContent = value;
    strong.className = `uv-num ${cls}`;
  });
}



/* ── §5  TREE VIEW ────────────────────────────────────────────── */

// hoverKey: the row being traced. pinKey: a row clicked to hold its trace
// while the pointer goes elsewhere. fac: the building type being stepped
// through from the details list, { fid, i } with i the row it is on.
const _uvTree = { mode: 'products', open: new Set(), seeded: new Set(), hoverKey: null, pinKey: null, fac: null, model: null };

// How the details list orders its buildings: by how many the plan has, or by
// name, either way up. A UI preference, kept like the active tab.
const UV_FAC_SORT_KEY = 'epc_tree_fac_sort';
const _uvFacSort = (() => {
  let v = null;
  try { v = JSON.parse(localStorage.getItem(UV_FAC_SORT_KEY)); } catch {}
  return { by: v?.by === 'name' ? 'name' : 'count', dir: v?.dir === 'asc' ? 'asc' : v?.dir === 'desc' ? 'desc' : v?.by === 'name' ? 'asc' : 'desc' };
})();
function uvSetFacSort(by, dir) {
  // Picking a column starts it the usual way up: most first, or A to Z.
  _uvFacSort.dir = dir || (by === _uvFacSort.by ? _uvFacSort.dir : by === 'name' ? 'asc' : 'desc');
  _uvFacSort.by = by;
  try { localStorage.setItem(UV_FAC_SORT_KEY, JSON.stringify(_uvFacSort)); } catch {}
}
function uvSortFacs(list) {   // [[facilityId, count], ...]
  const name = fid => facilityTypeById[fid]?.name || fid;
  const byName = (a, b) => name(a[0]).localeCompare(name(b[0]));
  const flip = _uvFacSort.dir === 'asc' ? 1 : -1;
  return list.slice().sort(_uvFacSort.by === 'name'
    ? (a, b) => flip * byName(a, b)
    : (a, b) => flip * (a[1] - b[1]) || byName(a, b));
}
const UV_TREE_ROW_LIMIT = 2500;
const UV_CARET = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function uvTreeRoots(model) {
  if (_uvTree.mode === 'products') {
    return model.sinks.map(s => ({ id: s.id, q: s.rate, key: s.id, kind: s.kind === 'product' ? 'item' : s.kind }));
  }
  return [...model.items.values()]
    .filter(n => n.raw && n.supply > USAGE_EPS)
    .sort((a, b) => rawOrderIndex(a.id) - rawOrderIndex(b.id) || b.supply - a.supply)
    .map(n => ({ id: n.id, eq: n.supply, unit: n.id, key: n.id, kind: 'item' }));
}

// Children of a tree node. Products mode: what the branch is made from, at
// the rate this branch needs. Raw mode: where the branch's flow goes, in
// units of the raw material at the top.
function uvTreeChildren(model, node, path) {
  const out = [];
  const child = (id, extra) => {
    const loop = path.has(id);
    out.push({ id, key: `${node.key}>${id}`, kind: 'item', loop, ...extra });
  };
  if (_uvTree.mode === 'products') {
    if (node.kind === 'power' || node.kind === 'surplus') {
      const key = node.kind === 'power' ? 'power' : 'surplus';
      [...model.items.values()].filter(n => n[key] > USAGE_EPS).sort((a, b) => b[key] - a[key])
        .forEach(n => child(n.id, { q: n[key] }));
      return out;
    }
    if (node.kind === 'disposal') {
      const acc = new Map();
      model.disposalRecipes.forEach(r => r.ins.forEach(x => acc.set(x.itemId, (acc.get(x.itemId) || 0) + x.rate)));
      [...acc.entries()].sort((a, b) => b[1] - a[1]).forEach(([id, q]) => child(id, { q }));
      return out;
    }
    const n = model.items.get(node.id);
    if (!n || n.leaf || node.loop || node.kind !== 'item' || !(n.gen > 1e-12)) return out;
    // The branch's own sources: under defrag, the ones its sink was given.
    const src = usageSourcesFor(model, n, node.q, uvTreeSinkOf(node));
    const acc = new Map();
    src.parts.forEach(({ r, frac }) => r.ins.forEach(x => {
      const e = acc.get(x.itemId) || { q: 0, catalyst: false };
      e.q += x.rate * frac;
      e.catalyst = e.catalyst || !!x.catalyst;
      acc.set(x.itemId, e);
    }));
    [...acc.entries()].sort((a, b) => b[1].q - a[1].q).forEach(([id, e]) => child(id, { q: e.q, catalyst: e.catalyst }));
    if (src.freeFrac > 1e-12) {
      n.byFrom.forEach(b => out.push({ id: b.from, key: `${node.key}>~${b.from}`, kind: 'byproduct', q: b.rate * src.freeFrac, of: node.id }));
      if (n.imported > USAGE_EPS) out.push({ id: PSEUDO_IMPORT, key: `${node.key}>${PSEUDO_IMPORT}`, kind: 'import', q: n.imported * src.freeFrac });
    }
    return out;
  }

  // Raw mode.
  const n = model.items.get(node.id);
  if (!n || node.loop || node.kind !== 'item') return out;
  if (model.mix) return uvTreeFlowChildren(model, node, n, child, out);
  const denom = n.out || n.supply;
  if (!(denom > 1e-12)) return out;
  const acc = new Map();
  n.consumers.forEach(({ r, rate }) => acc.set(r.main, (acc.get(r.main) || 0) + node.eq * rate / denom));
  [...acc.entries()].sort((a, b) => b[1] - a[1]).forEach(([id, eq]) => {
    if (id === SINK_DISPOSAL) out.push({ id, key: `${node.key}>${id}`, kind: 'disposal-leaf', eq, unit: node.unit });
    else child(id, { eq, unit: node.unit });
  });
  const leaf = (id, v, kind) => { if (v > USAGE_EPS) out.push({ id, key: `${node.key}>${id}`, kind, eq: node.eq * v / denom, unit: node.unit }); };
  leaf(PSEUDO_SELL, n.sell, 'sell');
  leaf(SINK_POWER, n.power, 'power-leaf');
  leaf(SINK_SURPLUS, n.surplus, 'surplus-leaf');
  return out;
}

// The sink a products-mode branch hangs from: its root.
function uvTreeSinkOf(node) {
  return _uvTree.mode === 'products' ? String(node.key).split('>')[0] : null;
}

// Raw mode under defrag. With every sink on its own sources, where a branch's
// flow goes next depends on whose flow it is, so each node carries its flow
// split by sink (bySink) and every sink's part follows that sink's own use of
// the item: the recipes it runs on it, and what it takes of it directly.
function uvTreeFlowChildren(model, node, n, child, out) {
  let by = node.bySink;
  if (!by) {   // a root: the raw material, shared out by how much each sink draws
    const draws = model.sinks.map(s => [s.id, model.attr.get(s.id).total.get(node.id) || 0]).filter(([, v]) => v > 1e-9);
    const all = draws.reduce((s, [, v]) => s + v, 0);
    by = new Map(all > 1e-9 ? draws.map(([sid, v]) => [sid, node.eq * v / all]) : []);
  }
  const kids = new Map();
  const ends = { sell: 0, power: 0, surplus: 0 };
  by.forEach((amount, sid) => {
    const sink = model.sinkById.get(sid);
    const attr = model.attr.get(sid);
    const drawn = attr.total.get(node.id) || 0;
    if (!sink || !(drawn > 1e-12) || !(amount > 1e-12)) return;
    n.consumers.forEach(({ r, rate }) => {
      const v = amount * rate * (attr.recFrac.get(r) || 0) / drawn;
      if (!(v > 1e-12)) return;
      let k = kids.get(r.main);
      if (!k) kids.set(r.main, k = { eq: 0, bySink: new Map() });
      k.eq += v;
      k.bySink.set(sid, (k.bySink.get(sid) || 0) + v);
    });
    const direct = sink.demands.reduce((s, [id, v]) => s + (id === node.id ? v : 0), 0);
    if (direct > 1e-12) ends[sink.kind === 'power' ? 'power' : sink.kind === 'surplus' ? 'surplus' : 'sell'] += amount * direct / drawn;
  });
  [...kids.entries()].sort((a, b) => b[1].eq - a[1].eq).forEach(([id, k]) => {
    if (id === SINK_DISPOSAL) out.push({ id, key: `${node.key}>${id}`, kind: 'disposal-leaf', eq: k.eq, unit: node.unit });
    else child(id, { eq: k.eq, unit: node.unit, bySink: k.bySink });
  });
  const leaf = (id, eq, kind) => { if (eq > USAGE_EPS) out.push({ id, key: `${node.key}>${id}`, kind, eq, unit: node.unit }); };
  leaf(PSEUDO_SELL, ends.sell, 'sell');
  leaf(SINK_POWER, ends.power, 'power-leaf');
  leaf(SINK_SURPLUS, ends.surplus, 'surplus-leaf');
  return out;
}

// The building types behind one tree row: what its Facility cell shows. In
// products mode that is the branch's own sources (under defrag a branch may
// use only some of an item's producers); in raw mode, everything that makes
// the item.
function uvTreeNodeFacs(model, node) {
  if (node.kind === 'power') return ['power_station_1'];
  if (node.kind === 'disposal') return [...new Set(model.disposalRecipes.map(r => r.facilityId))];
  const n = model.items.get(node.id);
  if (!n || node.kind !== 'item') return [];
  if (n.raw) return rawMaterialSourcesDB[n.id]?.facilityId ? [rawMaterialSourcesDB[n.id].facilityId] : [];
  if (n.leaf) return [];
  const made = _uvTree.mode === 'products' && n.gen > 1e-12
    ? usageSourcesFor(model, n, node.q, uvTreeSinkOf(node)).parts.map(p => p.r)
    : n.producers.map(p => p.r);
  return [...new Set(made.map(r => r.facilityId))];
}

// Every row a building type is behind, as row keys in tree order, whether or
// not its branch is open right now.
function uvTreeFacKeys(model, fid) {
  const keys = [];
  let budget = UV_TREE_ROW_LIMIT;
  const walk = (node, path) => {
    if (budget-- <= 0) return;
    if (uvTreeNodeFacs(model, node).includes(fid)) keys.push(node.key);
    if (!uvTreeHasKids(model, node)) return;
    const next = new Set(path).add(node.id);
    uvTreeChildren(model, node, next).forEach(c => walk(c, next));
  };
  uvTreeRoots(model).forEach(r => walk(r, new Set()));
  return keys;
}

// Facility counts behind a set of usageSourcesFor parts, largest first.
function uvSourceFacilities(parts) {
  const m = new Map();
  parts.forEach(({ r, frac }) => m.set(r.facilityId, (m.get(r.facilityId) || 0) + r.active * frac));
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function uvTreeHasKids(model, node) {
  if (node.loop) return false;
  if (_uvTree.mode === 'products') {
    if (node.kind !== 'item') return ['power', 'surplus', 'disposal'].includes(node.kind);
    const n = model.items.get(node.id);
    return !!n && !n.leaf;
  }
  if (node.kind !== 'item') return false;
  const n = model.items.get(node.id);
  return !!n && (n.consumers.length > 0 || n.sell > USAGE_EPS || n.power > USAGE_EPS || n.surplus > USAGE_EPS);
}

function uvTreeRows(model) {
  const rows = [];
  const mode = _uvTree.mode;
  if (!_uvTree.seeded.has(mode)) {
    _uvTree.seeded.add(mode);
    const seed = (node, depth, path) => {
      if (depth >= 2 || !uvTreeHasKids(model, node)) return;
      _uvTree.open.add(`${mode}:${node.key}`);
      const next = new Set(path).add(node.id);
      uvTreeChildren(model, node, next).forEach(c => seed(c, depth + 1, next));
    };
    uvTreeRoots(model).forEach(r => seed(r, 0, new Set()));
  }
  let truncated = false;
  const walk = (node, depth, path) => {
    if (rows.length >= UV_TREE_ROW_LIMIT) { truncated = true; return; }
    const hasKids = uvTreeHasKids(model, node);
    const open = hasKids && _uvTree.open.has(`${mode}:${node.key}`);
    rows.push({ node, depth, hasKids, open, path });
    if (!open) return;
    const next = new Set(path).add(node.id);
    uvTreeChildren(model, node, next).forEach(c => walk(c, depth + 1, next));
  };
  uvTreeRoots(model).forEach(r => walk(r, 0, new Set()));
  return { rows, truncated };
}

function uvTreeRowHTML(model, { node, depth, hasKids, open, path }) {
  const info = uvNodeInfo(model, node.id);
  const n = model.items.get(node.id);
  const guides = '<span class="uv-guide"></span>'.repeat(depth);
  const sink = model.sinkById.get(node.id);
  let tags = '';
  if (depth === 0 && sink) tags += `<span class="uv-tag" style="--c:${sink.color}">${sink.kind === 'product' ? 'product' : sink.kind}</span>`;
  if (n?.raw) tags += '<span class="uv-tag raw">raw</span>';
  if (node.kind === 'byproduct') tags += '<span class="uv-tag by">byproduct</span>';
  if (node.catalyst) tags += '<span class="uv-tag by" title="Consumed by a Transmuter as catalyst">catalyst</span>';
  if (node.loop) tags += '<span class="uv-tag loop" title="This item is already further up the branch — a recipe loop">loop</span>';
  const shares = n ? usageSinkShares(model, node.id) : [];
  if (shares.length > 1 && depth > 0) tags += `<span class="uv-tag shared">shared ×${shares.length}</span>`;

  let rateHtml, facHtml, barW = 0, barTip = '', chips = '';
  if (_uvTree.mode === 'products') {
    rateHtml = `<span class="uv-num">${uvRate(node.q)}</span><span class="uv-unit">/min</span>`;
    if (node.kind === 'byproduct') facHtml = '<span class="uv-muted">free</span>';
    else if (node.kind === 'import') facHtml = '<span class="uv-muted">imported</span>';
    else if (node.kind === 'power') facHtml = uvFacCell([['power_station_1', model.plan.facilityEffective.get('power_station_1') || 0]]);
    else if (node.kind === 'disposal') facHtml = uvFacCell(model.disposalRecipes.map(r => [r.facilityId, r.active]));
    else if (n?.raw) facHtml = uvFacCell(uvRawPickup(n, node.q));
    else if (n && !n.leaf) facHtml = uvFacCell(uvSourceFacilities(usageSourcesFor(model, n, node.q, uvTreeSinkOf(node)).parts));
    else facHtml = '<span class="uv-muted">—</span>';
    if (depth === 0) { barW = 100; barTip = 'Leaves the plan here'; }
    else if (n && n.out > 1e-9 && node.kind === 'item') {
      barW = node.q / n.out * 100;
      barTip = `This branch takes ${barW.toFixed(0)}% of all ${info.name} (${uvRate(n.out)}/min)`;
    }
    // Every row with ingredients: the raw materials this branch draws.
    if (hasKids && node.kind === 'item') {
      chips = usageRawCost(model, node.id, node.q, uvTreeSinkOf(node)).slice(0, 5)
        .map(([id, v]) => `<span>${uvIconHTML(model, id, 'uv-ico-s')}<span class="uv-num">${uvRate(v)}</span></span>`).join('');
    }
  } else {
    const unit = model.items.get(node.unit);
    rateHtml = `<span class="uv-num">${uvRate(node.eq)}</span>${depth === 0 ? '<span class="uv-unit">/min</span>' : ''}`;
    if (depth === 0) facHtml = uvCapMeter(node.id, n.supply) || uvFacCell(uvRawPickup(n, n.supply));
    else if (n && !n.leaf) facHtml = uvFacCell(uvProducerFacilities(n), true);
    else facHtml = '<span class="uv-muted">—</span>';
    barW = unit?.supply > 0 ? node.eq / unit.supply * 100 : 0;
    barTip = depth === 0 ? 'Raw material' : `Carries ${uvRate(node.eq)}/min of ${uvNodeInfo(model, node.unit).name} (${barW.toFixed(0)}%)`;
    // Every row: the outputs this branch ends up in.
    if (n) {
      // Under defrag a branch knows whose flow it carries; otherwise every
      // sink the item reaches.
      const reach = node.bySink
        ? model.sinks.filter(s => (node.bySink.get(s.id) || 0) > 1e-6)
        : model.sinks.filter(s => (model.attr.get(s.id).total.get(node.id) || 0) > 1e-6);
      chips = reach.map(s => `<span><span class="uv-dot" style="background:${s.color}"></span>${uvIconHTML(model, s.id, 'uv-ico-s')}</span>`).join('');
    }
  }
  const label = node.kind === 'byproduct' ? `from ${info.name}` : info.name;
  // Arrow, icon and name are one control: the row's expand / collapse switch.
  // A row with nothing under it has no switch, just the same three in place.
  const name = `<span class="uv-caret">${hasKids ? UV_CARET : ''}</span>${uvIconHTML(model, node.id)}<span class="uv-label">${_esc(label)}</span>`;
  const handle = hasKids
    ? `<button type="button" class="uv-toggle" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${_esc(info.name)}">${name}</button>`
    : `<span class="uv-toggle leaf">${name}</span>`;
  return `<div class="uv-trow${depth === 0 ? ' root' : ''}" data-key="${_esc(node.key)}" data-id="${_esc(node.id)}" data-facs="${_esc(uvTreeNodeFacs(model, node).join(' '))}">
    <span class="uv-nm">${guides}${handle}${tags}</span>
    <span class="uv-rate">${rateHtml}</span>
    <span class="uv-faccol">${facHtml}</span>
    <span class="uv-share" title="${_esc(barTip)}"><i style="width:${Math.min(100, barW).toFixed(1)}%"></i></span>
    <span class="uv-rawchips">${chips}</span>
  </div>`;
}

function renderUsageTree(host, model, incremental) {
  _uvTree.model = model;
  let wrap = host.querySelector('.uv-tree-wrap');
  const prevScroll = wrap?.querySelector('.uv-tree')?.scrollTop || 0;
  if (!wrap) {
    host.innerHTML = '<div class="uv-tree-wrap"></div>';
    wrap = host.firstChild;
  }
  const mode = _uvTree.mode;
  const { rows, truncated } = uvTreeRows(model);
  const head = mode === 'products'
    ? '<div class="uv-trow head"><span>Output → ingredients → raw</span><span class="uv-rate">Rate</span><span>Facility</span><span class="uv-h-share" title="Share of the item\'s total that this branch takes">Share</span><span class="uv-h-rawchips">Draws from raw (/min)</span></div>'
    : '<div class="uv-trow head"><span>Raw material → what it becomes</span><span class="uv-rate">Raw/min</span><span>Cap · facility</span><span class="uv-h-share" title="Share of the raw material carried by this branch">Share</span><span class="uv-h-rawchips">Ends up in</span></div>';
  wrap.innerHTML = `
    <div class="uv-viewbar">
      <span class="uv-seg" role="group" aria-label="Tree direction">
        <button type="button" data-tree-mode="products" aria-pressed="${mode === 'products'}">From products</button>
        <button type="button" data-tree-mode="raw" aria-pressed="${mode === 'raw'}">From raw materials</button>
      </span>
      <button type="button" class="uv-link" data-tree-act="expand">Expand all</button>
      <button type="button" class="uv-link" data-tree-act="collapse">Collapse all</button>
    </div>
    <div class="uv-tree-body">
      <div class="uv-tree" tabindex="-1">${head}${rows.map(r => uvTreeRowHTML(model, r)).join('')}${truncated ? `<div class="uv-trunc">Showing the first ${UV_TREE_ROW_LIMIT} rows. Collapse a branch to see the rest.</div>` : ''}</div>
      <aside class="uv-focusbar" aria-label="Row details"></aside>
    </div>`;
  const tree = wrap.querySelector('.uv-tree');
  tree.scrollTop = prevScroll;
  uvBindTree(wrap, model);
  uvTreeFocus(_uvTree.pinKey || _uvTree.hoverKey);
}

function uvBindTree(wrap, model) {
  const rerender = () => renderUsageTree(wrap.parentElement, _uvTree.model, false);
  wrap.querySelectorAll('[data-tree-mode]').forEach(b => b.addEventListener('click', () => {
    _uvTree.mode = b.dataset.treeMode; _uvTree.hoverKey = _uvTree.pinKey = _uvTree.fac = null;
    wrap.querySelector('.uv-tree').scrollTop = 0;
    rerender();
  }));
  wrap.querySelector('[data-tree-act="expand"]').addEventListener('click', () => {
    const mode = _uvTree.mode;
    let budget = UV_TREE_ROW_LIMIT;
    const walk = (node, path) => {
      if (budget-- <= 0 || !uvTreeHasKids(model, node)) return;
      _uvTree.open.add(`${mode}:${node.key}`);
      const next = new Set(path).add(node.id);
      uvTreeChildren(model, node, next).forEach(c => walk(c, next));
    };
    uvTreeRoots(model).forEach(r => walk(r, new Set()));
    rerender();
  });
  wrap.querySelector('[data-tree-act="collapse"]').addEventListener('click', () => {
    [..._uvTree.open].filter(k => k.startsWith(`${_uvTree.mode}:`)).forEach(k => _uvTree.open.delete(k));
    rerender();
  });
  const tree = wrap.querySelector('.uv-tree');
  // A click on a row's name (arrow, icon, label) opens or closes it; a click
  // anywhere else on the row pins its trace, and again releases it.
  // Pinning and letting go are two clicks on the same row, often quick ones,
  // and a quick second click is a double click, which would select the word
  // under it. So a repeated press selects nothing, and what tells a click
  // from a drag to select text is how far the pointer moved, not whether
  // anything ended up selected.
  let pressedAt = null;
  tree.addEventListener('mousedown', e => {
    pressedAt = [e.clientX, e.clientY];
    if (e.detail > 1) e.preventDefault();
  });
  tree.addEventListener('click', e => {
    const dragged = !!pressedAt && Math.hypot(e.clientX - pressedAt[0], e.clientY - pressedAt[1]) > 4;
    pressedAt = null;
    const row = e.target.closest('.uv-trow:not(.head)');
    if (!row) return;
    const rowKey = row.dataset.key;
    if (e.target.closest('button.uv-toggle')) {
      const key = `${_uvTree.mode}:${rowKey}`;
      if (_uvTree.open.has(key)) _uvTree.open.delete(key); else _uvTree.open.add(key);
      rerender();
      wrap.querySelector(`.uv-trow[data-key="${CSS.escape(rowKey)}"] button.uv-toggle`)?.focus();
      return;
    }
    if (dragged) return;   // a drag to select text, not a click
    _uvTree.fac = null;
    _uvTree.pinKey = _uvTree.pinKey === rowKey ? null : rowKey;
    uvTreeFocus(rowKey);
  });
  // While a row is pinned, or a building is being stepped through, the trace
  // stays where it was put instead of following the pointer.
  const held = () => !!(_uvTree.pinKey || _uvTree.fac);
  tree.addEventListener('mouseover', e => {
    if (held()) return;
    const row = e.target.closest('.uv-trow:not(.head)');
    if (row && row.dataset.key !== _uvTree.hoverKey) uvTreeFocus(row.dataset.key);
  });
  tree.addEventListener('mouseleave', () => { if (!held()) uvTreeFocus(null); });
  tree.addEventListener('focusin', e => {
    if (held()) return;
    const row = e.target.closest('.uv-trow:not(.head)');
    if (row) uvTreeFocus(row.dataset.key);
  });
}

// Esc lets go of a pinned row or a building being stepped through.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || usageView !== 'tree' || !(_uvTree.pinKey || _uvTree.fac)) return;
  if (document.querySelector('.page.modal.open')) return;
  _uvTree.pinKey = _uvTree.fac = null;
  uvTreeFocus(null);
});

// Light up the rows one building type is behind (hover on the details list),
// with `activeKey` the row a step is on, if this is the building being
// stepped through.
function uvTreeFacFocus(fid, activeKey = null) {
  const tree = document.querySelector('#usage-view .uv-tree');
  if (!tree) return;
  tree.classList.toggle('focusing', !!fid);
  tree.querySelectorAll('.uv-trow:not(.head)').forEach(r => {
    r.classList.toggle('is-active', !!fid && activeKey != null && r.dataset.key === activeKey);
    r.classList.toggle('is-fac', !!fid && ` ${r.dataset.facs} `.includes(` ${fid} `));
  });
}

// A click on a building in the details list: step to the next row it is
// behind, round and round. The row is brought on screen, opening the branches
// above it if they are folded, and marked as the active one among the rows
// the building lights up.
function uvTreeFacStep(fid) {
  const model = _uvTree.model;
  const wrap = document.querySelector('#usage-view .uv-tree-wrap');
  if (!model || !wrap) return;
  const keys = uvTreeFacKeys(model, fid);
  const at = _uvTree.fac?.fid === fid ? _uvTree.fac.i + 1 : 0;
  _uvTree.pinKey = _uvTree.hoverKey = null;
  _uvTree.fac = { fid, i: keys.length ? at % keys.length : 0, n: keys.length };
  const key = keys[_uvTree.fac.i];
  let opened = false;
  if (key) {
    const parts = key.split('>');
    parts.slice(0, -1).forEach((_, i) => {
      const k = `${_uvTree.mode}:${parts.slice(0, i + 1).join('>')}`;
      if (!_uvTree.open.has(k)) { _uvTree.open.add(k); opened = true; }
    });
  }
  if (opened) renderUsageTree(wrap.parentElement, model, false);
  else uvTreeFocus(null);
  // Keep the keyboard's place: either path rebuilt the list.
  document.querySelector(`#usage-view .uv-focusbar [data-fac="${CSS.escape(fid)}"]`)?.focus({ preventScroll: true });
}

// Draw the building being stepped through: its rows lit, the current one
// marked, and (`scroll`, for a step or a redraw, not for a passing hover)
// scrolled to if it is out of view.
function uvTreeFacApply(scroll = true) {
  const fac = _uvTree.fac;
  const tree = document.querySelector('#usage-view .uv-tree');
  if (!fac || !tree || !_uvTree.model) return;
  const keys = uvTreeFacKeys(_uvTree.model, fac.fid);
  fac.n = keys.length;
  if (fac.i >= keys.length) fac.i = 0;
  uvTreeFacFocus(fac.fid, keys[fac.i] ?? null);
  const row = scroll && keys.length ? tree.querySelector(`.uv-trow[data-key="${CSS.escape(keys[fac.i])}"]`) : null;
  if (!row) return;
  const box = tree.getBoundingClientRect(), r = row.getBoundingClientRect();
  const headH = tree.querySelector('.uv-trow.head')?.getBoundingClientRect().height || 0;
  const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (r.top < box.top + headH || r.bottom > box.bottom)
    row.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
}

function uvTreeFocus(key) {
  _uvTree.hoverKey = key;
  const model = _uvTree.model;
  const wrap = document.querySelector('#usage-view .uv-tree-wrap');
  if (!wrap || !model) return;
  const tree = wrap.querySelector('.uv-tree');
  const bar = wrap.querySelector('.uv-focusbar');
  const rows = tree.querySelectorAll('.uv-trow:not(.head)');
  rows.forEach(r => r.classList.remove('is-hover', 'is-path', 'is-same', 'is-sub', 'is-fac', 'is-pin', 'is-active'));
  if (!key || !tree.querySelector(`.uv-trow[data-key="${CSS.escape(key)}"]`)) {
    // Nothing to trace (or the pinned row is gone, folded away or dropped by
    // a new plan).
    _uvTree.pinKey = null;
    tree.classList.remove('focusing');
    // Idle: how to read the tree, then the building list: hover one to light
    // its rows, click to step through them.
    const buildings = uvSortFacs([...model.plan.facilityEffective.entries()].filter(([, v]) => v > 1e-9));
    const sortBtn = (by, label) => `<button type="button" data-fac-sort="${by}" aria-pressed="${_uvFacSort.by === by}">${label}</button>`;
    const asc = _uvFacSort.dir === 'asc';
    const dirLabel = _uvFacSort.by === 'name' ? (asc ? 'A to Z' : 'Z to A') : (asc ? 'Fewest first' : 'Most first');
    const sortBar = `<div class="uv-fb-sort"><span class="uv-seg" role="group" aria-label="Sort buildings by">${sortBtn('count', 'Count')}${sortBtn('name', 'Name')}</span>`
      + `<button type="button" class="uv-fb-dir" data-fac-dir="${asc ? 'desc' : 'asc'}" aria-label="${dirLabel}. Reverse the order" title="${dirLabel}">${asc ? '↑' : '↓'}</button></div>`;
    const fac = _uvTree.fac;
    if (fac) {   // a new plan may have changed how many rows it has
      fac.n = uvTreeFacKeys(model, fac.fid).length;
      if (fac.i >= fac.n) fac.i = 0;
    }
    bar.innerHTML = `<p class="uv-muted uv-fb-hint">${uvHover(true)} a row to trace it, click it to pin the trace. A purple edge marks the same item in other branches. ${_uvTree.mode === 'products'
      ? 'The share bar is how much of that item the branch takes.'
      : 'Numbers are in units of the raw material at the top of each branch.'}</p>
      ${buildings.length ? `<div class="ug-sec"><h4>Buildings · ${uvHover(false)} to find, click to step through</h4>${sortBar}${buildings.map(([fid, v]) => {
        const on = fac?.fid === fid;
        return `<button type="button" class="ug-line ug-legend uv-fb-fac${on ? ' active' : ''}" data-fac="${_esc(fid)}" aria-pressed="${on}">${uvFacIconHTML(fid)}<span class="ug-lname">${_esc(facilityTypeById[fid]?.name || fid)}</span>${on ? `<span class="uv-fb-step uv-num">${fac.n ? `${fac.i + 1} / ${fac.n}` : 'no rows'}</span>` : ''}<span class="uv-num">×${uvCount(v)}</span></button>`;
      }).join('')}</div>` : ''}`;
    bar.querySelectorAll('[data-fac]').forEach(row => {
      // Hovering the building being stepped through must not wipe the row it
      // is on (the pointer sits on that line after every click); hovering
      // another one previews its rows, then the step comes back.
      row.addEventListener('mouseenter', () => {
        if (_uvTree.fac?.fid === row.dataset.fac) uvTreeFacApply(false);
        else uvTreeFacFocus(row.dataset.fac);
      });
      row.addEventListener('mouseleave', () => { if (_uvTree.fac) uvTreeFacApply(false); else uvTreeFacFocus(null); });
      row.addEventListener('click', () => uvTreeFacStep(row.dataset.fac));
    });
    // Re-sorting redraws the list; the control that was used keeps the focus.
    bar.querySelectorAll('[data-fac-sort], [data-fac-dir]').forEach(b => b.addEventListener('click', () => {
      if (b.dataset.facSort) uvSetFacSort(b.dataset.facSort);
      else uvSetFacSort(_uvFacSort.by, b.dataset.facDir);
      const again = b.dataset.facSort ? `[data-fac-sort="${b.dataset.facSort}"]` : '[data-fac-dir]';
      uvTreeFocus(null);
      document.querySelector(`#usage-view .uv-focusbar ${again}`)?.focus({ preventScroll: true });
    }));
    uvTreeFacApply();
    return;
  }
  const parts = key.split('>');
  const id = parts[parts.length - 1].replace(/^~/, '');
  const prefixes = new Set(parts.map((_, i) => parts.slice(0, i + 1).join('>')));
  let same = 0;
  const pinned = key === _uvTree.pinKey;
  rows.forEach(r => {
    const k = r.dataset.key;
    if (k === key) r.classList.add('is-hover', ...(pinned ? ['is-pin'] : []));
    else if (prefixes.has(k)) r.classList.add('is-path');
    else if (k.startsWith(`${key}>`)) r.classList.add('is-sub');
    else if (r.dataset.id === id) { r.classList.add('is-same'); same++; }
  });
  tree.classList.add('focusing');

  const chainIds = parts.map(p => p.replace(/^~/, ''));
  const chain = _uvTree.mode === 'products' ? chainIds.slice().reverse() : chainIds;
  const crumbs = chain.map(cid => `<span class="uv-crumb${cid === id ? ' me' : ''}">${uvIconHTML(model, cid, 'uv-ico-s')}${_esc(uvNodeInfo(model, cid).name)}</span>`)
    .join('<span class="uv-arr">→</span>');
  // The hovered item in full (same content as the graph's details), under
  // its path through the tree.
  const edges = [...model.edges.values()];
  const detail = model.items.get(id)
    ? uvItemDetailHTML(model, id, edges.filter(e => e.to === id), edges.filter(e => e.from === id),
      same ? `<div class="uv-muted">Also in ${same} other branch${same > 1 ? 'es' : ''} (purple).</div>` : '')
    : '';
  // A top-level row's path is just the item the heading below names.
  bar.innerHTML = `${pinned ? '<p class="uv-fb-pin">Pinned. Click the row again, or press Esc, to let go.</p>' : ''}`
    + `${chain.length > 1 ? `<div class="ug-sec"><h4>Path</h4><div class="uv-crumbs">${crumbs}</div></div>` : ''}${detail}`;
}


/* ── §6  GRAPH VIEW ───────────────────────────────────────────────

   A layered left-to-right flow: raw materials in the first column, outputs
   in the last. Loops are drawn as back edges and ignored for layering.
   The world is drawn once in SVG user units; the viewport is a single
   translate/scale on one <g>, so zooming never re-renders nodes.
──────────────────────────────────────────────────────────────── */

// Icon tiles as in the mockup: the item's icon in a square, its rate and
// building count underneath. Names live in the tooltip and Details panel.
// rowGap leaves room for those two text lines under each tile.
const UG = {
  cardW: 40, cardH: 40, colGap: 100, rowGap: 36, pad: 60,
  minK: 0.02, maxK: 4,
  colors: {
    bg: '#09090b', card: '#121215', cardBorder: '#3f3f46', text: '#fafafa', text2: '#a1a1aa',
    text3: '#71717a', edge: '#52525b', accent: '#dfd114', warn: '#fbbf24', danger: '#f87171', pos: '#4ade80',
  },
  font: "'Space Grotesk', 'Segoe UI', Roboto, sans-serif",
  mono: "ui-monospace, 'Cascadia Code', 'Fira Mono', Menlo, monospace",
};
const _ug = {
  model: null, layout: null, structure: '', view: { k: 1, x: 0, y: 0 },
  // Details start open only where there is width to spare for them.
  hover: null, pinned: null, focusSet: null, inspectorOpen: window.innerWidth >= 1800, minimapOpen: true,
  iconCache: new Map(), resizeObs: null, fitPending: false,
};

function uvGraphStructure(model) {
  return [...model.edges.keys()].sort().join('|') + '#' + model.sinks.map(s => s.id).join(',');
}

// `box` is the canvas area ({ w, h }). Spacing is chosen so the laid-out graph
// has the canvas's shape and, at the largest zoom "fit" will use, about its
// size — so fit fills the canvas instead of being bound by one side or by the
// zoom cap.
const UG_FIT_MAX_K = 1.25;
function uvGraphLayout(model, box = null) {
  const ids = new Set();
  model.edges.forEach(e => { ids.add(e.from); ids.add(e.to); });
  model.items.forEach(n => { if (n.out > USAGE_EPS || n.con > USAGE_EPS) ids.add(n.id); });
  const ins = new Map(), outs = new Map();
  ids.forEach(id => { ins.set(id, []); outs.set(id, []); });
  model.edges.forEach(e => { outs.get(e.from).push(e); ins.get(e.to).push(e); });

  // Back edges: DFS from the sources, in raw display order.
  const state = new Map();
  const back = new Set();
  const order = [];
  const dfs = id => {
    state.set(id, 1);
    for (const e of outs.get(id)) {
      const s = state.get(e.to);
      if (s === 1) back.add(e.key);
      else if (!s) dfs(e.to);
    }
    state.set(id, 2);
    order.push(id);
  };
  const sources = [...ids].filter(id => !ins.get(id).length)
    .sort((a, b) => rawOrderIndex(a) - rawOrderIndex(b));
  sources.forEach(id => { if (!state.has(id)) dfs(id); });
  [...ids].forEach(id => { if (!state.has(id)) dfs(id); });

  const layer = new Map();
  const lay = id => {
    if (layer.has(id)) return layer.get(id);
    layer.set(id, 0); // provisional, guards any residual cycle
    const preds = ins.get(id).filter(e => !back.has(e.key));
    const v = preds.length ? Math.max(...preds.map(e => lay(e.from))) + 1 : 0;
    layer.set(id, v);
    return v;
  };
  ids.forEach(lay);
  let maxL = Math.max(0, ...layer.values());
  // Outputs that nothing else consumes line up in the last column.
  ids.forEach(id => {
    const forward = outs.get(id).filter(e => !back.has(e.key));
    const isSink = id === SINK_POWER || id === SINK_DISPOSAL || model.sinkById.has(id);
    if (isSink && !forward.length) layer.set(id, maxL);
  });
  maxL = Math.max(0, ...layer.values());
  // Pull each intermediate right, to just before its nearest consumer, so a
  // part made early but used only at the end doesn't drag a line across the
  // whole canvas. `order` lists consumers before producers, so every node's
  // consumers have already settled. Raw materials stay in the first column.
  order.forEach(id => {
    if (!ins.get(id).length) return;
    const forward = outs.get(id).filter(e => !back.has(e.key));
    if (!forward.length) return;
    const target = Math.min(...forward.map(e => layer.get(e.to))) - 1;
    if (target > layer.get(id)) layer.set(id, target);
  });

  const cols = Array.from({ length: maxL + 1 }, () => []);
  order.slice().reverse().forEach(id => cols[layer.get(id)].push(id));
  const { cardW, cardH, pad } = UG;
  const maxCount = Math.max(1, ...cols.map(c => c.length));
  // The size the canvas holds at the zoom cap; spacing grows toward it.
  const room = box ? { w: box.w / UG_FIT_MAX_K * 0.94, h: box.h / UG_FIT_MAX_K * 0.94 } : null;
  const rowGap = room && maxCount > 1
    ? Math.max(UG.rowGap, Math.min(90, (room.h - pad * 2 + UG.rowGap) / maxCount - cardH))
    : UG.rowGap;
  const rowH = cardH + rowGap;
  const height = pad * 2 + maxCount * rowH - rowGap;
  // Column gap: the width the graph should have — the canvas's shape at
  // this height, and at least the room the zoom cap leaves — spread over the
  // columns, within readable limits.
  const wantW = room ? Math.max(height * (box.w / box.h), room.w) : height * 1.6;
  const colGap = maxL > 0
    ? Math.max(64, Math.min(260, (wantW - pad * 2 - cardW) / maxL - cardW))
    : UG.colGap;
  const colW = cardW + colGap;
  const X = new Map(), Y = new Map();
  const assign = () => cols.forEach((col, c) => {
    const off = (maxCount - col.length) * rowH / 2;
    col.forEach((id, i) => { X.set(id, pad + c * colW); Y.set(id, pad + off + i * rowH); });
  });
  assign();
  const mean = list => list.length ? list.reduce((s, v) => s + v, 0) / list.length : null;
  for (let it = 0; it < 8; it++) {
    for (let c = 1; c <= maxL; c++) {
      const key = id => mean(ins.get(id).filter(e => !back.has(e.key)).map(e => Y.get(e.from))) ?? Y.get(id);
      cols[c].sort((a, b) => key(a) - key(b));
      assign();
    }
    for (let c = maxL - 1; c >= 0; c--) {
      const key = id => mean(outs.get(id).filter(e => !back.has(e.key)).map(e => Y.get(e.to))) ?? Y.get(id);
      cols[c].sort((a, b) => key(a) - key(b));
      assign();
    }
  }

  // Ports: spread a card's incoming and outgoing edges down its edge so
  // their rate labels don't stack on one point.
  const port = new Map();
  ids.forEach(id => {
    const spread = (list, end) => {
      const sorted = list.slice().sort((a, b) => Y.get(end === 'in' ? a.from : a.to) - Y.get(end === 'in' ? b.from : b.to));
      const n = sorted.length;
      sorted.forEach((e, i) => {
        const y = Y.get(id) + cardH * (n === 1 ? 0.5 : 0.25 + 0.5 * i / (n - 1));
        port.set(`${e.key}:${end}`, y);
      });
    };
    spread(ins.get(id), 'in');
    spread(outs.get(id), 'out');
  });

  const width = pad * 2 + maxL * colW + cardW;
  return { ids: [...ids], ins, outs, back, layer, X, Y, port, width, height, colW, colGap };
}

function uvEdgeColor(model, e) {
  if (e.to === SINK_POWER) return SINK_FIXED_COLORS[SINK_POWER];
  if (e.to === SINK_DISPOSAL) return SINK_FIXED_COLORS[SINK_DISPOSAL];
  const shares = usageEdgeSinkShares(model, e) || usageSinkShares(model, e.to);
  const top = shares.sort((a, b) => b.share - a.share)[0];
  return top && top.share > 0.98 ? top.sink.color : UG.colors.edge;
}
function uvNodeColor(model, id) {
  if (model.sinkById.has(id)) return model.sinkById.get(id).color;
  return null;
}

function uvEdgeGeometry(L, e) {
  const { cardW } = UG;
  const x1 = L.X.get(e.from) + cardW, y1 = L.port.get(`${e.key}:out`);
  const x2 = L.X.get(e.to), y2 = L.port.get(`${e.key}:in`);
  if (L.back.has(e.key) || x2 <= x1) {
    // Loop back: leave right, swing under both cards, enter from the left.
    const drop = Math.max(L.Y.get(e.from), L.Y.get(e.to)) + UG.cardH + 22;
    const d = `M${x1},${y1} C${x1 + 70},${y1} ${x1 + 70},${drop} ${x1 - 30},${drop} L${x2 + 30},${drop} C${x2 - 70},${drop} ${x2 - 70},${y2} ${x2},${y2}`;
    return { d, lx: (x1 + x2) / 2, ly: drop - 5 };
  }
  const dx = Math.max(40, (x2 - x1) * 0.5);
  const d = `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
  // Label in the gap just before the destination card.
  const target = x2 - L.colGap / 2;
  let best = null;
  for (let i = 0; i <= 40; i++) {
    const t = i / 40, mt = 1 - t;
    const x = mt ** 3 * x1 + 3 * mt * mt * t * (x1 + dx) + 3 * mt * t * t * (x2 - dx) + t ** 3 * x2;
    const y = mt ** 3 * y1 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t ** 3 * y2;
    if (!best || Math.abs(x - target) < Math.abs(best.x - target)) best = { x, y };
  }
  return { d, lx: best.x, ly: best.y - 5 };
}

// The world markup. `iconHref(path)` lets the PNG export swap in data URIs.
function uvGraphWorldSVG(model, L, iconHref = p => p) {
  const C = UG.colors, { cardW, cardH } = UG;
  const edgeW = rate => Math.max(1.4, Math.min(13, Math.sqrt(rate) / 2.6));
  let edges = '', labels = '';
  model.edges.forEach(e => {
    if (!L.X.has(e.from) || !L.X.has(e.to)) return;
    const g = uvEdgeGeometry(L, e);
    const dash = e.kind === 'byproduct' ? ' stroke-dasharray="6 5"' : e.kind === 'catalyst' ? ' stroke-dasharray="2 4"' : '';
    edges += `<path class="ug-edge" data-edge="${_esc(e.key)}" d="${g.d}" fill="none" stroke="${uvEdgeColor(model, e)}" stroke-width="${edgeW(e.rate).toFixed(1)}" stroke-linecap="round" stroke-opacity="0.92"${dash}></path>`;
    labels += `<text class="ug-elabel" data-edge="${_esc(e.key)}" x="${g.lx.toFixed(1)}" y="${g.ly.toFixed(1)}" text-anchor="middle" font-family="${UG.mono}" font-size="10" fill="${C.text}" stroke="${C.bg}" stroke-width="3.5" paint-order="stroke" stroke-linejoin="round">${uvRate(e.rate)}/min</text>`;
  });

  const icon = (id, x, y, s) => {
    const info = uvNodeInfo(model, id);
    if (info.iconFile) {
      let out = `<image href="${iconHref(`assets/icons/items/${info.iconFile}`)}" x="${x}" y="${y}" width="${s}" height="${s}" preserveAspectRatio="xMidYMid meet"></image>`;
      if (info.fillIcon) {
        const fs = s * 0.58;
        out += `<image href="${iconHref(`assets/icons/items/${info.fillIcon}`)}" x="${x + (s - fs) / 2}" y="${y + s * 0.56 - fs / 2}" width="${fs}" height="${fs}"></image>`;
      }
      return out;
    }
    if (info.facIcon) return `<image href="${iconHref(`assets/icons/facilities/${info.facIcon}`)}" x="${x}" y="${y}" width="${s}" height="${s}"></image>`;
    return `<rect x="${x + 6}" y="${y + 6}" width="${s - 12}" height="${s - 12}" rx="4" fill="none" stroke="${C.text3}" stroke-dasharray="3 3"></rect>`;
  };

  let nodes = '';
  L.ids.forEach(id => {
    const x = L.X.get(id), y = L.Y.get(id);
    const n = model.items.get(id);
    const info = uvNodeInfo(model, id);
    const sinkColor = uvNodeColor(model, id);
    const raw = !!n?.raw;
    const stroke = sinkColor || C.cardBorder;
    const sw = sinkColor ? 2 : 1.2;
    let rate, facList = [];
    if (id === SINK_POWER) { rate = model.sinkById.get(SINK_POWER)?.rate || 0; facList = [['power_station_1', model.plan.facilityEffective.get('power_station_1') || 0]]; }
    else if (id === SINK_DISPOSAL) { rate = model.disposalRecipes.reduce((s, r) => s + r.ins.reduce((a, x) => a + x.rate, 0), 0); facList = model.disposalRecipes.map(r => [r.facilityId, r.active]); }
    else { rate = n?.out || 0; facList = raw ? uvRawPickup(n, n.supply) : n ? uvProducerFacilities(n) : []; }
    const cap = raw ? uvRawCap(id) : null;
    const capRatio = cap > 0 ? n.supply / cap : null;
    const rateFill = capRatio == null ? C.text2 : capRatio > 1 + 1e-6 ? C.danger : capRatio >= 0.98 ? C.warn : C.text2;
    const cx = x + cardW / 2;
    const count = facList.length ? `×${uvCount(facList.reduce((s, [, c]) => s + c, 0))}` : '';
    const surplus = n?.surplus > USAGE_EPS
      ? `<circle cx="${x + cardW - 3}" cy="${y + 3}" r="4" fill="${C.warn}"><title>+${uvRate(n.surplus)}/min surplus</title></circle>` : '';
    const capBar = capRatio != null
      ? `<rect x="${x + 3}" y="${y + cardH - 4}" width="${(cardW - 6) * Math.min(1, capRatio)}" height="2.5" rx="1" fill="${rateFill === C.text2 ? C.pos : rateFill}"></rect>` : '';
    // Tooltip: only what the tile doesn't show — the name, which buildings,
    // and how much is sold. The rate and count are printed under the tile.
    const tip = `${info.name}${facList.length ? ` · ${facList.map(([f]) => facilityTypeById[f]?.name || f).join(', ')}` : ''}${sinkColor && model.sinkById.get(id)?.kind === 'product' ? ` · ${uvRate(n.sell)}/min sold` : ''}`;
    // With Details open, hovering already shows all of this beside the graph,
    // so the native tooltip would only repeat it.
    nodes += `<g class="ug-node" data-node="${_esc(id)}" tabindex="0" role="button" aria-label="${_esc(`${tip}, ${uvRate(rate)} per minute`)}">
      ${_ug.inspectorOpen ? '' : `<title>${_esc(tip)}</title>`}
      <rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="6" fill="${C.card}" stroke="${stroke}" stroke-width="${sw}"${raw ? ' stroke-dasharray="3 2"' : ''}></rect>
      ${icon(id, x + 4, y + 4, cardW - 8)}
      <text x="${cx}" y="${y + cardH + 12}" text-anchor="middle" font-family="${UG.mono}" font-size="10.5" fill="${rateFill}" stroke="${C.bg}" stroke-width="3.5" paint-order="stroke" stroke-linejoin="round">${uvRate(rate)}</text>
      ${count ? `<text x="${cx}" y="${y + cardH + 23.5}" text-anchor="middle" font-family="${UG.mono}" font-size="10" fill="${C.text2}" stroke="${C.bg}" stroke-width="3.5" paint-order="stroke" stroke-linejoin="round">${count}</text>` : ''}
      ${capBar}${surplus}
    </g>`;
  });
  const colLabels = `<text x="${UG.pad + cardW / 2}" y="${UG.pad - 26}" text-anchor="middle" font-family="${UG.font}" font-size="10" letter-spacing="1" fill="${C.text3}">RAW</text>
    <text x="${L.width - UG.pad - cardW / 2}" y="${UG.pad - 26}" text-anchor="middle" font-family="${UG.font}" font-size="10" letter-spacing="1" fill="${C.text3}">OUTPUTS</text>`;
  return `${colLabels}<g class="ug-edges">${edges}</g><g class="ug-nodes">${nodes}</g><g class="ug-labels">${labels}</g>`;
}

const UG_ICON = {
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  minus: '<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>',
  fit: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  full: '<svg viewBox="0 0 24 24"><path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/></svg>',
  unfull: '<svg viewBox="0 0 24 24"><path d="M3 8h5V3M21 8h-5V3M3 16h5v5M21 16h-5v5"/></svg>',
  png: '<svg viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5M4 21h16"/></svg>',
  map: '<svg viewBox="0 0 24 24"><path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>',
};

function renderUsageGraph(host, model, incremental) {
  _ug.model = model;
  let stage = (_ug.maxWrap || host).querySelector('.ug-stage');
  if (!stage) {
    // The details column is docked beside the canvas rather than floating over
    // it, so it never hides part of the graph or shrinks what "fit" can use.
    host.innerHTML = `
      <div class="ug-wrap">
       <div class="ug-body">
        <div class="ug-stage" tabindex="-1">
          <svg class="ug-svg" role="img" aria-label="Production flow graph"><g class="ug-world"></g></svg>
          <div class="ug-top">
            <span class="ug-hint">Scroll to zoom · drag to pan · click a card to pin it</span>
            <span class="ug-top-actions">
              <button type="button" class="ug-btn" data-ug="png" aria-label="Export the whole graph as a PNG">${UG_ICON.png}<span>Export PNG</span></button>
              <button type="button" class="ug-btn" data-ug="inspector" aria-label="Show or hide details">${UG_ICON.info}<span>Details</span></button>
              <button type="button" class="ug-btn" data-ug="full" aria-label="Full screen">${UG_ICON.full}<span>Full screen</span></button>
            </span>
          </div>
          <div class="ug-controls" role="group" aria-label="Zoom">
            <button type="button" class="ug-ctl" data-ug="in" title="Zoom in">${UG_ICON.plus}</button>
            <span class="ug-zoom uv-num" aria-live="polite">100%</span>
            <button type="button" class="ug-ctl" data-ug="out" title="Zoom out">${UG_ICON.minus}</button>
            <button type="button" class="ug-ctl" data-ug="fit" title="Fit everything">${UG_ICON.fit}</button>
            <button type="button" class="ug-ctl" data-ug="map" title="Show or hide the minimap">${UG_ICON.map}</button>
          </div>
          <div class="ug-minimap"><svg><g class="ug-mm-nodes"></g><path class="ug-mm-mask" fill-rule="evenodd"></path><rect class="ug-mm-view"></rect></svg></div>
        </div>
        <aside class="ug-inspector" aria-label="Graph details"></aside>
       </div>
      </div>`;
    stage = host.querySelector('.ug-stage');
    uvBindGraph(stage);
    _ug.structure = '';
  }
  const structure = uvGraphStructure(model);
  const changed = structure !== _ug.structure;
  _ug.structure = structure;
  // Show/hide the details column first: the canvas's shape decides the layout.
  stage.closest('.ug-wrap').classList.toggle('no-inspector', !_ug.inspectorOpen);
  stage.classList.toggle('no-minimap', !_ug.minimapOpen);
  _ug.layout = uvGraphLayout(model, stage.clientWidth ? uvGraphFitBox(stage) : null);
  stage.querySelector('.ug-world').innerHTML = uvGraphWorldSVG(model, _ug.layout);
  uvRenderMinimapNodes(stage);
  if (_ug.pinned && !_ug.layout.X.has(_ug.pinned)) _ug.pinned = null;
  if (_ug.hover && !_ug.layout.X.has(_ug.hover)) _ug.hover = null;
  if (changed || !incremental) {
    if (stage.clientWidth) uvGraphFit(stage, true); else _ug.fitPending = true;
  } else uvGraphApply(stage);
  uvGraphFocus(stage);
}

// The area fitting aims at: the canvas below its floating toolbar, and clear
// of the minimap in the bottom-right corner — beside it or above it, whichever
// costs the canvas the smaller share — so no card opens under the minimap.
function uvGraphFitBox(stage) {
  const w = stage.clientWidth || 600, h = stage.clientHeight || 400;
  const top = 40;
  const box = { x: 0, y: top, w: Math.max(120, w), h: Math.max(120, h - top) };
  const mm = _ug.minimapOpen ? stage.querySelector('.ug-minimap') : null;
  if (mm && mm.offsetWidth && stage.clientWidth) {   // offsetWidth is 0 while it is hidden
    const s = stage.getBoundingClientRect(), m = mm.getBoundingClientRect();
    const beside = s.right - m.left + 8, above = s.bottom - m.top + 8;
    if (beside / box.w <= above / box.h) box.w = Math.max(120, box.w - beside);
    else box.h = Math.max(120, box.h - above);
  }
  return box;
}
// Graph cards made by (or picked up by) a given building type.
function uvGraphIdsForFacility(model, fid) {
  return new Set(_ug.layout.ids.filter(id => {
    const n = model.items.get(id);
    return n && (n.producers.some(p => p.r.facilityId === fid) || (n.raw && rawMaterialSourcesDB[id]?.facilityId === fid));
  }));
}
function uvGraphFitK(stage) {
  const L = _ug.layout, box = uvGraphFitBox(stage);
  return Math.min(box.w / L.width, box.h / L.height);
}
// Fully zoomed out shows the whole graph at a third of the fit size, so
// it is always reachable — and more — whatever the plan's size.
function uvGraphMinK(stage) { return Math.min(UG.minK * 10, uvGraphFitK(stage) / 3, 0.25); }

// `opening` is the automatic fit when the graph first appears. On a phone
// "everything" is too small to read, so it opens at a legible zoom showing
// the outputs (right edge) instead; the Fit button still fits all. Keyed on
// the phone-sized window, not the canvas: Details beside the canvas makes it
// narrow on a desktop too, where everything should still fit.
const UG_PHONE_MQ = window.matchMedia('(max-width: 560px)');
function uvGraphFit(stage, opening = false) {
  const L = _ug.layout;
  if (!L) return;
  _ug.fitPending = false;
  // Until the user zooms or pans, the view stays a fit: a resize refits it.
  _ug.autoFit = true;
  _ug.fitOpening = opening;
  const box = uvGraphFitBox(stage);
  let k = Math.max(uvGraphMinK(stage), Math.min(UG_FIT_MAX_K, uvGraphFitK(stage) * 0.94));
  if (opening && UG_PHONE_MQ.matches && stage.clientWidth < 600 && k < 0.65) {
    k = 0.65;
    _ug.view = { k, x: box.w - L.width * k + UG.pad * k * 0.5, y: box.y + (box.h - L.height * k) / 2 };
  } else {
    _ug.view = { k, x: box.x + (box.w - L.width * k) / 2, y: box.y + (box.h - L.height * k) / 2 };
  }
  _ug.size = { w: stage.clientWidth, h: stage.clientHeight };
  uvGraphApply(stage);
}
function uvGraphZoomAt(stage, factor, px, py) {
  _ug.autoFit = false;
  const v = _ug.view;
  const k = Math.max(uvGraphMinK(stage), Math.min(UG.maxK, v.k * factor));
  const f = k / v.k;
  _ug.view = { k, x: px - (px - v.x) * f, y: py - (py - v.y) * f };
  uvGraphApply(stage);
}
function uvGraphApply(stage) {
  const v = _ug.view;
  stage.querySelector('.ug-world').setAttribute('transform', `translate(${v.x.toFixed(2)},${v.y.toFixed(2)}) scale(${v.k.toFixed(5)})`);
  stage.querySelector('.ug-zoom').textContent = `${Math.round(v.k * 100)}%`;
  // Labels vanish once they are too small to read; they come back on zoom.
  stage.classList.toggle('ug-far', v.k < 0.33);
  uvRenderMinimapView(stage);
}

function uvRenderMinimapNodes(stage) {
  const L = _ug.layout, model = _ug.model;
  const svg = stage.querySelector('.ug-minimap svg');
  const pad = 40;
  svg.setAttribute('viewBox', `${-pad} ${-pad} ${L.width + pad * 2} ${L.height + pad * 2}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  stage.querySelector('.ug-mm-nodes').innerHTML = L.ids.map(id =>
    `<rect x="${L.X.get(id)}" y="${L.Y.get(id)}" width="${UG.cardW}" height="${UG.cardH}" rx="10" fill="${uvNodeColor(model, id) || '#52525b'}"></rect>`).join('');
}
function uvRenderMinimapView(stage) {
  const L = _ug.layout, v = _ug.view;
  if (!L) return;
  const w = stage.clientWidth, h = stage.clientHeight;
  const vx = -v.x / v.k, vy = -v.y / v.k, vw = w / v.k, vh = h / v.k;
  const pad = 40 + Math.max(L.width, L.height) * 4;
  const ox = -pad, oy = -pad, ow = L.width + pad * 2, oh = L.height + pad * 2;
  stage.querySelector('.ug-mm-mask').setAttribute('d',
    `M${ox},${oy}h${ow}v${oh}h${-ow}z M${vx},${vy}v${vh}h${vw}v${-vh}z`);
  const r = stage.querySelector('.ug-mm-view');
  r.setAttribute('x', vx); r.setAttribute('y', vy);
  r.setAttribute('width', Math.max(1, vw)); r.setAttribute('height', Math.max(1, vh));
}

function uvBindGraph(stage) {
  const svg = stage.querySelector('.ug-svg');
  const pointers = new Map();
  let drag = null, pinch = null, suppressClick = false;
  const local = e => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  svg.addEventListener('wheel', e => {
    e.preventDefault();
    const p = local(e);
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    uvGraphZoomAt(stage, Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0016)), p.x, p.y);
  }, { passive: false });

  svg.addEventListener('pointerdown', e => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 1) {
      // The pan holds the graph point under the pointer, not the view's
      // offset, so a wheel zoom mid-drag keeps the cursor where it grabbed.
      const p = local(e), v = _ug.view;
      drag = { sx: p.x, sy: p.y, wx: (p.x - v.x) / v.k, wy: (p.y - v.y) / v.k, moved: false, id: e.pointerId };
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: _ug.view.k };
      drag = null;
    }
  });
  svg.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, local(e));
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const target = pinch.k * d / Math.max(1, pinch.d);
      uvGraphZoomAt(stage, target / _ug.view.k, (a.x + b.x) / 2, (a.y + b.y) / 2);
      suppressClick = true;
      return;
    }
    if (!drag) return;
    const p = local(e);
    const dx = p.x - drag.sx, dy = p.y - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      _ug.autoFit = false;
      try { svg.setPointerCapture(e.pointerId); } catch {}
      stage.classList.add('ug-panning');
    }
    _ug.view.x = p.x - drag.wx * _ug.view.k;
    _ug.view.y = p.y - drag.wy * _ug.view.k;
    uvGraphApply(stage);
  });
  const end = e => {
    pointers.delete(e.pointerId);
    if (drag?.moved) suppressClick = true;
    if (pointers.size < 2) pinch = null;
    if (!pointers.size) { drag = null; stage.classList.remove('ug-panning'); }
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);

  svg.addEventListener('click', e => {
    if (suppressClick) { suppressClick = false; return; }
    const g = e.target.closest('.ug-node');
    const id = g?.dataset.node || null;
    _ug.pinned = id && _ug.pinned !== id ? id : null;
    uvGraphFocus(stage);
  });
  svg.addEventListener('mouseover', e => {
    if (drag?.moved) return;
    const g = e.target.closest('.ug-node');
    const id = g?.dataset.node || null;
    if (id !== _ug.hover) { _ug.hover = id; uvGraphFocus(stage); }
  });
  svg.addEventListener('mouseleave', () => { if (_ug.hover) { _ug.hover = null; uvGraphFocus(stage); } });
  svg.addEventListener('focusin', e => {
    const g = e.target.closest('.ug-node');
    if (g) { _ug.hover = g.dataset.node; uvGraphFocus(stage); }
  });
  svg.addEventListener('keydown', e => {
    const g = e.target.closest('.ug-node');
    if (g && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      _ug.pinned = _ug.pinned === g.dataset.node ? null : g.dataset.node;
      uvGraphFocus(stage);
    }
  });
  stage.addEventListener('keydown', e => {
    if (e.target.closest('input')) return;
    const c = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
    if (e.key === '+' || e.key === '=') uvGraphZoomAt(stage, 1.25, c.x, c.y);
    else if (e.key === '-') uvGraphZoomAt(stage, 0.8, c.x, c.y);
    else if (e.key === '0') uvGraphFit(stage);
    else if (e.key === 'Escape' && stage.classList.contains('ug-max')) uvToggleFullscreen(stage);
    else return;
    e.preventDefault();
  });

  stage.querySelectorAll('[data-ug]').forEach(b => b.addEventListener('click', () => {
    const c = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
    switch (b.dataset.ug) {
      case 'in': uvGraphZoomAt(stage, 1.3, c.x, c.y); break;
      case 'out': uvGraphZoomAt(stage, 1 / 1.3, c.x, c.y); break;
      case 'fit': uvGraphFit(stage); break;
      case 'map':
        _ug.minimapOpen = !_ug.minimapOpen; stage.classList.toggle('no-minimap', !_ug.minimapOpen);
        // an untouched fit makes room for the minimap (or takes it back)
        if (_ug.autoFit) uvGraphFit(stage, _ug.fitOpening);
        break;
      // The canvas changes shape, so lay the graph out again for it.
      case 'inspector': _ug.inspectorOpen = !_ug.inspectorOpen; renderUsagePanel(_lastPlanAggregates, false); break;
      case 'full': uvToggleFullscreen(stage); break;
      case 'png': uvExportGraphPng(b); break;
    }
  }));

  // Minimap: click or drag to move the viewport there; wheel zooms.
  const mm = stage.querySelector('.ug-minimap svg');
  const mmWorld = e => {
    const pt = mm.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    return pt.matrixTransform(mm.getScreenCTM().inverse());
  };
  const centerOn = e => {
    _ug.autoFit = false;
    const p = mmWorld(e), v = _ug.view;
    _ug.view = { k: v.k, x: stage.clientWidth / 2 - p.x * v.k, y: stage.clientHeight / 2 - p.y * v.k };
    uvGraphApply(stage);
  };
  let mmDrag = false;
  mm.addEventListener('pointerdown', e => {
    mmDrag = true;
    try { mm.setPointerCapture(e.pointerId); } catch {}
    centerOn(e);
    e.stopPropagation();
  });
  mm.addEventListener('pointermove', e => { if (mmDrag) centerOn(e); });
  mm.addEventListener('pointerup', () => { mmDrag = false; });
  mm.addEventListener('pointercancel', () => { mmDrag = false; });
  mm.addEventListener('wheel', e => {
    e.preventDefault();
    uvGraphZoomAt(stage, Math.exp(-e.deltaY * 0.0016), stage.clientWidth / 2, stage.clientHeight / 2);
  }, { passive: false });

  // When the stage changes size (full screen, window, side pane, Details):
  // a view the user has not zoomed or panned since its fit is fitted again,
  // so nothing ends up outside or under the controls; their own view is kept
  // centred. uvGraphFit records the size it fitted to, so a fit is never
  // shifted again.
  _ug.size = { w: 0, h: 0 };
  _ug.resizeObs?.disconnect();
  _ug.resizeObs = new ResizeObserver(() => {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    if (_ug.fitPending) { uvGraphFit(stage, true); return; }
    const last = _ug.size;
    if (last.w === w && last.h === h) return;
    if (_ug.autoFit && last.w) { uvGraphFit(stage, _ug.fitOpening); return; }
    if (last.w) { _ug.view.x += (w - last.w) / 2; _ug.view.y += (h - last.h) / 2; }
    _ug.size = { w, h };
    uvGraphApply(stage);
  });
  _ug.resizeObs.observe(stage);
}

// The graph's wrapper, wherever it currently lives (see uvSetMax).
function uvGraphWrap() {
  return _ug.maxWrap || document.querySelector('#usage-view .ug-wrap');
}
function uvToggleFullscreen(stage) {
  const wrap = stage.closest('.ug-wrap');
  const isNative = document.fullscreenElement === wrap;
  if (isNative) { document.exitFullscreen?.(); return; }
  if (wrap.classList.contains('ug-max')) { uvSetMax(wrap, false); return; }
  if (wrap.requestFullscreen) {
    wrap.requestFullscreen().catch(() => uvSetMax(wrap, true));
  } else uvSetMax(wrap, true);
}
// Fallback when the Fullscreen API is refused: pin the graph over the page.
// The panel's backdrop-filter makes it the containing block for fixed
// descendants, so the wrapper moves to <body> while maximised and back after.
function uvSetMax(wrap, on) {
  if (on && !_ug.maxWrap) {
    _ug.maxHome = document.createComment('usage graph');
    wrap.before(_ug.maxHome);
    document.body.appendChild(wrap);
    _ug.maxWrap = wrap;
  } else if (!on && _ug.maxWrap) {
    if (_ug.maxHome?.isConnected) _ug.maxHome.replaceWith(wrap); else wrap.remove();
    _ug.maxWrap = _ug.maxHome = null;
  }
  wrap.classList.toggle('ug-max', on);
  wrap.querySelector('.ug-stage').classList.toggle('ug-max', on);
  uvSyncFullButton(wrap);
  // New canvas shape: lay out and fit again.
  requestAnimationFrame(() => renderUsagePanel(_lastPlanAggregates, false));
  if (on) wrap.querySelector('.ug-stage').focus({ preventScroll: true });
}
function uvSyncFullButton(wrap) {
  const on = document.fullscreenElement === wrap || wrap.classList.contains('ug-max');
  const btn = wrap.querySelector('[data-ug="full"]');
  if (btn) btn.innerHTML = `${on ? UG_ICON.unfull : UG_ICON.full}<span>${on ? 'Exit full screen' : 'Full screen'}</span>`;
}
document.addEventListener('fullscreenchange', () => {
  const wrap = uvGraphWrap();
  if (!wrap) return;
  uvSyncFullButton(wrap);
  requestAnimationFrame(() => renderUsagePanel(_lastPlanAggregates, false));
});

function uvGraphFocus(stage) {
  const model = _ug.model, L = _ug.layout;
  if (!model || !L) return;
  const id = _ug.hover || _ug.pinned;
  const svg = stage.querySelector('.ug-svg');
  const nodes = svg.querySelectorAll('.ug-node');
  const edges = svg.querySelectorAll('.ug-edge, .ug-elabel');
  const set = _ug.focusSet;
  if (!id && !set) {
    svg.classList.remove('focusing');
    nodes.forEach(n => n.classList.remove('on', 'me'));
    edges.forEach(e => e.classList.remove('on'));
    uvRenderInspector(stage, null);
    return;
  }
  let up, down;
  if (set) { up = set; down = new Set(); }
  else {
    up = new Set([id]); down = new Set([id]);
    const walk = (start, dir, acc) => {
      const stack = [start];
      while (stack.length) {
        const cur = stack.pop();
        for (const e of (dir === 'up' ? L.ins : L.outs).get(cur) || []) {
          const nxt = dir === 'up' ? e.from : e.to;
          if (!acc.has(nxt)) { acc.add(nxt); stack.push(nxt); }
        }
      }
    };
    walk(id, 'up', up);
    walk(id, 'down', down);
  }
  svg.classList.add('focusing');
  // The whole chain's lines light up, but of its cards only the focused one,
  // its direct inputs and consumers, and the outputs it ends in — the cards
  // in between stay dark so the trace reads as "from here to there".
  let litNodes = up;
  if (!set) {
    litNodes = new Set([id]);
    (L.ins.get(id) || []).forEach(e => litNodes.add(e.from));
    (L.outs.get(id) || []).forEach(e => litNodes.add(e.to));
    down.forEach(nid => { if (model.sinkById.has(nid)) litNodes.add(nid); });
  }
  nodes.forEach(g => {
    const nid = g.dataset.node;
    g.classList.toggle('on', litNodes.has(nid));
    g.classList.toggle('me', nid === id && !set);
  });
  edges.forEach(el => {
    const e = model.edges.get(el.dataset.edge);
    if (!e) return;
    const inChain = (up.has(e.from) && up.has(e.to)) || (down.has(e.from) && down.has(e.to));
    // Rate labels only on the focused card's own lines, as in the mockup.
    const on = el.classList.contains('ug-elabel') ? !set && (e.from === id || e.to === id) : inChain;
    el.classList.toggle('on', on);
  });
  if (!set) uvRenderInspector(stage, id);
}

function uvRenderInspector(stage, id) {
  const el = stage.closest('.ug-wrap').querySelector('.ug-inspector');
  const model = _ug.model;
  // Packed building totals, as in the stats bar; hover one to find it.
  const buildings = [...model.plan.facilityEffective.entries()]
    .filter(([, v]) => v > 1e-9).sort((a, b) => b[1] - a[1]);
  const legend = `<div class="ug-sec"><h4>Outputs</h4>${model.sinks.map(s =>
    `<div class="ug-line ug-legend" data-sink="${_esc(s.id)}">
      <span class="uv-dot" style="background:${s.color}"></span>${uvIconHTML(model, s.id, 'uv-ico-s')}
      <span class="ug-lname">${_esc(uvSinkName(model, s))}</span>
      ${s.rate > 0 ? `<span class="uv-num">${uvRate(s.rate)}</span>` : ''}</div>`).join('')}
    <p class="uv-muted ug-legend-note">Solid lines carry inputs, dashed ones byproducts, dotted ones Transmuter catalyst. A coloured line serves one output only.</p></div>
    ${buildings.length ? `<div class="ug-sec"><h4>Buildings · ${uvHover(false)} to find</h4>${buildings.map(([fid, v]) => {
      const f = facilityTypeById[fid];
      return `<div class="ug-line ug-legend" data-fac="${_esc(fid)}">${uvFacIconHTML(fid)}<span class="ug-lname">${_esc(f?.name || fid)}</span><span class="uv-num">×${uvCount(v)}</span></div>`;
    }).join('')}</div>` : ''}`;
  if (!id) {
    el.innerHTML = `<p class="uv-muted ug-empty">${uvHover(true)} a card to trace it back to raw materials and forward to the outputs it feeds.</p>${legend}`;
  } else {
    const L = _ug.layout;
    el.innerHTML = uvItemDetailHTML(model, id, L.ins.get(id) || [], L.outs.get(id) || [],
      _ug.pinned === id ? '<div class="uv-muted ug-pinned">Pinned. Click it again or click empty space to clear.</div>' : '') + legend;
  }
  uvBindInspectorLegend(stage, el, model);
}

// How an item is made, in the Buildings chip card's style: per building type
// its count and power, then each recipe it runs scaled to this plan (per
// minute). A raw material shows its pickup instead. A building with one
// recipe leaves out the recipe's name: the heading above already names it.
function uvItemRecipesHTML(n) {
  const head = (fid, count) => {
    const power = count * (facilityTypeById[fid]?.power || 0);
    return `<div class="ov-tip-head">${uvFacIconHTML(fid, 'uv-ico-s')}<span class="uv-rcp-fac">${_esc(facilityTypeById[fid]?.name || fid)}</span>`
      + `<span class="uv-num">×${uvCount(count)}</span>${power > 0 ? `<span class="uv-rcp-pow">· ${uvPower(power)}</span>` : ''}<span class="ov-tip-unit">per minute</span></div>`;
  };
  // Tiles are sized to share the column's width, so each card says how many
  // tiles (empty slots included) its row holds.
  const sized = card => card.replace('<div class="rcp-card">',
    `<div class="rcp-card" style="--n:${(card.match(/class="rcp-slot /g) || []).length || 4}">`);
  if (n.raw) {
    const [pick] = uvRawPickup(n, n.supply);
    return pick ? `<div class="uv-rcp">${head(pick[0], pick[1])}${sized(uvOvTipFlow({ kind: 'source', itemId: n.id, rate: n.supply }, false))}</div>` : '';
  }
  const byFac = new Map();
  n.producers.forEach(({ r }) => {
    const runs = byFac.get(r.facilityId) || new Map();
    runs.set(r.rid, (runs.get(r.rid) || 0) + r.active);
    byFac.set(r.facilityId, runs);
  });
  return [...byFac].map(([fid, runs]) => {
    const list = [...runs].sort((a, b) => b[1] - a[1]);
    return { fid, list, total: list.reduce((s, [, a]) => s + a, 0) };
  }).sort((a, b) => b.total - a.total).map(({ fid, list, total }) => {
    const many = list.length > 1;
    return `<div class="uv-rcp">${head(fid, total)}${list.map(([rid, a]) => sized(uvOvTipRecipe(rid, a, many ? uvCount(a) : '', 0, many, true))).join('')}</div>`;
  }).join('');
}

// What one item is: its buildings, what it's made from and feeds, which
// outputs it ends up in, and its raw cost. Shared by the Graph and Tree
// details columns. `note` goes under the heading.
function uvItemDetailHTML(model, id, inList, outList, note = '') {
  const n = model.items.get(id);
  const info = uvNodeInfo(model, id);
  const line = (oid, v, extra = '') => `<div class="ug-line">${uvIconHTML(model, oid, 'uv-ico-s')}<span class="ug-lname">${_esc(uvNodeInfo(model, oid).name)}</span>${extra}<span class="uv-num">${uvRate(v)}/min</span></div>`;
  const inEdges = inList.slice().sort((a, b) => b.rate - a.rate);
  const outEdges = outList.slice().sort((a, b) => b.rate - a.rate);
  const kindTag = e => e.kind === 'byproduct' ? '<span class="uv-tag by">byproduct</span>' : e.kind === 'catalyst' ? '<span class="uv-tag by">catalyst</span>' : '';
  let head = '', body = '';
  const recipes = n ? uvItemRecipesHTML(n) : '';
  if (n) {
      // The recipe cards give the buildings, power and what they make; the
      // line under the name is left only for a total the cards don't add up to
      // (byproducts, Metastorage).
      let summary = '';
      if (!recipes) {
        const facs = n.raw ? uvRawPickup(n, n.supply) : uvProducerFacilities(n);
        const facLine = facs.map(([fid, c]) => `${_esc(facilityTypeById[fid]?.name || fid)} ×${uvCount(c)}`).join(', ');
        summary = `${facLine ? `${facLine} · ` : ''}<span class="uv-num">${uvRate(n.out)}/min</span>`;
      } else {
        const made = n.raw ? n.supply : n.producers.reduce((s, p) => s + p.rate, 0);
        if (Math.abs(n.out - made) > USAGE_EPS) summary = `<span class="uv-num">${uvRate(n.out)}/min</span> in all`;
      }
      head = `${summary ? `<div class="uv-muted">${summary}</div>` : ''}
        ${n.raw && uvRawCap(id) != null ? `<div>Cap ${uvCapMeter(id, n.supply)}</div>` : ''}
        ${n.byGen > USAGE_EPS ? `<div class="uv-muted">${uvRate(n.byGen)}/min arrives free as a byproduct.</div>` : ''}
        ${n.imported > USAGE_EPS ? `<div class="uv-muted">${uvRate(n.imported)}/min comes from Metastorage.</div>` : ''}
        ${n.surplus > USAGE_EPS ? `<div class="uv-warn">${uvRate(n.surplus)}/min surplus</div>` : ''}`;
      const shares = usageSinkShares(model, id);
      if (shares.length) body += `<div class="ug-sec"><h4>Ends up in</h4>${shares.map(({ sink, share }) =>
        `<div class="ug-line"><span class="uv-dot" style="background:${sink.color}"></span><span class="ug-lname">${_esc(uvSinkName(model, sink))}</span><span class="ug-sbar"><i style="width:${(share * 100).toFixed(1)}%;background:${sink.color}"></i></span><span class="uv-num">${uvPct(share)}</span></div>`).join('')}</div>`;
      const raws = n.leaf ? [] : usageRawCost(model, id, n.out);
      if (raws.length) body += `<div class="ug-sec"><h4>Raw cost of all ${uvRate(n.out)}/min</h4>${raws.map(([rid, v]) => line(rid, v)).join('')}</div>`;
    }
  if (inEdges.length) body = `<div class="ug-sec"><h4>Made from</h4>${inEdges.map(e => line(e.from, e.rate, kindTag(e))).join('')}</div>` + body;
  if (outEdges.length) body += `<div class="ug-sec"><h4>Feeds</h4>${outEdges.map(e => line(e.to, e.rate, kindTag(e))).join('')}</div>`;
  return `<div class="ug-sec">
      <h3>${uvIconHTML(model, id)}<span>${_esc(info.name)}</span></h3>
      ${head}${note}
    </div>${recipes ? `<div class="ug-sec uv-rcps">${recipes}</div>` : ''}${body}`;
}

function uvBindInspectorLegend(stage, el, model) {
  el.querySelectorAll('.ug-legend').forEach(row => {
    row.addEventListener('mouseenter', () => {
      if (row.dataset.fac) {
        _ug.focusSet = uvGraphIdsForFacility(model, row.dataset.fac);
        uvGraphFocus(stage);
        return;
      }
      const s = model.sinkById.get(row.dataset.sink);
      const attr = model.attr.get(s.id);
      const ids = new Set([...attr.total.keys()].filter(k => _ug.layout.X.has(k)));
      if (_ug.layout.X.has(s.id)) ids.add(s.id);
      if (s.kind === 'disposal') model.disposalRecipes.forEach(r => r.ins.forEach(x => ids.add(x.itemId)));
      _ug.focusSet = ids;
      uvGraphFocus(stage);
    });
    row.addEventListener('mouseleave', () => { _ug.focusSet = null; uvGraphFocus(stage); });
  });
}

// PNG of the whole graph, independent of the current zoom. Icons are inlined
// as data URIs because an SVG drawn into a canvas can't fetch its own images.
async function uvExportGraphPng(btn) {
  const model = _ug.model, L = _ug.layout;
  if (!model || !L || btn.disabled) return;
  btn.disabled = true;
  const label = btn.querySelector('span');
  const prev = label.textContent;
  label.textContent = 'Exporting…';
  try {
    const paths = new Set();
    uvGraphWorldSVG(model, L, p => { paths.add(p); return p; });
    await Promise.all([...paths].map(async p => {
      if (_ug.iconCache.has(p)) return;
      try {
        const blob = await (await fetch(p)).blob();
        const url = await new Promise((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob);
        });
        _ug.iconCache.set(p, url);
      } catch { _ug.iconCache.set(p, ''); }
    }));
    const titleH = 70;
    const W = Math.ceil(L.width), H = Math.ceil(L.height + titleH);
    const outputs = model.sinks.filter(s => s.kind === 'product').map(s => `${uvSinkName(model, s)} ${uvRate(s.rate)}/min`).join(' · ');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 ${-titleH} ${W} ${H}">
      <rect x="0" y="${-titleH}" width="${W}" height="${H}" fill="${UG.colors.bg}"></rect>
      <text x="${UG.pad}" y="${-titleH + 32}" font-family="${UG.font}" font-size="18" font-weight="600" fill="${UG.colors.text}">Endfield Production Solver</text>
      <text x="${UG.pad}" y="${-titleH + 54}" font-family="${UG.font}" font-size="13" fill="${UG.colors.text2}">${_esc(outputs)}</text>
      ${uvGraphWorldSVG(model, L, p => _ug.iconCache.get(p) || '')}
    </svg>`;
    // Canvas limits: keep the long side and the area inside what browsers draw.
    let scale = Math.min(2, 16000 / Math.max(W, H), Math.sqrt(120e6 / (W * H)));
    scale = Math.max(0.25, scale);
    const img = new Image();
    const svgUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    try {
      img.src = svgUrl;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(W * scale);
      canvas.height = Math.round(H * scale);
      const ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, W, H);
      const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      if (!blob) throw new Error('The browser could not encode the image.');
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      a.href = URL.createObjectURL(blob);
      a.download = `production-graph-${stamp}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      label.textContent = 'Saved';
    } finally {
      URL.revokeObjectURL(svgUrl);
    }
  } catch (err) {
    console.error('[usage graph] PNG export failed', err);
    label.textContent = 'Export failed';
  } finally {
    setTimeout(() => { label.textContent = prev; btn.disabled = false; }, 1600);
  }
}


/* ── §7  COST VIEW ────────────────────────────────────────────── */

const _uvCost = { per: 'minute', model: null };

function renderUsageCost(host, model) {
  _uvCost.model = model;
  const per = _uvCost.per;
  const cols = per === 'unit' ? model.sinks.filter(s => s.kind === 'product') : model.sinks;
  const div = s => per === 'unit' ? s.rate : 1;
  const facBySink = new Map(model.sinks.map(s => {
    const m = usageFacilitiesFor(model, model.attr.get(s.id));
    if (s.id === SINK_POWER) {
      const banks = model.plan.facilityEffective.get('power_station_1') || 0;
      if (banks > 1e-9) m.set('power_station_1', (m.get('power_station_1') || 0) + banks);
    }
    return [s.id, m];
  }));
  const raws = [...model.items.values()].filter(n => n.raw && n.supply > USAGE_EPS)
    .sort((a, b) => rawOrderIndex(a.id) - rawOrderIndex(b.id) || b.supply - a.supply);
  const facIds = [...new Set(model.sinks.flatMap(s => [...facBySink.get(s.id).keys()]))]
    .sort((a, b) => (facilityTypeById[a]?.name || a).localeCompare(facilityTypeById[b]?.name || b));

  const rawRows = raws.map(n => ({
    label: `${uvIconHTML(model, n.id, 'uv-ico-s')}${_esc(uvNodeInfo(model, n.id).name)}`,
    vals: cols.map(s => (model.attr.get(s.id).total.get(n.id) || 0) / div(s)),
    kind: 'raw', extra: uvCapMeter(n.id, n.supply),
  }));
  const facRows = facIds.map(fid => ({
    label: `${uvFacIconHTML(fid)}${_esc(facilityTypeById[fid]?.name || fid)}`,
    vals: cols.map(s => (facBySink.get(s.id).get(fid) || 0) / div(s)),
    kind: 'fac', fid,
  }));
  const powerVals = cols.map((s, i) => facRows.reduce((sum, r) => sum + r.vals[i] * (facilityTypeById[r.fid]?.power || 0), 0));

  const fmtV = (v, kind) => {
    if (!(v > 1e-9)) return '·';
    if (kind === 'fac') return uvTrimZeros(per === 'unit' ? v.toFixed(3) : v.toFixed(2));
    if (kind === 'pow') return uvPower(v);
    return per === 'unit' && v < 10 ? v.toFixed(3) : uvRate(v);
  };
  const showTotal = per === 'minute';
  const row = (label, vals, kind, extra = '') => {
    const sum = vals.reduce((s, v) => s + v, 0);
    const max = Math.max(...vals, 1e-9);
    const split = showTotal && sum > 1e-9
      ? `<span class="uv-split">${vals.map((v, i) => v > 1e-9 ? `<i style="width:${(v / sum * 100).toFixed(2)}%;background:${cols[i].color}"></i>` : '').join('')}</span>` : '';
    return `<tr>
      <th scope="row"><span class="uv-cname">${label}</span></th>
      ${showTotal ? `<td class="uv-splitcol">${split}</td>` : ''}
      ${vals.map((v, i) => `<td class="uv-cell${v > 1e-9 ? '' : ' zero'}" data-c="${i}" style="--c:${cols[i].color}"><span class="uv-num">${fmtV(v, kind)}</span>${showTotal && v > 1e-9 ? `<span class="uv-heat"><i style="width:${(v / max * 100).toFixed(0)}%"></i></span>` : ''}</td>`).join('')}
      ${showTotal ? `<td class="uv-tot uv-num">${fmtV(sum, kind)}</td>` : ''}
      <td class="uv-capcol">${extra}</td>
    </tr>`;
  };
  const span = 2 + cols.length + (showTotal ? 2 : 0);
  const group = text => `<tr class="uv-grp"><th scope="rowgroup" colspan="${span}"><span class="uv-grp-l">${text}</span></th></tr>`;

  // Each output's headline — its share of the power and its buildings —
  // sits in its own column header, so the summary and the matrix are one grid.
  const totalPower = powerVals.reduce((a, b) => a + b, 0) || 1;
  const colHead = (s, i) => {
    const facCount = facRows.reduce((sum, r) => sum + r.vals[i] * div(s), 0);
    const powerShare = per === 'minute' ? `${(powerVals[i] / totalPower * 100).toFixed(0)}% power · ` : '';
    return `<th scope="col" class="uv-tcol" data-c="${i}" style="--c:${s.color}"><span class="uv-th">
      <span class="uv-th-name">${uvIconHTML(model, s.id, 'uv-ico-s')}<span>${_esc(uvSinkName(model, s))}</span></span>
      ${s.rate > 0 ? `<span class="uv-num">${uvRate(s.rate)}/min</span>` : ''}
      <span class="uv-th-meta">${powerShare}${uvTrimZeros(facCount.toFixed(1))} bldg</span>
    </span></th>`;
  };

  host.innerHTML = `<div class="uv-cost">
    <div class="uv-viewbar">
      <span class="uv-seg" role="group" aria-label="Cost basis">
        <button type="button" data-cost-per="minute" aria-pressed="${per === 'minute'}">Per minute</button>
        <button type="button" data-cost-per="unit" aria-pressed="${per === 'unit'}">Per 1/min of product</button>
      </span>
      <span class="uv-hint">${uvHover(true)} an output to isolate it. Byproducts are free; buildings are split by recipe activity, before packing.</span>
    </div>
    ${cols.length ? `<div class="uv-cscroll"><table class="uv-matrix">
      <thead><tr><th scope="col"></th>${showTotal ? '<th scope="col" class="uv-splitcol">Split</th>' : ''}
        ${cols.map(colHead).join('')}
        ${showTotal ? '<th scope="col">Total</th>' : ''}<th scope="col">Cap</th></tr></thead>
      <tbody>
        ${rawRows.length ? group(`Raw materials${per === 'unit' ? ' · per 1/min of product' : ' · per minute'}`) + rawRows.map(r => row(r.label, r.vals, 'raw', r.extra)).join('') : ''}
        ${facRows.length ? group('Buildings') + facRows.map(r => row(r.label, r.vals, 'fac')).join('') : ''}
        ${group('Power')}${row('Power draw', powerVals, 'pow')}
      </tbody>
    </table></div>` : '<div class="empty-state">No products are being sold, so there is nothing to split per unit.</div>'}
  </div>`;

  host.querySelectorAll('[data-cost-per]').forEach(b => b.addEventListener('click', () => {
    _uvCost.per = b.dataset.costPer;
    renderUsageCost(host, _uvCost.model);
  }));
  const table = host.querySelector('.uv-matrix');
  if (!table) return;
  uvBindDragScroll(host.querySelector('.uv-cscroll'));
  const focusCol = c => {
    host.querySelector('.uv-cost').classList.toggle('col-focus', c != null);
    host.querySelectorAll('[data-c]').forEach(el => el.classList.toggle('cf', el.dataset.c === c));
  };
  host.querySelectorAll('.uv-tcol').forEach(el => {
    el.addEventListener('mouseenter', () => focusCol(el.dataset.c));
    el.addEventListener('mouseleave', () => focusCol(null));
  });
}

// Mouse drag scrolls the Cost table, except from a number, which stays
// selectable for copying. Touch already scrolls it natively.
const UV_SELECTABLE = '.uv-num, .uv-th-meta';
function uvBindDragScroll(box) {
  box.addEventListener('mousedown', e => {
    if (e.button !== 0 || e.target.closest(UV_SELECTABLE)) return;
    e.preventDefault();   // no text selection while dragging
    const sx = e.clientX, sy = e.clientY, sl = box.scrollLeft, st = box.scrollTop;
    let moved = false;
    const move = ev => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      if (!moved) { moved = true; box.classList.add('uv-dragging'); }
      box.scrollLeft = sl - dx;
      box.scrollTop = st - dy;
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      box.classList.remove('uv-dragging');
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}


/* ── §7b  SUMMARY OVERVIEW ────────────────────────────────────────
   The Summary tab beside and below the product table. Every figure is a
   short fixed-width meter or a number — no row stretches a bar across the
   pane — and balanced intermediates collapse to a count, since a flow that
   nets to zero says nothing at this level (Tree and Graph show those).
──────────────────────────────────────────────────────────────── */

function uvOvSection(title, sub, body, extraClass = '') {
  return `<section class="ov-sec ${extraClass}">
    <header class="ov-head"><span class="panel-title">${title}</span>${sub ? `<span class="ov-sub">${sub}</span>` : ''}</header>
    <div class="ov-body">${body}</div>
  </section>`;
}

function uvOvRawHTML(plan) {
  const ids = new Set(Object.keys(plan.rawUse || {}).filter(id => plan.rawUse[id] > 1e-9));
  rawLimits.forEach(rl => { if (Number(rl.cap) > 0) ids.add(rl.matId); });
  const rows = [...ids].sort((a, b) => rawOrderIndex(a) - rawOrderIndex(b)
    || rawMaterialDisplayName(a).localeCompare(rawMaterialDisplayName(b)));
  if (!rows.length) return '';
  let atCap = 0;
  const html = rows.map(id => {
    const used = plan.rawUse?.[id] || 0;
    const cap = uvRawCap(id);
    const ratio = cap > 0 ? used / cap : null;
    if (ratio != null && ratio >= 0.98) atCap++;
    const state = ratio == null ? 'free' : ratio > 1 + 1e-6 ? 'over' : ratio >= 0.98 ? 'full' : ratio >= 0.85 ? 'near' : '';
    // What brings it in: the pickup building, or for forge Xiranite the forges
    // themselves (they are counted under Buildings, not as a pickup).
    const forgeCap = id === FORGE_XIRANITE_ID ? forgeXiraniteCap() : null;
    const forgeLimit = facilityLimits.find(f => f.gameFacilityId === FORGE_OF_THE_SKY_ID)?.cap;
    const src = forgeCap > 0
      ? { facilityId: FORGE_OF_THE_SKY_ID, ratePerMinute: forgeCap / Number(forgeLimit) }
      : rawMaterialSourcesDB[id];
    const pickup = src?.ratePerMinute > 0 && used > 1e-9 ? used / src.ratePerMinute : 0;
    const name = rawMaterialDisplayName(id);
    return `<div class="ov-raw ${state}${used > 1e-9 ? '' : ' idle'}">
      ${itemIconHTML(id, 'uv-ico')}
      <span class="ov-name">${_esc(name)}</span>
      <span class="ov-meter">${ratio != null ? `<i style="width:${Math.min(100, ratio * 100).toFixed(1)}%"></i>` : ''}</span>
      <span class="ov-val uv-num">${uvRate(used)}${cap != null ? `<span class="uv-muted">/${cap}</span>` : ''}</span>
      <span class="ov-pick uv-num">${pickup ? `${uvFacIconHTML(src.facilityId)}×${uvCount(pickup)}` : ''}</span>
    </div>`;
  }).join('');
  return uvOvSection('Raw materials', `${rows.length} used${atCap ? ` · <span class="uv-warn">${atCap} at cap</span>` : ''}`,
    `<div class="ov-raw-grid">${html}</div>`);
}

/* Buildings chip hover card. A chip shows an item's rate per minute; hovering,
   focusing or tapping it opens one shared floating card in the Recipes
   dialog's formula-card style (no switch) with that chip's recipes scaled to
   this plan: per-minute amounts from the recipes' activity, the same figures
   Tree and Cost use. The card is fixed on <body>, so the pane's scroll box
   cannot clip it and the grid never moves. */
let _ovTips = [];          // chip descriptors, rebuilt with the cards
let _ovTipEl = null;
let _ovTipChip = null;
let _ovTipPinned = false;  // opened by keyboard or tap: pointer-leave keeps it

// The graph's copy first, as the flow model and the packer read it.
const uvRecipeOf = rid => _lastGraph?.recipeNodes?.get(rid) || recipeById[rid];

// `chance`: a forge array's roll chance. Its products wear it, and its inputs
// show the feed it takes, amount / chance.
// `toggle`: the Recipes dialog's on/off switch at the card's end, for the
// details columns (the hover card can't be clicked).
function uvOvTipRecipe(rid, active, count = '', chance = 0, titled = true, toggle = false) {
  const r = uvRecipeOf(rid);
  if (!r) return '';
  const t = r.craftingTime || 1;
  const perMin = list => (list || []).map(io => ({ ...io, amount: calcRate(io.amount, t) * active }));
  const inputs = perMin(r.inputs), outputs = perMin(r.outputs);
  if (chance > 0) {
    inputs.forEach(io => { io.feed = io.amount / chance; });
    outputs.forEach(io => { io.chance = chance; });
  }
  const drain = sustainDrainForRecipe(r);
  const drainRate = drain ? drain.ratePerMinute * active : 0;
  return `<div class="rcp-card">
      ${titled ? `<div class="rcp-card-title"><span>${_esc(recipeDisplayName(r))}</span>${count ? `<span class="uv-num">×${count}</span>` : ''}</div>` : ''}
      <div class="rcp-card-body">
        <span class="rcp-slots">${_recipeSlotsHTML(inputs, uvRate)}</span>
        <span class="rcp-conv"><span class="rcp-arrow">&#9656;&#9656;&#9656;</span><span class="rcp-time">${_fmtN(t)}s</span></span>
        <span class="rcp-slots">${_recipeSlotsHTML(outputs, uvRate)}</span>
        ${toggle && recipeById[rid] ? `<label class="tog-wrap rcp-card-tog" title="Disable this recipe">
          <input type="checkbox" class="tog-cb" checked aria-label="${_esc(`Use ${recipeDisplayName(r)}`)}" onchange="toggleRecipeEnabled(${_esc(JSON.stringify(rid))}, this.checked)">
          <span class="tog-track"></span>
        </label>` : ''}
      </div>
      ${drainRate > 1e-9 ? `<div class="ov-tip-note">+ ${itemIconHTML(drain.itemId, 'uv-ico-s')}<span class="uv-num">${uvRate(drainRate)}</span> ${_esc(itemById[drain.itemId]?.name || drain.itemId)} sustain drain</div>` : ''}
    </div>`;
}

// A pickup or a fuel: no recipe, so the item goes on the side it flows to.
function uvOvTipFlow(d, titled = true) {
  const slot = _recipeSlotsHTML([{ itemId: d.itemId, amount: d.rate }], uvRate);
  const none = _recipeSlotsHTML([]);
  const burned = d.kind === 'power';
  const name = d.kind === 'source' ? rawMaterialDisplayName(d.itemId) : itemById[d.itemId]?.name || d.itemId;
  return `<div class="rcp-card">
      ${titled ? `<div class="rcp-card-title"><span>${_esc(name)}</span></div>` : ''}
      <div class="rcp-card-body">
        <span class="rcp-slots">${burned ? slot : none}</span>
        <span class="rcp-conv"><span class="rcp-arrow">&#9656;&#9656;&#9656;</span><span class="rcp-time">${burned ? 'burned' : d.kind === 'source' ? 'picked up' : 'made'}</span></span>
        <span class="rcp-slots">${burned ? none : slot}</span>
      </div>
    </div>`;
}

function uvOvTipHTML(d) {
  // A projection area in the Forge Plan dialog (forge_plan.js): what it
  // converts per minute, one card per product, with its share of the fuel.
  if (d.kind === 'forgeArea') {
    const cards = d.recipes.map(([rid, a, chance]) => uvOvTipRecipe(rid, a, '', chance)).join('');
    return `<div class="ov-tip-head">${uvFacIconHTML(d.fid, 'uv-ico-s')}<span>${_esc(d.title)}</span>`
      + `<span class="ov-tip-unit">per minute</span></div>`
      + (cards || `<div class="ov-tip-note">${_esc(d.note || 'Unused in this plan')}</div>`);
  }
  let count, body;
  if (d.kind === 'bin') {
    // A packed bin: its buildings run every recipe in it. By load it counts
    // as the recipes' mean activity, as the card's headline sums it.
    const acts = [...d.bin.active.values()];
    const load = acts.reduce((s, v) => s + v, 0) / Math.max(1, acts.length);
    count = roundUpFacilities ? d.bin.buildingCount.toLocaleString('en') : uvCount(load);
    body = d.bin.recipeIds.map(rid => uvOvTipRecipe(rid, d.bin.active.get(rid) || 0)).join('');
  } else {
    count = uvCount(d.contrib);
    if (d.kind === 'recipe') {
      const runs = new Map();
      d.bins.forEach(bin => bin.recipeIds.forEach(rid => {
        const flow = _recipeDisplayFlow(uvRecipeOf(rid));
        if (flow.itemId === d.itemId && flow.direction === d.direction)
          runs.set(rid, (runs.get(rid) || 0) + (bin.active.get(rid) || 0));
      }));
      body = [...runs].sort((a, b) => b[1] - a[1])
        .map(([rid, a]) => uvOvTipRecipe(rid, a, runs.size > 1 ? uvCount(a) : '')).join('');
    }
    if (!body) body = uvOvTipFlow(d);
  }
  return `<div class="ov-tip-head">${uvFacIconHTML(d.fid, 'uv-ico-s')}<span>${_esc(facilityTypeById[d.fid]?.name || d.fid)}</span>`
    + `<span class="uv-num">×${count}</span><span class="ov-tip-unit">per minute</span></div>${body}`;
}

function uvOvTipHide() {
  if (!_ovTipChip) return;
  _ovTipChip.removeAttribute('aria-describedby');
  _ovTipChip = null;
  _ovTipPinned = false;
  if (_ovTipEl) _ovTipEl.hidden = true;
}

// `desc` lets another view (the Forge Plan dialog) show its own descriptor
// in the same card instead of a Buildings chip's.
function uvOvTipShow(chip, pinned = false, desc = null) {
  const d = desc || _ovTips[+chip.dataset.ovTip];
  if (!d) return;
  if (!_ovTipEl) {
    _ovTipEl = document.createElement('div');
    _ovTipEl.id = 'ov-tip';
    _ovTipEl.className = 'ov-tip';
    _ovTipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(_ovTipEl);
  }
  if (_ovTipChip !== chip) {
    uvOvTipHide();
    _ovTipEl.innerHTML = uvOvTipHTML(d);
  }
  _ovTipChip = chip;
  _ovTipPinned = pinned;
  chip.setAttribute('aria-describedby', 'ov-tip');
  _ovTipEl.hidden = false;
  // Below the chip, above it when that does not fit; kept inside the window.
  const r = chip.getBoundingClientRect();
  const w = _ovTipEl.offsetWidth, h = _ovTipEl.offsetHeight;
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  const gap = 6, m = 8;
  let top = r.bottom + gap;
  if (top + h > vh - m) top = r.top - gap - h >= m ? r.top - gap - h : vh - m - h;
  top = Math.max(m, Math.min(top, vh - m - h));
  const left = Math.max(m, Math.min(r.left, vw - m - w));
  _ovTipEl.style.left = `${Math.round(left)}px`;
  _ovTipEl.style.top = `${Math.round(top)}px`;
}

// Wired once on the persistent #ov-bld host; the chips inside are re-rendered.
function uvOvTipInit() {
  const host = document.getElementById('ov-bld');
  if (!host || host.dataset.tipInit) return;
  host.dataset.tipInit = '1';
  const chipOf = e => e.target.closest?.('.ov-chip[data-ov-tip]');
  let lastPointer = '';
  host.addEventListener('pointerdown', e => { lastPointer = e.pointerType; }, true);
  host.addEventListener('pointerover', e => {
    if (e.pointerType === 'touch') return;
    const c = chipOf(e);
    if (c && c !== _ovTipChip) uvOvTipShow(c);
  });
  host.addEventListener('pointerout', e => {
    if (e.pointerType === 'touch' || _ovTipPinned) return;
    const c = chipOf(e);
    if (c && c === _ovTipChip && !c.contains(e.relatedTarget)) uvOvTipHide();
  });
  // Keyboard focus opens it; a click or tap focuses without :focus-visible.
  host.addEventListener('focusin', e => {
    const c = chipOf(e);
    if (c && c.matches(':focus-visible')) uvOvTipShow(c, true);
  });
  host.addEventListener('focusout', e => { if (chipOf(e) && chipOf(e) === _ovTipChip) uvOvTipHide(); });
  host.addEventListener('keydown', e => {
    if (e.key === 'Escape' && _ovTipChip) { uvOvTipHide(); e.stopPropagation(); }
  });
  // Touch: a tap toggles the card; a tap anywhere else closes it.
  host.addEventListener('click', e => {
    const c = chipOf(e);
    if (!c || lastPointer !== 'touch') return;
    if (c === _ovTipChip) uvOvTipHide(); else uvOvTipShow(c, true);
  });
  document.addEventListener('pointerdown', e => {
    if (_ovTipChip && !_ovTipChip.contains(e.target)) uvOvTipHide();
  }, true);
  document.addEventListener('scroll', uvOvTipHide, { capture: true, passive: true });
  window.addEventListener('resize', uvOvTipHide);
}

function uvOvBuildingsHTML(plan) {
  const facLimit = Object.fromEntries(facilityLimits.map(f => [f.gameFacilityId, f.cap]));
  const fids = [...plan.facilityEffective.keys()].filter(fid => plan.facilityEffective.get(fid) > 1e-9)
    .sort((a, b) => plan.facilityEffective.get(b) - plan.facilityEffective.get(a));
  _ovTips = [];
  if (!fids.length) return '';
  const html = fids.map(fid => {
    const f = facilityTypeById[fid];
    const effective = plan.facilityEffective.get(fid) || 0;
    const physical = plan.facilityPhysical.get(fid) || 0;
    const byLoad = effective.toLocaleString('en', { maximumFractionDigits: 2 });
    const wholeCount = physical.toLocaleString('en');
    const cap = facLimit[fid];
    const over = cap != null && physical > cap + 1e-9;
    const power = effective * (f?.power || 0);
    // What the buildings are doing: one chip per packed bin (multi-recipe
    // buildings) or per item they handle, each with its rate per minute. The
    // building counts and the recipes behind a chip are in its hover card.
    let chips = '';
    const bins = plan.binsByFacility.get(fid) || [];
    const chip = (cls, desc, label, inner) => {
      _ovTips.push(desc);
      return `<span class="ov-chip${cls}" tabindex="0" data-ov-tip="${_ovTips.length - 1}" aria-label="${_esc(label)}">${inner}</span>`;
    };
    if ((f?.cacheSlots ?? 1) > 1 && bins.length) {
      chips = bins.slice().sort((a, b) => b.buildingCount - a.buildingCount).map(bin => {
        const items = bin.recipeIds.map(rid => {
          const d = _recipeDisplayFlow(uvRecipeOf(rid), bin.active.get(rid) || 0);
          return { id: d.itemId, rate: d.rate };
        });
        const label = items.map(x => `${itemById[x.id]?.name || x.id} ${uvRate(x.rate)} per minute`).join(', ');
        return chip(' bin', { kind: 'bin', fid, bin }, label,
          items.map(x => `<span class="ov-pair">${itemIconHTML(x.id, 'uv-ico-s')}<b class="uv-num">${uvRate(x.rate)}</b></span>`).join(''));
      }).join('');
    } else {
      // One chip per item and direction: an item made here by two recipes is
      // one chip whose card lists both. A pickup or a fuel is one segment per
      // item, so a repeat of it is taken as-is rather than added: the plan's
      // segment lists can be shared with a cached pack, which then collects a
      // copy of the pickup on each re-aggregation (Gas Extractor's Inergen).
      const groups = new Map();
      (plan.facilitySegments.get(fid) || []).forEach(s => {
        const key = `${s.itemId}|${s.direction}`;
        const flow = s.direction === 'source' || s.direction === 'power';
        const g = groups.get(key) || {
          kind: flow ? s.direction : 'recipe',
          fid, bins, itemId: s.itemId, direction: s.direction, rate: 0, contrib: 0,
        };
        g.rate = flow ? s.rate : g.rate + s.rate;
        g.contrib = flow ? s.contrib : g.contrib + s.contrib;
        groups.set(key, g);
      });
      chips = [...groups.values()].sort((a, b) => b.contrib - a.contrib).map(g => {
        const verb = g.direction === 'source' ? 'picked up' : g.direction === 'power' ? 'burned' : g.direction === 'input' ? 'consumed' : 'made';
        return chip('', g, `${itemById[g.itemId]?.name || g.itemId} ${uvRate(g.rate)} per minute ${verb}`,
          `${itemIconHTML(g.itemId, 'uv-ico-s')}<b class="uv-num">${uvRate(g.rate)}</b>`);
      }).join('');
    }
    return `<div class="ov-bld${over ? ' over' : ''}">
      <div class="ov-bld-head">
        ${uvFacIconHTML(fid, 'uv-ico')}
        <span class="ov-name">${_esc(f?.name || fid)}</span>
        <span class="ov-val uv-num${over ? ' td-neg' : ''}" title="${roundUpFacilities ? `${byLoad} by load` : `${wholeCount} whole buildings`}">${roundUpFacilities ? wholeCount : byLoad}${cap != null ? `<span class="uv-muted">/${cap}</span>` : ''}</span>
      </div>
      <div class="ov-bld-foot">
        <div class="ov-chips">${chips}</div>
        <span class="ov-pow uv-num">${power > 0 ? uvPower(power) : ''}</span>
      </div>
    </div>`;
  }).join('');
  const total = fids.reduce((s, fid) => s + (roundUpFacilities ? plan.facilityPhysical.get(fid) || 0 : plan.facilityEffective.get(fid) || 0), 0);
  return uvOvSection('Buildings', `${fids.length} types · ${total.toLocaleString('en', { maximumFractionDigits: roundUpFacilities ? 0 : 1 })} total · ${roundUpFacilities ? 'whole buildings' : 'by load'}`,
    `<div class="ov-bld-grid">${html}</div>`);
}

function uvOvBalanceHTML(plan) {
  const prodIds = new Set(production.map(p => p.id));
  const batIds = new Set(powerBatteries.map(b => b.matId));
  const surplus = [], short = [];
  let balanced = 0;
  Object.entries(plan.resourceFlows || {}).forEach(([id, f]) => {
    if (prodIds.has(id) || batIds.has(id) || f.raw > 1e-9 || forcedRawSet.has(id)) return;
    if (f.net >= SURPLUS_EPS) { if (!SURPLUS_HIDDEN.has(id)) surplus.push([id, f.net]); }
    else if (f.net <= -SURPLUS_EPS) short.push([id, f.net]);
    else if (f.generated > 1e-9) balanced++;
  });
  const row = ([id, v], cls) => `<div class="ov-bal ${cls}">${itemIconHTML(id, 'uv-ico-s')}<span class="ov-name">${_esc(itemById[id]?.name || id)}</span><span class="uv-num">${v > 0 ? '+' : ''}${uvRate(v)}/min</span></div>`;
  const body = (surplus.length || short.length)
    ? `${short.sort((a, b) => a[1] - b[1]).map(r => row(r, 'short')).join('')}${surplus.sort((a, b) => b[1] - a[1]).map(r => row(r, 'surplus')).join('')}
       <p class="ov-note">${balanced} other intermediate${balanced === 1 ? '' : 's'} used up exactly.</p>`
    : `<p class="ov-note">All ${balanced} intermediates are used up exactly — nothing is left over.</p>`;
  return uvOvSection('Balance', surplus.length ? `<span class="uv-warn">${surplus.length} surplus</span>` : 'no surplus', body);
}

function uvOvMetaHTML(plan) {
  const meta = plan.metastorageImport;
  if (!autoMetaTransfer && !meta) return '';
  if (!meta) return uvOvSection('Metastorage', 'auto', '<p class="ov-note">No transfer would help this plan right now.</p>');
  const item = itemById[meta.itemId];
  const perDelivery = meta.ratePerMinute * (meta.cycleSeconds / 60);
  return uvOvSection('Metastorage', 'auto', `<div class="ov-meta">
      ${itemIconHTML(meta.itemId, 'uv-ico')}<span class="ov-name">${_esc(item?.name || meta.itemId)}</span>
      <span class="uv-num">${uvRate(meta.ratePerMinute)}/min</span>
    </div>
    <p class="ov-note uv-num">${uvRate(perDelivery)} per delivery · ${uvRate(meta.ttvUsedPerMinute)} / ${uvRate(meta.ttvBudgetPerMinute)} TTV/min</p>`);
}

function renderUsageOverview(plan) {
  const raw = document.getElementById('ov-raw');
  const side = document.getElementById('ov-side');
  const bld = document.getElementById('ov-bld');
  if (!raw || !side || !bld) return;
  uvOvTipInit();
  uvOvTipHide();
  if (!plan) {
    _ovTips = [];
    raw.innerHTML = uvOvSection('Raw materials', '', '<p class="ov-note">Solve a production to see what it draws.</p>');
    side.innerHTML = '';
    bld.innerHTML = uvOvSection('Buildings', '', '<p class="ov-note">Solve a production to see its buildings.</p>');
  } else {
    raw.innerHTML = uvOvRawHTML(plan) || uvOvSection('Raw materials', '', '<p class="ov-note">This plan draws no raw materials.</p>');
    side.innerHTML = uvOvBalanceHTML(plan) + uvOvMetaHTML(plan);
    bld.innerHTML = uvOvBuildingsHTML(plan) || uvOvSection('Buildings', '', '<p class="ov-note">This plan needs no buildings.</p>');
  }
  syncOvPanes();
}

/* Runs `mutate`, then glides each of `els` from the height it had to the one
   its new content gives it, so a table that gains or loses rows eases the
   sections below it into place instead of jumping them. A glide already
   under way is picked up from where it is. Heights that did not change, and
   boxes that are not on screen, are left alone. */
const _HEIGHT_EASE = { duration: 280, easing: 'cubic-bezier(.4, 0, .2, 1)' };
function easeHeights(els, mutate) {
  els = els.filter(Boolean);
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { mutate(); return; }
  const from = els.map(el => el.getBoundingClientRect().height);
  els.forEach(el => el._heightEase?.cancel());
  mutate();
  els.forEach((el, i) => {
    const to = el.getBoundingClientRect().height;
    if (!from[i] || !to || Math.abs(from[i] - to) < 1) return;
    el.classList.add('easing-height');
    const glide = el._heightEase = el.animate([{ height: `${from[i]}px` }, { height: `${to}px` }], _HEIGHT_EASE);
    glide.onfinish = glide.oncancel = () => {
      if (el._heightEase !== glide) return;   // a newer glide has taken over
      el._heightEase = null;
      el.classList.remove('easing-height');
    };
  });
}

/* The two panes beside the product table (raw materials; balance and
   metastorage) each fold away to the right into a narrow rail, leaving the
   table the room: with the raw pane folded it centres itself in what is left
   (the layout is all CSS, from the raw-off / side-off classes set here).
   Buildings folds upward instead, to its header bar.
   A UI preference like the active tab, so it is kept outside the shared build. */
const OV_PANES_KEY = 'epc_ov_panes';
const OV_PANE_NAMES = { raw: 'Raw materials', side: 'Balance', bld: 'Buildings' };
// A first visit starts with all three folded, so the product table is not
// buried under detail; anyone who has used the app before keeps them open
// until they fold one. "First visit" is read here, before the main script
// stores its version marker (epc_version) or a build (epc_v2), and is written
// down at once so the next load does not mistake it for a returning one.
const _ovPaneOff = (() => {
  let v = null, firstVisit = false;
  try {
    v = JSON.parse(localStorage.getItem(OV_PANES_KEY));
    firstVisit = !v && !localStorage.getItem('epc_version') && !localStorage.getItem('epc_v2');
  } catch {}
  const off = Object.fromEntries(Object.keys(OV_PANE_NAMES).map(id => [id, firstVisit || !!v?.[id]]));
  if (firstVisit) try { localStorage.setItem(OV_PANES_KEY, JSON.stringify(off)); } catch {}
  return off;
})();

function toggleOvPane(id) {
  if (!(id in _ovPaneOff)) return;
  _ovPaneOff[id] = !_ovPaneOff[id];
  try { localStorage.setItem(OV_PANES_KEY, JSON.stringify(_ovPaneOff)); } catch {}
  uvOvTipHide();
  // Buildings slides shut; the side rails swap the grid's columns in one step.
  easeHeights(id === 'bld' ? [document.getElementById('ov-bld')] : [], syncOvPanes);
}

// Applies the folded state, and names each rail after the sections its pane
// holds right now (the side pane only has Metastorage when a transfer is on).
function syncOvPanes() {
  const overview = document.getElementById('ws-summary');
  Object.keys(OV_PANE_NAMES).forEach(id => {
    const off = _ovPaneOff[id];
    overview?.classList.toggle(`${id}-off`, off);
    const pane = document.getElementById(`ov-pane-${id}`);
    const btn = pane?.querySelector('.ov-pane-btn');
    if (!btn) return;
    pane.classList.toggle('collapsed', off);
    const name = [...pane.querySelectorAll('.ov-sec > .ov-head .panel-title')]
      .map(t => t.textContent).join(' · ') || OV_PANE_NAMES[id];
    const label = btn.querySelector('.ov-rail-label');
    if (label) label.textContent = name;
    btn.setAttribute('aria-expanded', String(!off));
    btn.setAttribute('aria-label', `${off ? 'Expand' : 'Collapse'} ${name}`);
  });
}
syncOvPanes();

// A pane's whole header folds it, not just the chevron: the header of its
// first section, that is (Metastorage's, further down the side pane, does
// not). The headers are re-rendered with every plan, so the panes listen.
document.querySelectorAll('.ov-pane').forEach(pane => {
  pane.addEventListener('click', e => {
    const head = e.target.closest?.('.ov-head');
    if (head && pane.contains(head) && head.matches('.ov-pane > * > .ov-sec:first-child > .ov-head'))
      toggleOvPane(pane.id.replace('ov-pane-', ''));
  });
});


/* ── §8  DISPATCHER ───────────────────────────────────────────── */

function renderUsagePanel(plan, incremental = false) {
  uvOvTipHide();
  renderUsageToolbar();
  renderUsageKpis(plan);
  const host = document.getElementById('usage-view');
  const summary = document.getElementById('ws-summary');
  if (!host) return;
  const showSummary = usageView === 'summary';
  if (usageView !== 'graph' && _ug.maxWrap) uvSetMax(_ug.maxWrap, false);
  if (summary) summary.hidden = !showSummary;
  host.hidden = showSummary;
  if (showSummary) {
    if (host.dataset.view) { host.innerHTML = ''; delete host.dataset.view; }
    renderUsageOverview(plan);
    return;
  }
  const model = buildUsageModel(plan);
  if (!model) {
    host.innerHTML = '<div class="empty-state">Solve a production to see usage</div>';
    delete host.dataset.view;
    return;
  }
  const fresh = host.dataset.view !== usageView;
  if (fresh) { host.innerHTML = ''; host.dataset.view = usageView; }
  if (usageView === 'tree') renderUsageTree(host, model, incremental && !fresh);
  else if (usageView === 'graph') renderUsageGraph(host, model, incremental && !fresh);
  else renderUsageCost(host, model);
}
