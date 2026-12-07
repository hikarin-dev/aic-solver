/* ═══════════════════════════════════════════════════════════════
   forge_plan.js — the Forge Plan dialog (forge layout mode).

   Reads the plan the solver leaves in _lastForgePlan (solver_pipeline.js,
   _applyForgePlan) and draws it: totals, each array type's products and
   fuel, and one to-scale diagram per layout the plan builds, its areas
   coloured by the array type they run.

   The solver splits a tier's area time freely between L, T and E and
   between products; which item runs in which physical area is picked here
   (see Area assignment below), cleanest first. Areas the plan leaves unused
   are drawn idle.
═══════════════════════════════════════════════════════════════ */

const FP_CODE_NAME = { L: 'L-Array', T: 'T-Array', E: 'E-Array' };
let _fpTips = [];   // one hover-card descriptor per drawn area, rebuilt per render

function refreshForgePlanIfOpen() {
  if (document.getElementById('page-forge')?.classList.contains('open')) renderForgePlan();
}

// Forge products in the current plan, by array type: [{ itemId, rate }].
function _fpProductsByType() {
  const out = {};
  const counts = _lastPlanAggregates?.scaledCounts;
  if (!counts) return out;
  counts.forEach((active, rid) => {
    const r = _lastGraph?.recipeNodes?.get(rid) || recipeById[rid];
    if (!r?.formation?.runtime || !(active > 1e-9)) return;
    const unit = calcRate(r.outputs[0].amount, r.craftingTime);
    (out[r.formation.id] ||= []).push({ rid, itemId: r.outputs[0].itemId, rate: unit * active, unit });
  });
  Object.values(out).forEach(list => list.sort((a, b) => b.rate - a.rate));
  return out;
}

/* ── Area assignment ──────────────────────────────────────────────
   The LP only fixes how much each array type converts on each tier. Which
   item runs in which physical area is picked here, by a small MILP over the
   plan's fixed rates, so production never changes. Cleanest first:
     1. full areas: one item at the area's full rate (rollsPerArea rolls a
        minute; under PWM too, where the duty only scales the fuel);
     2. one partial area per item and tier for what is left;
     3. items of one type sharing an area: with one item per area on, only
        the leftovers on 100 % arrays (nothing comes back unconverted to sort
        out); with it off, any items of the type;
     4. last resort, an area time-shared between array types. The solver
        rules it out (whole areas per type), so it marks a bug if it shows.
   Each copy of a layout then takes an even share of the full areas, and the
   remainders fill the last copies, so most copies come out identical. The
   copies are drawn where the plan packed them (plan.packed). */
const FP_KIND_COST = { partial: 100, mixedFull: 101, mixed: 400, shared: 1000 };
let _fpAssign = null;      // { plan, key, byEntry: [per copy: [{ x, y, proj, slot }]] }
let _fpRenderToken = 0;

function _fpProductKey(products) {
  return Object.entries(products).map(([id, l]) => id + ':' + l.map(p => p.rid + '=' + p.rate.toFixed(4)).join(',')).join('|');
}

// One item per area off: items of one array type may share any of its
// areas. The rounded LP split is only a fallback if the MILP has no answer.
async function _fpAssignFor(plan, products) {
  const pure = forgePureOn();
  const key = (pure ? 'pure|' : 'shared|') + _fpProductKey(products);
  if (_fpAssign?.plan === plan && _fpAssign.key === key) return _fpAssign;
  let byEntry = null;
  try { byEntry = await _fpSolveAssignment(plan, products, { mixAll: !pure }); } catch (e) { byEntry = null; }
  _fpAssign = { plan, key, byEntry: byEntry || plan.layouts.map(entry => _fpRoundedCopies(entry, products)) };
  return _fpAssign;
}

async function _fpSolveAssignment(plan, products, { mixAll = false } = {}) {
  const arrays = window.RECIPES_DB.forgeArrays.types;
  const items = Object.entries(products).flatMap(([typeId, list]) => list.map(p => ({ ...p, typeId })));
  const classes = [];
  // Every area counts at its full rate, as in the solver: under PWM the duty
  // scales the fuel, not an area's rolls.
  // `time`: the area time the solver gave this layout's tier, which its
  // Xiragen pays for (all of it under PWM). The layout here follows it, so a
  // layout run at 49 % duty shows half its areas idle, not another's.
  plan.layouts.forEach((entry, li) => {
    entry.tiers.forEach(t => classes.push({ li, proj: t.proj, perCopy: t.count, n: t.count * entry.copies, duty: 1,
      time: Object.values(t.areas).reduce((s, v) => s + v, 0) }));
  });
  const cap = (it, c) => forgeAreaRate(arrays[it.typeId], c.proj, plan.rolls) * c.duty;
  const constraints = {}, variables = {}, generals = [];
  classes.forEach((c, ci) => {
    constraints[`area_${ci}`] = { max: c.n };
    // Soft: going over a tier's area time costs, but stays possible, since
    // whole areas cannot always match the solver's continuous split.
    constraints[`tb_${ci}`] = { max: c.time + 1e-6 };
    variables[`ov_${ci}`] = { [`tb_${ci}`]: -1, cost: 50 };
  });
  items.forEach((it, i) => {
    const tol = Math.max(1e-3, it.rate * 1e-6);
    const lo = `out_${i}_lo`, hi = `out_${i}_hi`;
    constraints[lo] = { min: it.rate - tol };
    constraints[hi] = { max: it.rate + tol };
    classes.forEach((c, ci) => {
      const k = cap(it, c);
      if (!(k > 0)) return;
      const out = { [lo]: k, [hi]: k, [`tb_${ci}`]: 1 };
      const sy = `sy_${i}_${ci}`, s1 = `sone_${i}_${ci}`, mix = `mix_${ci}_${it.typeId}`, shr = `shr_${ci}`;
      constraints[sy] = { max: 0 };              // partial fill ≤ its area
      constraints[s1] = { max: 1 };              // one partial area per item and tier
      constraints[mix] ||= { max: 0 };
      constraints[shr] ||= { max: 0 };
      // No item needs a whole area of remainder on one tier: that would be a
      // full area. Saying so cuts the search several-fold.
      constraints[`mb_${i}_${ci}`] = { max: 1 };
      constraints[`zb_${i}_${ci}`] = { max: 1 };
      // A full area costs a hair, so ties go to fewer, higher-tier areas.
      variables[`f_${i}_${ci}`] = { ...out, [`area_${ci}`]: 1, cost: 0.01 };
      variables[`s_${i}_${ci}`] = { [`area_${ci}`]: 1, [sy]: -1, [s1]: 1, cost: FP_KIND_COST.partial };
      variables[`y_${i}_${ci}`] = { ...out, [sy]: 1 };
      variables[`m_${i}_${ci}`] = { ...out, [mix]: 1, [`mb_${i}_${ci}`]: 1 };
      variables[`z_${i}_${ci}`] = { ...out, [shr]: 1, [`zb_${i}_${ci}`]: 1 };
      generals.push(`f_${i}_${ci}`, `s_${i}_${ci}`);
    });
  });
  classes.forEach((c, ci) => {
    Object.keys(arrays).forEach(typeId => {
      const row = `mix_${ci}_${typeId}`;
      if (!constraints[row]) return;
      const sure = forgeAreaRate(arrays[typeId], c.proj, 1) >= 1 - 1e-9;
      variables[`mx_${ci}_${typeId}`] = { [row]: -1, [`area_${ci}`]: 1, cost: sure || mixAll ? FP_KIND_COST.mixedFull : FP_KIND_COST.mixed };
      generals.push(`mx_${ci}_${typeId}`);
    });
    if (constraints[`shr_${ci}`]) {
      variables[`zs_${ci}`] = { [`shr_${ci}`]: -1, [`area_${ci}`]: 1, cost: FP_KIND_COST.shared };
      generals.push(`zs_${ci}`);
    }
  });
  if (!items.length) return null;
  const r = await solveLPAsync({ optimize: 'cost', opType: 'min', constraints, variables, generals, options: { time_limit: 2 } });
  if (!r?.feasible) return null;
  const val = name => Math.max(0, Number(r[name]) || 0);
  const part = (it, out) => ({ rid: it.rid, itemId: it.itemId, unit: it.unit, out });

  // Pooled areas per tier class, then dealt to copies.
  const slotsByClass = classes.map((c, ci) => {
    const full = [], rest = [];
    items.forEach((it, i) => {
      const k = cap(it, c);
      if (!(k > 0)) return;
      const nf = Math.round(val(`f_${i}_${ci}`));
      const list = [];
      for (let j = 0; j < nf; j++) list.push({ kind: 'full', typeId: it.typeId, fill: 1, parts: [part(it, k)] });
      if (list.length) full.push(list);
      const y = val(`y_${i}_${ci}`);
      if (Math.round(val(`s_${i}_${ci}`)) && y > 1e-6) rest.push({ kind: 'partial', typeId: it.typeId, fill: y, parts: [part(it, k * y)] });
    });
    Object.keys(arrays).forEach(typeId => {
      const count = Math.round(val(`mx_${ci}_${typeId}`));
      if (!count) return;
      const inside = items.map((it, i) => ({ it, i })).filter(({ it, i }) => it.typeId === typeId && val(`m_${i}_${ci}`) > 1e-6);
      const time = inside.reduce((s, { i }) => s + val(`m_${i}_${ci}`), 0);
      if (!(time > 1e-6)) return;
      const sure = forgeAreaRate(arrays[typeId], c.proj, 1) >= 1 - 1e-9;
      for (let j = 0; j < count; j++) {
        rest.push({ kind: sure && !mixAll ? 'mixed' : 'mixedPartial', typeId, fill: time / count,
          parts: inside.map(({ it, i }) => part(it, cap(it, c) * val(`m_${i}_${ci}`) / count)) });
      }
    });
    const shared = Math.round(val(`zs_${ci}`));
    if (shared) {
      const inside = items.map((it, i) => ({ it, i })).filter(({ i }) => val(`z_${i}_${ci}`) > 1e-6);
      for (let j = 0; j < shared; j++) {
        rest.push({ kind: 'shared', typeId: inside[0]?.it.typeId || null, fill: 1,
          parts: inside.map(({ it, i }) => part(it, cap(it, c) * val(`z_${i}_${ci}`) / shared)) });
      }
    }
    return { full, rest };
  });

  return plan.layouts.map((entry, li) => {
    const copies = Array.from({ length: entry.copies }, () => new Map());
    classes.forEach((c, ci) => {
      if (c.li !== li) return;
      const idx = [];
      entry.layout.areas.forEach((a, i) => { if (a[2] === c.proj) idx.push(i); });
      const perCopy = copies.map(() => []);
      const { full, rest } = slotsByClass[ci];
      // Only as many copies as the areas need take part: an even share of
      // each item's full areas, then the rest fill them in order. Spare
      // capacity (PWM, or a layout built for its other tiers) is left whole
      // in the last copies rather than spread as gaps through all of them.
      const total = full.reduce((s, l) => s + l.length, 0) + rest.length;
      const used = Math.min(copies.length, Math.max(1, Math.ceil(total / c.perCopy - 1e-9)));
      const left = [];
      full.forEach(list => {
        const q = Math.floor(list.length / used);
        perCopy.slice(0, used).forEach(slots => slots.push(...list.splice(0, q)));
        left.push(...list);
      });
      left.push(...rest);
      let j = 0;
      left.forEach(slot => {
        while (j < copies.length && perCopy[j].length >= c.perCopy) j++;
        if (j < copies.length) perCopy[j].push(slot);
      });
      perCopy.forEach((slots, cj) => slots.forEach((slot, k) => { if (k < idx.length) copies[cj].set(idx[k], slot); }));
    });
    return copies.map(slots => entry.layout.areas.map((a, i) => ({ x: a[0], y: a[1], proj: a[2], slot: slots.get(i) || null })));
  });
}

// Fallback when the MILP has no answer: the LP's tier split rounded to
// whole areas (largest remainder), products of one type sharing each area.
// Every copy alike.
function _fpRoundedCopies(entry, products) {
  const areas = _fpAssignAreas(entry).map(a => {
    if (!a.type) return { x: a.x, y: a.y, proj: a.proj, slot: null };
    const list = products[a.typeId] || [];
    const total = list.reduce((s, p) => s + p.rate, 0);
    const parts = total > 0 ? list.map(p => ({ rid: p.rid, itemId: p.itemId, unit: p.unit, out: a.items * p.rate / total })) : [];
    return { x: a.x, y: a.y, proj: a.proj, slot: { kind: 'rounded', typeId: a.typeId, fill: 1, parts } };
  });
  return Array.from({ length: entry.copies }, () => areas);
}

// One copy's areas, each with the array type it shows (or null when idle).
function _fpAssignAreas(entry) {
  const arrays = window.RECIPES_DB.forgeArrays.types;
  const byProj = new Map();
  entry.layout.areas.forEach((a, i) => {
    if (!(a[2] > 0)) return;
    if (!byProj.has(a[2])) byProj.set(a[2], []);
    byProj.get(a[2]).push(i);
  });
  const typeOf = new Map();
  entry.tiers.forEach(t => {
    const idx = byProj.get(t.proj) || [];
    const time = Object.entries(t.areas).filter(([, v]) => v > 1e-9);
    const total = time.reduce((s, [, v]) => s + v, 0);
    if (!(total > 0)) return;
    // Areas this tier runs at all in one copy, then split by type.
    const busy = Math.min(idx.length, Math.ceil(total / entry.copies / Math.max(entry.duty, 1e-9) - 1e-6));
    const quota = time.map(([id, v]) => ({ id, exact: busy * v / total }));
    quota.forEach(q => { q.n = Math.floor(q.exact + 1e-9); });
    let left = busy - quota.reduce((s, q) => s + q.n, 0);
    quota.slice().sort((a, b) => (b.exact - b.n) - (a.exact - a.n)).forEach(q => { if (left > 0) { q.n++; left--; } });
    let k = 0;
    quota.forEach(q => {
      // Items/min one such area converts, averaged over the copies.
      const items = q.n > 0 ? (t.used[q.id] || 0) / (entry.copies * q.n) : 0;
      for (let j = 0; j < q.n && k < idx.length; j++) typeOf.set(idx[k++], { info: arrays[q.id], id: q.id, items });
    });
  });
  return entry.layout.areas.map((a, i) => {
    const t = typeOf.get(i);
    return { x: a[0], y: a[1], proj: a[2], type: t?.info || null, typeId: t?.id || null, items: t?.items || 0 };
  });
}

const FP_SLOT_NOTE = {
  partial: 'remainder', mixed: 'mixed remainders', mixedPartial: 'mixed items',
  shared: 'shared between arrays', rounded: '',
};

// Hover card for one area: its array and tier, and the recipes it runs scaled
// to that area.
function _fpAreaTip(entry, a) {
  const fid = _lastForgePlan.facilities[entry.kind];
  const projText = `${a.proj} projection${a.proj > 1 ? 's' : ''}`;
  const slot = a.slot;
  if (!slot) return { kind: 'forgeArea', fid, title: `Unused area · ${projText}`, recipes: [] };
  const info = window.RECIPES_DB.forgeArrays.types[slot.typeId];
  const tier = info ? a.proj / (info.projectionsPerTier || 1) : a.proj;
  const chance = info ? forgeAreaRate(info, a.proj, 1) : 1;
  const fed = `${Math.round(slot.fill * 100)}% fed`;
  const how = slot.kind === 'partial' ? fed
    : [FP_SLOT_NOTE[slot.kind], slot.kind !== 'rounded' && slot.fill < 0.995 ? fed : ''].filter(Boolean).join(', ');
  return {
    kind: 'forgeArea', fid,
    title: [info ? `${FP_CODE_NAME[info.code] || info.code} T${tier}` : 'Shared area', `${Math.round(chance * 100)}%`, projText, how].filter(Boolean).join(' · '),
    // The chance puts a badge on the product and the feed under the input.
    recipes: slot.parts.map(p => [p.rid, p.out / p.unit, chance]).filter(([, act]) => act > 1e-9),
  };
}

// One region with every copy the plan packed into it (forgePackPlan), each
// turned and moved to its place, the lattice centred in the region. Frames
// share one scale across the plan, set by its largest region.
function _fpRegionDiagram(region, assign, plan) {
  const lat = window.FORGE_LAYOUTS.lattice || { pitch: 9, size: 5 };
  const { pitch: P, size: S } = lat;
  const R = region.tiles, N = region.cells;
  const O = (R - (N * S + (N - 1) * (P - S))) / 2;
  const largest = Math.max(R, ...plan.regions);
  const width = (R + 2 * P) / (largest + 2 * P) * 100;
  let s = `<rect x="0" y="0" width="${R}" height="${R}" class="fp-region"/>`;
  // Poles under the buildings, so each item's arrows never cover another's.
  const items = region.items.map(it => {
    const { s: sym, dx, dy } = it.place;
    const at = pt => { const [x, y] = forgeSym(pt, sym); return [O + P * (x + dx), O + P * (y + dy)]; };
    const li = plan.layouts.indexOf(it.entry);
    return { entry: it.entry, at, sym, areas: assign.byEntry[li]?.[it.copy] || [] };
  });
  items.forEach(it => { s += _fpPoles(it, P, S); });
  items.forEach(it => { s += _fpAreas(it, S) + _fpForges(it, S); });
  const names = region.items.map(it => it.entry.name).join(', ');
  return `<svg viewBox="${-P} ${-P} ${R + 2 * P} ${R + 2 * P}" class="fp-svg" style="width:${width.toFixed(2)}%" role="img" aria-label="${R} × ${R} region: ${_esc(names)}">${s}</svg>`;
}

function _fpPoles(it, P, S) {
  const dirs = { E: [1, 0], W: [-1, 0], N: [0, -1], S: [0, 1] };
  let s = '';
  it.entry.layout.poles.forEach(([x, y, d, ok]) => {
    const [dx, dy] = dirs[forgeSymDir(d, it.sym)];
    const [tx, ty] = it.at([x, y]);
    const cx = tx + S / 2, cy = ty + S / 2;
    const x1 = cx + dx * (S / 2 + 0.3), y1 = cy + dy * (S / 2 + 0.3);
    const x2 = cx + dx * (P - S / 2 - 0.4), y2 = cy + dy * (P - S / 2 - 0.4);
    const hx = x2 - dx * 1.3, hy = y2 - dy * 1.3, px = -dy * 0.95, py = dx * 0.95;
    const cls = ok ? 'fp-pole' : 'fp-pole waste';
    s += `<path class="${cls}" d="M${x1} ${y1}L${hx} ${hy}"/><path class="${cls} head" d="M${x2} ${y2}L${hx + px} ${hy + py}L${hx - px} ${hy - py}Z"/>`;
  });
  return s;
}

// One copy's areas, coloured by the array each runs, with hover cards.
function _fpAreas(it, S) {
  const arrays = window.RECIPES_DB.forgeArrays.types;
  const entry = it.entry;
  let s = '';
  it.areas.forEach(a => {
    const [tx, ty] = it.at([a.x, a.y]);
    const info = a.slot ? arrays[a.slot.typeId] : null;
    const code = info?.code || '';
    const tier = info ? a.proj / (info.projectionsPerTier || 1) : a.proj;
    // Shared view: the area's full-duty rate, as before. One item per area:
    // what this area makes, since remainder areas run below full.
    const out = !a.slot ? 0 : a.slot.kind === 'rounded'
      ? forgeAreaRate(info, a.proj, window.RECIPES_DB.forgeArrays.rollsPerArea)
      : a.slot.parts.reduce((sum, p) => sum + p.out, 0);
    const label = info ? `${code}${tier}` : `${a.proj}×`;
    // Dashed: fed below its full rate (or, never expected, split between types).
    const loose = a.slot && a.slot.kind !== 'rounded' && (a.slot.fill < 0.995 || a.slot.kind === 'shared');
    const tip = _fpAreaTip(entry, a);
    _fpTips.push(tip);
    s += `<g class="fp-area-g" tabindex="0" data-fp-tip="${_fpTips.length - 1}" aria-label="${_esc(tip.title)}"><rect x="${tx}" y="${ty}" width="${S}" height="${S}" rx="0.35" class="fp-area ${info ? 'fp-' + code : 'fp-idle'}${loose ? ' fp-loose' : ''}"/>
      <text x="${tx + S / 2}" y="${ty + 2.45}" class="fp-area-label">${label}</text>
      ${a.slot ? `<text x="${tx + S / 2}" y="${ty + 4.05}" class="fp-area-rate">${uvRate(out)}</text>` : ''}</g>`;
  });
  return s;
}

function _fpForges(it, S) {
  const mark = it.entry.kind === 'bipolar' ? 'B' : 'F';
  let s = '';
  it.entry.layout.forgeList.forEach(([x, y]) => {
    const [tx, ty] = it.at([x, y]);
    s += `<rect x="${tx + 0.15}" y="${ty + 0.15}" width="${S - 0.3}" height="${S - 0.3}" rx="0.45" class="fp-forge"/>
      <text x="${tx + S / 2}" y="${ty + 3.1}" class="fp-forge-label">${mark}</text>`;
  });
  return s;
}

// Region sizes as text, repeats counted: "65 × 65, 50 × 50 (×2)". null is a
// copy no region holds (a read-only solve skips the region rows).
function _fpRegionText(tiles) {
  const counts = new Map();
  tiles.forEach(t => counts.set(t, (counts.get(t) || 0) + 1));
  return [...counts].sort((a, b) => (b[0] ?? -1) - (a[0] ?? -1))
    .map(([t, n]) => `${t == null ? 'over the regions' : `${t} × ${t}`}${n > 1 ? ` (×${n})` : ''}`).join(', ');
}

// Area hover cards use the Buildings chip card (usage_views.js), wired once
// on the persistent dialog host.
function _fpTipInit(root) {
  if (root.dataset.tipInit) return;
  root.dataset.tipInit = '1';
  const areaOf = e => e.target.closest?.('.fp-area-g[data-fp-tip]');
  const show = (g, pinned) => uvOvTipShow(g, pinned, _fpTips[+g.dataset.fpTip]);
  let lastPointer = '';
  root.addEventListener('pointerdown', e => { lastPointer = e.pointerType; }, true);
  root.addEventListener('pointerover', e => {
    if (e.pointerType === 'touch') return;
    const g = areaOf(e);
    if (g && g !== _ovTipChip) show(g, false);
  });
  root.addEventListener('pointerout', e => {
    if (e.pointerType === 'touch' || _ovTipPinned) return;
    const g = areaOf(e);
    if (g && g === _ovTipChip && !g.contains(e.relatedTarget)) uvOvTipHide();
  });
  root.addEventListener('focusin', e => {
    const g = areaOf(e);
    if (g && g.matches(':focus-visible')) show(g, true);
  });
  root.addEventListener('focusout', e => { if (areaOf(e) && areaOf(e) === _ovTipChip) uvOvTipHide(); });
  root.addEventListener('keydown', e => {
    if (e.key === 'Escape' && _ovTipChip) { uvOvTipHide(); e.stopPropagation(); }
  });
  root.addEventListener('click', e => {
    const g = areaOf(e);
    if (!g || lastPointer !== 'touch') return;
    if (g === _ovTipChip) uvOvTipHide(); else show(g, true);
  });
  document.getElementById('page-forge')?.addEventListener('scroll', () => uvOvTipHide(), { capture: true, passive: true });
}

async function renderForgePlan() {
  const root = document.getElementById('forge-plan');
  if (!root) return;
  const token = ++_fpRenderToken;
  if (typeof uvOvTipHide === 'function') uvOvTipHide();
  _fpTips = [];
  _fpTipInit(root);
  if (!forgeLayoutMode) {
    root.innerHTML = '<div class="empty-state">Turn on Plan forge layouts in Advanced Settings to build the forges from solved layouts.</div>';
    return;
  }
  const plan = _lastForgePlan;
  if (!plan || !plan.layouts.length) {
    root.innerHTML = '<div class="empty-state">This plan makes nothing on Forges of Luminance.</div>';
    return;
  }
  const arrays = window.RECIPES_DB.forgeArrays.types;
  const products = _fpProductsByType();
  const assign = await _fpAssignFor(plan, products);
  if (token !== _fpRenderToken || plan !== _lastForgePlan) return;
  _fpTips = [];
  // Area counts by how cleanly they run, over every copy.
  const kinds = { full: 0, partial: 0, mixed: 0, shared: 0, rounded: 0 };
  assign.byEntry.forEach(copies => copies.forEach(areas => areas.forEach(a => {
    if (!a.slot) return;
    const kind = a.slot.kind === 'mixedPartial' ? 'mixed' : a.slot.kind;
    kinds[kind]++;
  })));
  const loose = [
    kinds.partial ? `${kinds.partial} partial` : '',
    kinds.mixed ? `${kinds.mixed} mixed` : '',
    kinds.shared ? `${kinds.shared} shared` : '',
  ].filter(Boolean).join(' · ');
  const forgesAll = plan.forges.bipolar + plan.forges.single;
  const fullFuel = forgesAll * plan.fuelPerForge;
  const perXiragen = plan.fuel > 1e-9 ? plan.converted / plan.fuel : 0;
  const forgeText = [plan.forges.bipolar ? `${plan.forges.bipolar} Bipolar` : '', plan.forges.single ? `${plan.forges.single} single` : ''].filter(Boolean).join(' + ');
  const stat = (label, value, sub = '') => `<div class="fp-stat"><span>${label}</span><strong class="uv-num">${value}</strong>${sub ? `<em>${sub}</em>` : ''}</div>`;
  const head = `<div class="fp-stats">
    ${stat('Forges', forgeText || '0')}
    ${stat('Xiragen', `${uvRate(plan.fuel)}/min`, plan.wholeFuel
      ? `whole fuel, ${uvRate(plan.fuelPerForge)}/min per forge`
      : fullFuel > 0 ? `${Math.round(plan.fuel / fullFuel * 100)}% of ${uvRate(fullFuel)} at full fuel` : '')}
    ${stat('Converted', `${uvRate(plan.converted)}/min`)}
    ${stat('Per Xiragen', perXiragen.toFixed(2))}
    ${stat('Regions', `${plan.regionsUsed} / ${plan.regions.length}`, _fpRegionText(plan.packed.map(r => r.tiles)))}
    ${kinds.rounded ? '' : stat('Areas', `${kinds.full} full`, loose || 'one item each, no remainder')}
  </div>`;

  const typeRows = Object.entries(plan.byType).filter(([id, t]) => t.used > 1e-6 || products[id]?.length).map(([id, t]) => {
    const list = (products[id] || []).map(p => `<span class="fp-prod">${itemIconHTML(p.itemId, 'uv-ico-s')}${_esc(itemById[p.itemId]?.name || p.itemId)} <b class="uv-num">${uvRate(p.rate)}</b></span>`).join('');
    return `<tr><td><span class="fp-chip fp-${t.code}">${t.code}</span> ${FP_CODE_NAME[t.code] || id}</td>
      <td class="fp-prods">${list || '<span class="uv-muted">—</span>'}</td>
      <td class="uv-num">${uvRate(t.used)}/min</td><td class="uv-num">${uvRate(t.fuel)}/min</td></tr>`;
  }).join('');
  const types = `<table class="fp-table"><thead><tr><th>Array</th><th>Products</th><th>Converted</th><th>Xiragen</th></tr></thead><tbody>${typeRows}</tbody></table>`;

  // One card per region in use, its layouts packed as they would be built.
  const regionCards = plan.packed.map(r => {
    const counts = new Map();
    r.items.forEach(it => counts.set(it.entry, (counts.get(it.entry) || 0) + 1));
    const names = [...counts].map(([e, n]) => `${_esc(e.name)}${n > 1 ? ` ×${n}` : ''}`).join(' + ');
    const forges = r.items.reduce((sum, it) => sum + it.entry.forges, 0);
    return `<section class="fp-card">
      <header class="fp-card-head">
        <strong class="uv-num">${r.tiles} × ${r.tiles}</strong>
        <span class="uv-num">${forges} forge${forges === 1 ? '' : 's'}</span>
        <span class="uv-muted">${names}</span>
      </header>
      <div class="fp-card-body">${_fpRegionDiagram(r, assign, plan)}</div>
    </section>`;
  }).join('');

  const cards = plan.layouts.map(l => {
    const tierRows = l.tiers.map(t => {
      const used = Object.entries(t.used).map(([id, v]) => `<span class="fp-chip fp-${arrays[id].code}">${arrays[id].code}</span> <span class="uv-num">${uvRate(v)}</span>`).join(' ');
      return `<tr><td class="uv-num">${t.proj}</td><td class="uv-num">${t.count} × ${l.copies}</td><td>${used || '<span class="uv-muted">unused</span>'}</td></tr>`;
    }).join('');
    return `<section class="fp-card">
      <header class="fp-card-head">
        <strong>${_esc(l.name)}</strong>
        <span class="uv-num">×${l.copies}</span>
        ${plan.wholeFuel
          ? `<span class="fp-duty uv-num" title="Share of these forges' capacity the plan uses; their Xiragen is paid in full">${Math.round(l.duty * 100)}% used</span>`
          : `<span class="fp-duty uv-num" title="Share of the time this layout's forges are fuelled (PWM)">${Math.round(l.duty * 100)}% duty</span>`}
        <span class="uv-num uv-muted">${uvRate(l.fuel)} Xiragen/min · ${_fpRegionText(l.regionTiles)}</span>
      </header>
      <div class="fp-card-body">
        <table class="fp-table fp-tiers"><thead><tr><th>Projections</th><th>Areas</th><th>Converted per min</th></tr></thead><tbody>${tierRows}</tbody></table>
      </div>
    </section>`;
  }).join('');

  root.innerHTML = `${head}${types}
    <div class="fp-legend">
      <span><i class="fp-L"></i>L-Array</span><span><i class="fp-T"></i>T-Array</span><span><i class="fp-E"></i>E-Array</span>
      <span><i class="fp-idle"></i>Unused area</span>${kinds.rounded ? '' : '<span><i class="fp-loose-key"></i>Partly fed area</span>'}<span><i class="fp-forge-key"></i>Forge (B Bipolar, F single)</span>
    </div>
    <div class="fp-cards">${regionCards}</div>
    <div class="fp-cards">${cards}</div>
    <p class="fp-note">${kinds.rounded
      ? 'Each diagram is one region and the layouts built in it. An area\'s label is its array and tier with its full-duty rate per minute. The solver may split a tier\'s areas between arrays in any proportion; the diagram rounds that to whole areas.'
      : `Each diagram is one region and the layouts built in it. An area's label is its array and tier with what it makes per minute; it runs one array type and is fed at most ${plan.rolls}/min. ${forgePureOn()
        ? 'Areas run one item at full feed wherever they can; what is left takes one partial area per item, and only 100% arrays mix items.'
        : 'Items of one array type may share an area.'}${plan.wholeFuel ? '' : ' Under PWM the duty sets the Xiragen the forges burn, not an area\'s rate, so areas past what the plan needs stand idle.'}${kinds.shared ? ' A shared area splits its time between array types, which a build cannot do: please report this plan.' : ''}`}
      Layouts share a region where they fit together, turned or mirrored if need be, with no area, forge or projection overlapping; regions are drawn to scale.</p>`;
}
