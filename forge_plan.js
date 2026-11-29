/* ═══════════════════════════════════════════════════════════════
   forge_plan.js — the Forge Plan dialog (forge layout mode).

   Reads the plan the solver leaves in _lastForgePlan (solver_pipeline.js,
   _applyForgePlan) and draws it: totals, each array type's products and
   fuel, and one to-scale diagram per layout the plan builds, its areas
   coloured by the array type they run.

   The solver splits a tier's area time freely between L, T and E; a
   diagram shows one copy with whole areas, so that split is rounded to
   whole areas here (largest remainder). Areas the plan leaves unused are
   drawn idle.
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

// Hover card for one area: its array and tier, and the recipes it runs scaled
// to that area, products of one array sharing it by their share of output.
function _fpAreaTip(entry, a, products) {
  const fid = _lastForgePlan.facilities[entry.kind];
  if (!a.type) {
    return { kind: 'forgeArea', fid, title: `Unused area · ${a.proj} projection${a.proj > 1 ? 's' : ''}`, recipes: [] };
  }
  const tier = a.proj / (a.type.projectionsPerTier || 1);
  const list = products[a.typeId] || [];
  const total = list.reduce((s, p) => s + p.rate, 0);
  const recipes = total > 0 && a.items > 0
    ? list.map(p => [p.rid, a.items * (p.rate / total) / p.unit]).filter(([, act]) => act > 1e-9)
    : [];
  return {
    kind: 'forgeArea', fid,
    title: `${FP_CODE_NAME[a.type.code] || a.type.code} T${tier} · ${a.proj} projection${a.proj > 1 ? 's' : ''}`,
    recipes, note: 'Idle at this duty',
  };
}

function _fpDiagram(entry, products) {
  const lat = window.FORGE_LAYOUTS.lattice || { pitch: 9, size: 5, offset: 3, region: 65 };
  const { pitch: P, size: S, offset: O, region: R } = lat;
  const rolls = window.RECIPES_DB.forgeArrays.rollsPerArea;
  const tile = c => O + P * c;
  const dirs = { E: [1, 0], W: [-1, 0], N: [0, -1], S: [0, 1] };
  const areas = _fpAssignAreas(entry);
  let s = `<rect x="0" y="0" width="${R}" height="${R}" class="fp-region"/>`;
  entry.layout.poles.forEach(([x, y, d, ok]) => {
    const [dx, dy] = dirs[d];
    const cx = tile(x) + S / 2, cy = tile(y) + S / 2;
    const x1 = cx + dx * (S / 2 + 0.3), y1 = cy + dy * (S / 2 + 0.3);
    const x2 = cx + dx * (P - S / 2 - 0.4), y2 = cy + dy * (P - S / 2 - 0.4);
    const hx = x2 - dx * 1.3, hy = y2 - dy * 1.3, px = -dy * 0.95, py = dx * 0.95;
    const cls = ok ? 'fp-pole' : 'fp-pole waste';
    s += `<path class="${cls}" d="M${x1} ${y1}L${hx} ${hy}"/><path class="${cls} head" d="M${x2} ${y2}L${hx + px} ${hy + py}L${hx - px} ${hy - py}Z"/>`;
  });
  areas.forEach(a => {
    const tx = tile(a.x), ty = tile(a.y);
    const code = a.type?.code || '';
    const tier = a.type ? a.proj / (a.type.projectionsPerTier || 1) : a.proj;
    const rate = a.type ? forgeAreaRate(a.type, a.proj, rolls) : 0;
    const label = a.type ? `${code}${tier}` : `${a.proj}×`;
    const tip = _fpAreaTip(entry, a, products);
    _fpTips.push(tip);
    s += `<g class="fp-area-g" tabindex="0" data-fp-tip="${_fpTips.length - 1}" aria-label="${_esc(tip.title)}"><rect x="${tx}" y="${ty}" width="${S}" height="${S}" rx="0.35" class="fp-area ${a.type ? 'fp-' + code : 'fp-idle'}"/>
      <text x="${tx + S / 2}" y="${ty + 2.45}" class="fp-area-label">${label}</text>
      ${a.type ? `<text x="${tx + S / 2}" y="${ty + 4.05}" class="fp-area-rate">${uvRate(rate)}</text>` : ''}</g>`;
  });
  const mark = entry.kind === 'bipolar' ? 'B' : 'F';
  entry.layout.forgeList.forEach(([x, y]) => {
    const tx = tile(x), ty = tile(y);
    s += `<rect x="${tx + 0.15}" y="${ty + 0.15}" width="${S - 0.3}" height="${S - 0.3}" rx="0.45" class="fp-forge"/>
      <text x="${tx + S / 2}" y="${ty + 3.1}" class="fp-forge-label">${mark}</text>`;
  });
  return `<svg viewBox="${-P} ${-P} ${R + 2 * P} ${R + 2 * P}" class="fp-svg" role="img" aria-label="${_esc(entry.name)} layout">${s}</svg>`;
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

function renderForgePlan() {
  const root = document.getElementById('forge-plan');
  if (!root) return;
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
    ${stat('Regions', `${uvTrimZeros(plan.regionsUsed.toFixed(2))} / ${plan.regions}`)}
  </div>`;

  const typeRows = Object.entries(plan.byType).filter(([id, t]) => t.used > 1e-6 || products[id]?.length).map(([id, t]) => {
    const list = (products[id] || []).map(p => `<span class="fp-prod">${itemIconHTML(p.itemId, 'uv-ico-s')}${_esc(itemById[p.itemId]?.name || p.itemId)} <b class="uv-num">${uvRate(p.rate)}</b></span>`).join('');
    return `<tr><td><span class="fp-chip fp-${t.code}">${t.code}</span> ${FP_CODE_NAME[t.code] || id}</td>
      <td class="fp-prods">${list || '<span class="uv-muted">—</span>'}</td>
      <td class="uv-num">${uvRate(t.used)}/min</td><td class="uv-num">${uvRate(t.fuel)}/min</td></tr>`;
  }).join('');
  const types = `<table class="fp-table"><thead><tr><th>Array</th><th>Products</th><th>Converted</th><th>Xiragen</th></tr></thead><tbody>${typeRows}</tbody></table>`;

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
        <span class="uv-num uv-muted">${uvRate(l.fuel)} Xiragen/min · ${uvTrimZeros((l.regionShare * l.copies).toFixed(2))} region</span>
      </header>
      <div class="fp-card-body">
        ${_fpDiagram(l, products)}
        <table class="fp-table fp-tiers"><thead><tr><th>Projections</th><th>Areas</th><th>Converted per min</th></tr></thead><tbody>${tierRows}</tbody></table>
      </div>
    </section>`;
  }).join('');

  root.innerHTML = `${head}${types}
    <div class="fp-legend">
      <span><i class="fp-L"></i>L-Array</span><span><i class="fp-T"></i>T-Array</span><span><i class="fp-E"></i>E-Array</span>
      <span><i class="fp-idle"></i>Unused area</span><span><i class="fp-forge-key"></i>Forge (B Bipolar, F single)</span>
    </div>
    <div class="fp-cards">${cards}</div>
    <p class="fp-note">Each diagram is one copy. An area's label is its array and tier with its full-duty rate per minute. The solver may split a tier's areas between arrays in any proportion; the diagram rounds that to whole areas. Region space is the bounding box of each layout, so it never packs two full diagonals into one region.</p>`;
}
