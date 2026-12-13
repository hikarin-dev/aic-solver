/* ═══════════════════════════════════════════════
   OUTPOSTS
   Where a plan's products earn. Each outpost's residents earn stock bills
   into a reserve at a steady rate (assets/price.json "outposts", from
   SettlementBasicDataTable at the top level) up to a cap, and pay them out
   for the goods it lists. The player sells every `outpostSellHours` hours,
   so an outpost pays at most min(rate, reserve cap ÷ that) an hour. The
   outposts buy only from the local depot, which holds `depotItemCap` of each
   item.

   What the outposts don't take is the hoard. With a hoard period of H hours
   (the game stops production 7 days after you log out), each product's
   depot slot holds the goods waiting for the next trip plus the hoard, and
   output past a full slot is lost: the plan fills the outposts first, then
   banks the most value in the depot by the end of the period. The period is
   the longest the depot banks for, not a length to spread production over:
   once every slot can fill sooner, the plan fills them by the shortest period
   that banks as much (outpostHoardKnee), so a longer period changes nothing.
   With the period off, the depot is treated as unlimited past what the
   outposts buy.

   The solver models this in _addOutpostBlock (solver_pipeline.js). The
   summary, the Outposts dialog and its charts all read one ledger,
   outpostLedger, so they agree with each other and with the solve.

   Settings (Outposts dialog, saved and in links), one set per region:
     outpostSellHours  hours between selling trips (sh=)
     outpostHoardHours the hoard period, null when off (hp=, in days; 0 off)
     outpostDepotCaps  per-item depot cap, keyed by region, where changed (dc=)
     outpostTweaks     per outpost, where changed: the operator's bonus %,
                       whether Area Defense is complete, and the products it
                       may not buy (ot=)
   The game's in-dialog "Stock Bill Earning Estimates (hourly avg.)" is the
   base rate × (1 + operator bonus + defense bonus).
═══════════════════════════════════════════════ */
// An operator whose tags match the outpost's earning-speed tag adds 20%
// (SettlementTagTable enhanceMoneyProduceSpeedRate). The Auto-Defense bonus is
// not in the tables; 20% matches the in-game estimates of the two Wuling
// outposts that have Area Defense, against the one that has none.
const OUTPOST_OPERATOR_BONUS = 20;
const OUTPOST_DEFENSE_BONUS = 20;
// Default: sell every minute, so no reserve or depot cap binds until the
// player sets how often they actually sell.
const OUTPOST_SELL_HOURS = 1 / 60;
// The hoard period (Period to maximize). Default: the shortest, an hour, so
// the plan banks value as fast as it can; a longer one (the game stops
// production 7 days after you log out) spreads it over more products.
const OUTPOST_HOARD_HOURS = 1;
const OUTPOST_HOARD_MAX_HOURS = 24 * 3650;
// Advanced Settings → Model outposts (om=0 when off). Off, the solver and the
// summary work as they did before outposts were modelled: every product
// counts at its price and the bill is the fixed outpostCostDefault.
let outpostsOn = true;
// Also Advanced Settings, shared, and only while outposts are modelled:
//   outpostUnique  each outpost buys one product and each product sells to
//                  one outpost at most (ou=1); a plan that can't clear every
//                  outpost that way is unsolvable
let outpostUnique = false;
let outpostSellHours = OUTPOST_SELL_HOURS;
let outpostHoardHours = OUTPOST_HOARD_HOURS;   // null: off
// The shortest period that banks as much as the set one. Once every slot can
// fill sooner than the period, a longer one adds nothing but slower products,
// so the solver plans for this instead (_setHoardPeriod in solver_pipeline.js).
// Set by each solve; null when the set period is already the shortest.
let outpostHoardKnee = null;
function setOutpostHoardKnee(h) { outpostHoardKnee = h > 0 ? h : null; }
// The hoard chart's height (depot value a minute): what the plan for the
// shortest period hoards, set by the solver once a model (_hoardPeakMemo).
let outpostHoardPeak = null;
function setOutpostHoardPeak(v) { outpostHoardPeak = v > 0 ? v : null; }
// The period the plan fills its slots over: the set one, or the knee before it.
function hoardPlanHours(H = outpostHoardHours) {
  return H && outpostHoardKnee && outpostHoardKnee < H ? outpostHoardKnee : H;
}
let outpostDepotCaps = {};   // { regionId: items }
let outpostTweaks = {};      // { outpostId: { bonus?: %, defense?: bool, off?: [itemId] } }

function _outpostRegion(regionId) {
  return (typeof priceProfiles !== 'undefined' ? priceProfiles : []).find(p => p.id === regionId) || null;
}
function clampSellHours(v) {
  const n = parseFloat(v);
  // Whole seconds: a link carries hours to 4 decimals, and 0.0167 h should
  // read back as the 1 min it was, not as a custom 1.002 min.
  return Number.isFinite(n) && n > 0 ? Math.round(Math.min(24 * 30, Math.max(1 / 60, n)) * 3600) / 3600 : OUTPOST_SELL_HOURS;
}
// The hoard period in hours: null (off) for 0 or "off", the default when
// unset, else at least an hour, to the second like the selling interval.
function clampHoardHours(v) {
  if (v === null || v === 0 || v === '0' || v === 'off') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) && n > 0
    // Whole minutes: a link carries days to 4 decimals, and 0.0417 d should
    // read back as the hour it was.
    ? Math.round(Math.min(OUTPOST_HOARD_MAX_HOURS, Math.max(1, n)) * 60) / 60
    : OUTPOST_HOARD_HOURS;
}
// The region's per-item depot cap: the user's, or the game's with every depot
// node upgraded. 0 when neither is known, which means no cap.
function regionDepotCap(regionId = priceProfileId) {
  const own = Number(outpostDepotCaps[regionId]);
  return own > 0 ? own : Number(_outpostRegion(regionId)?.depotItemCap) || 0;
}
// The region's outposts with the settings applied: `earns` is the hourly
// rate into the reserve, `pays` what it can pay an hour at this selling
// interval, `items` the products it may buy (those the player hasn't turned
// off), `listed` every product the game lists for it.
function regionOutposts(regionId = priceProfileId) {
  return (_outpostRegion(regionId)?.outposts || []).map((o, k) => {
    const t = outpostTweaks[o.id] || {};
    const bonus = Number.isFinite(t.bonus) ? t.bonus : OUTPOST_OPERATOR_BONUS;
    const defenseDone = !!o.defense && t.defense !== false;
    const earns = o.earnPerHour * Math.max(0, 1 + (bonus + (defenseDone ? OUTPOST_DEFENSE_BONUS : 0)) / 100);
    const pays = Math.min(earns, o.reserve / outpostSellHours);
    const off = new Set(t.off || []);
    return { ...o, k, bonus, defenseDone, earns, pays, fillHours: earns > 0 ? o.reserve / earns : Infinity,
      listed: o.items, off, items: o.items.filter(id => !off.has(id)) };
  });
}
// What the solver needs (_addOutpostBlock). Per-minute caps: what the depot
// lets the outposts buy of a product each trip (cap ÷ T), and with a hoard
// period, what it can bank of one over the period (cap ÷ H).
function outpostModel() {
  const cap = regionDepotCap();
  const outposts = regionOutposts();
  const H = outpostHoardHours;
  return {
    sellHours: outpostSellHours,
    hoardHours: H,
    depotCap: cap,
    itemCapPerMin: cap > 0 ? cap / (outpostSellHours * 60) : Infinity,
    hoardCapPerMin: cap > 0 && H ? cap / (H * 60) : Infinity,
    outposts: outposts.map(o => ({ k: o.k, id: o.id, name: o.name, paysPerHour: o.pays, items: new Set(o.items) })),
    unique: outpostUnique,
  };
}
function outpostSettingsChanged() {
  return outpostSellHours !== OUTPOST_SELL_HOURS
    || outpostHoardHours !== OUTPOST_HOARD_HOURS
    || Object.keys(outpostDepotCaps).length > 0
    || Object.keys(outpostTweaks).length > 0;
}

/* ── Ledger ───────────────────────────────────────────────────────────── */
// Per-minute rates the summary shows: each target's rate less what power
// batteries burn of it (negative for a battery the plan does not make).
function summaryNetRates() {
  const net = Object.fromEntries(production.map(p => [p.id, Math.max(0, p.rate || 0)]));
  powerBatteries.forEach(pb => { net[pb.matId] = (net[pb.matId] || 0) - pb.rate; });
  return net;
}

// Splits what the priced products can credit between the outposts that list
// them, filling the reserves as far as they go: a small LP, the same choice
// the solver's sale variables make (with One item per outpost, the same lanes
// too, as a small MIP). Without HiGHS yet, a greedy fill by price.
let _allocMemo = { key: '', value: null };
function _allocateOutposts(goods, outposts) {
  const unique = outpostUnique;
  const key = JSON.stringify([unique, goods.map(g => [g.id, g.price, +g.credit.toFixed(6)]),
    outposts.map(o => [o.k, +o.pays.toFixed(4), o.items])]);
  if (_allocMemo.key === key) return _allocMemo.value;
  const sold = new Map();   // `${k}|${itemId}` → per minute
  const lanes = [];
  goods.forEach((g, j) => outposts.forEach(o => { if (o.items.includes(g.id)) lanes.push({ j, o, g }); }));
  let done = false;
  if (lanes.length && typeof isHighsReady === 'function' && isHighsReady()) {
    const constraints = {}, variables = {}, generals = [];
    goods.forEach((g, j) => { constraints[`c${j}`] = { max: g.credit }; });
    outposts.forEach(o => {
      constraints[`o${o.k}`] = { max: o.pays / 60 };
      if (unique) constraints[`n${o.k}`] = { max: 1 };
    });
    lanes.forEach(({ j, o, g }) => {
      const a = `a${o.k}_${j}`;
      variables[a] = { [`c${j}`]: 1, [`o${o.k}`]: g.price, v: g.price };
      if (!unique) return;
      // One item per outpost: one product per outpost, one outpost per product.
      const z = `z${o.k}_${j}`, lane = `l${o.k}_${j}`;
      constraints[lane] = { max: 0 };
      constraints[`u${j}`] = { max: 1 };
      variables[a][lane] = 1;
      variables[z] = { [lane]: -(o.pays / 60) / g.price, [`u${j}`]: 1, [`n${o.k}`]: 1 };
      generals.push(z);
    });
    try {
      const r = solveLP({ optimize: 'v', opType: 'max', constraints, variables, generals });
      if (r?.feasible) {
        lanes.forEach(({ j, o, g }) => {
          const v = Number(r[`a${o.k}_${j}`]) || 0;
          if (v > 1e-9) sold.set(`${o.k}|${g.id}`, v);
        });
        done = true;
      }
    } catch (e) {}
  }
  if (!done) {
    const left = new Map(goods.map(g => [g.id, g.credit]));
    const room = new Map(outposts.map(o => [o.k, o.pays / 60]));
    const owner = new Map();   // with One item per outpost: item → its outpost
    const served = new Set();  // and the outposts that have their product
    // Unique: the biggest outposts choose first, each taking the free product
    // that fills most of it, and only that one.
    const fills = l => Math.min(l.g.price * l.g.credit, l.o.pays / 60);
    const order = unique
      ? [...lanes].sort((a, b) => b.o.pays - a.o.pays || fills(b) - fills(a))
      : [...lanes].sort((a, b) => b.g.price - a.g.price);
    order.forEach(({ o, g }) => {
      if (unique && (owner.has(g.id) || served.has(o.k))) return;
      const v = Math.min(left.get(g.id), room.get(o.k) / g.price);
      if (!(v > 1e-9)) return;
      sold.set(`${o.k}|${g.id}`, v);
      owner.set(g.id, o.k);
      served.add(o.k);
      left.set(g.id, left.get(g.id) - v);
      room.set(o.k, room.get(o.k) - v * g.price);
    });
  }
  _allocMemo = { key, value: sold };
  return sold;
}

// The plan's money, item by item and outpost by outpost.
//   items: id → { price, rate, credit, sold, hoard, lost, excess, valueHr,
//                 room, fillHours }
//     rate      made per minute, after batteries
//     credit    what the outposts can buy: the rate, held to depot cap ÷ T, as
//               they buy only from the depot
//     sold      sold to outposts
//     hoard     banked in the depot: with a hoard period, what its slot can
//               hold over the period next to the goods waiting for a trip,
//               (cap − sold·60T) ÷ 60H; without one, all of rate − sold
//     lost      made past a full slot (hoard period only)
//     excess    = hoard (the name the summary and older callers use)
//     valueHr   what it earns an hour: (sold + hoard) at its price
//     room      the slot left for the hoard, items (Infinity without a cap)
//     fillHours when the hoard fills that room at the rate it comes in
//   outposts: regionOutposts() entries + soldHr and goods (id → per minute)
//   hoardHours (the period set), planHours (what the plan fills its slots
//   over: the period, or the knee before it), hoardHr (value banked an hour
//   while filling), hoardTotal (over the period), fullTotal (banked once
//   every slot the plan feeds is full), fullHours (when the slowest fills)
//   and peakHr (value banked an hour at the start, before any slot is full)
function outpostLedger(netRates = summaryNetRates()) {
  if (!outpostsOn) {
    const fixed = Number(outpostCostDefault) || 0;
    return { items: new Map(), outposts: [], depotCap: 0, capPerMin: Infinity, billHr: fixed, paysHr: fixed,
      hoardHours: null, planHours: null, hoardHr: 0, hoardTotal: 0, lostHr: 0 };
  }
  const outposts = regionOutposts();
  const cap = regionDepotCap();
  const T = outpostSellHours, H = outpostHoardHours, Hp = hoardPlanHours(H);
  const capPerMin = cap > 0 ? cap / (T * 60) : Infinity;
  const goods = production
    .filter(p => priceOf(p.id) > 0 && (netRates[p.id] || 0) >= 5e-4)
    .map(p => ({ id: p.id, price: priceOf(p.id), rate: netRates[p.id], credit: Math.min(netRates[p.id], capPerMin) }));
  const sold = _allocateOutposts(goods, outposts);
  const items = new Map();
  let hoardHr = 0, lostHr = 0, fullTotal = 0, fullHours = 0, peakHr = 0;
  goods.forEach(g => {
    let s = 0;
    outposts.forEach(o => { s += sold.get(`${o.k}|${g.id}`) || 0; });
    if (g.credit - s < g.credit * 2e-5) s = g.credit;   // 6-digit LP values, as below
    const inflow = Math.max(0, g.rate - s);
    const room = cap > 0 ? Math.max(0, cap - s * 60 * T) : Infinity;
    const hoard = Hp && Number.isFinite(room) ? Math.min(inflow, room / (60 * Hp)) : inflow;
    const lost = Math.max(0, inflow - hoard);
    hoardHr += hoard * g.price * 60;
    lostHr += lost * g.price * 60;
    items.set(g.id, {
      price: g.price, rate: g.rate, credit: g.credit, sold: s, hoard, lost, excess: hoard,
      valueHr: g.price * (s + hoard) * 60, room,
      fillHours: inflow > 1e-9 && Number.isFinite(room) ? room / (inflow * 60) : Infinity,
    });
  });
  // A product that brings the depot under 0.1% of its value a minute is a
  // leftover of the plan, not a product it makes (Xiranite at 0.002 / min,
  // a century from full beside products that fill in days): `minor`, and
  // left out of what follows, the chart and its tooltip.
  let depotMin = 0;
  items.forEach(i => { depotMin += Math.max(0, i.rate - i.sold) * i.price; });
  items.forEach(i => {
    const inflow = Math.max(0, i.rate - i.sold);
    i.minor = inflow > 1e-9 && inflow * i.price < depotMin * 1e-3;
  });
  // Left running, every slot the plan feeds fills: all of its room banks, by
  // the time the slowest fills.
  items.forEach(i => {
    const inflow = i.rate - i.sold;
    if (i.minor || !(inflow > 1e-9 && i.room > 0 && Number.isFinite(i.room))) return;
    fullTotal += i.room * i.price;
    fullHours = Math.max(fullHours, i.fillHours);
    peakHr += inflow * i.price * 60;
  });
  const posts = outposts.map(o => {
    const mine = new Map();
    let hr = 0;
    goods.forEach(g => {
      const v = sold.get(`${o.k}|${g.id}`) || 0;
      if (v > 0) { mine.set(g.id, v); hr += v * g.price * 60; }
    });
    // HiGHS reports values to 6 significant digits, so a reserve the LP
    // empties can add up a few hundredths short (41,999.9 of 42,000): that
    // close counts as emptied.
    const soldHr = o.pays - hr < Math.max(0.01, o.pays * 2e-5) ? o.pays : hr;
    return { ...o, goods: mine, soldHr };
  });
  return {
    items, outposts: posts, depotCap: cap, capPerMin,
    billHr: posts.reduce((s, o) => s + o.soldHr, 0),
    paysHr: posts.reduce((s, o) => s + o.pays, 0),
    hoardHours: H, planHours: Hp, hoardHr, lostHr, hoardTotal: Hp ? hoardHr * Hp : 0,
    fullTotal, fullHours, peakHr,
  };
}

// A summary row's bill per hour: what a product earns (sold and hoarded), or
// the price of what batteries burn beyond it.
function summaryRowValueHr(id, net, ledger) {
  if (net > 0) return ledger.items.get(id)?.valueHr ?? priceOf(id) * net * 60;
  return priceOf(id) * net * 60;
}

// Income, the outpost bill and the net, as the summary shows them: income is
// every row's value, the bill is what the outposts take of it, and the net is
// what is banked in the depot (less any batteries bought).
function summaryMoney(netRates = summaryNetRates()) {
  const ledger = outpostLedger(netRates);
  const prodIds = new Set(production.map(p => p.id));
  let incomeHr = 0;
  production.forEach(p => {
    const net = netRates[p.id] || 0;
    if (Math.abs(net) >= 5e-4) incomeHr += summaryRowValueHr(p.id, net, ledger);
  });
  powerBatteries.forEach(pb => {
    if (!prodIds.has(pb.matId) && pb.rate >= 5e-4) incomeHr -= pb.rate * priceOf(pb.matId) * 60;
  });
  return { ledger, incomeHr, billHr: ledger.billHr, paysHr: ledger.paysHr, netHr: incomeHr - ledger.billHr };
}

/* ── Settings ─────────────────────────────────────────────────────────── */
function _outpostSettingChanged() {
  _allocMemo = { key: '', value: null };
  renderOutpostsTab();
  saveState();
  computeSummary();
  if (autoSolveOn()) runSolver(); else runSolver(false, true);
}
function handleOutpostsToggle() {
  outpostsOn = !!document.getElementById('outposts-toggle')?.checked;
  syncOutpostsToggle();
  _outpostSettingChanged();
}
function handleOutpostUniqueToggle() {
  outpostUnique = !!document.getElementById('outpost-unique-toggle')?.checked;
  _outpostSettingChanged();
}
// The Advanced Settings switches, and the Outposts button: all of them apply
// only while outposts are modelled.
function syncOutpostsToggle() {
  const tog = document.getElementById('outposts-toggle');
  if (tog) tog.checked = outpostsOn;
  const btn = document.getElementById('outposts-btn');
  if (btn) btn.hidden = !outpostsOn;
  const opts = document.getElementById('outpost-opts');
  if (opts) opts.hidden = !outpostsOn;
  const uniq = document.getElementById('outpost-unique-toggle');
  if (uniq) uniq.checked = outpostUnique;
}
function setOutpostSellHours(v) {
  outpostSellHours = clampSellHours(v);
  _outpostSettingChanged();
}

// The hoard period: a switch, a number of days (the dialog and the side
// pane), and the charts' handle, which previews a length while dragged and
// settles it on release (commitHoardDrag).
let _opLastHoard = null;   // the period last set, kept while it is off
function setOutpostHoardOn(on) {
  if (!on && outpostHoardHours) _opLastHoard = outpostHoardHours;
  outpostHoardHours = on ? (_opLastHoard || OUTPOST_HOARD_HOURS) : null;
  _outpostSettingChanged();
}
function setOutpostHoardDays(v) {
  const n = parseFloat(v);
  if (!(n > 0)) { renderOutpostsTab(); renderHoardPanel(); return; }
  outpostHoardHours = clampHoardHours(n * 24);
  _outpostSettingChanged();
}
// While the handle is dragged: the period follows it and the plan re-solves
// in place, as a production slider does.
function previewHoardHours(h) {
  const next = clampHoardHours(h);
  if (!next || next === outpostHoardHours) return;
  outpostHoardHours = next;
  refreshHoardCharts();
  if (typeof autoSolveOn === 'function' && autoSolveOn()) _lastInputT = performance.now();
  runSolverThrottled(true, !autoSolveOn());
}
function commitHoardDrag() {
  _allocMemo = { key: '', value: null };
  saveState();
  settleNow();
}

// The selling-interval control: a pill per common interval, and Custom, which
// opens a number in minutes, hours or days. An interval that is not one of
// the pills shows as Custom.
const OUTPOST_SELL_PRESETS = [
  { h: 1 / 60, label: '1 min' }, { h: 8, label: '8 h' }, { h: 12, label: '12 h' },
  { h: 24, label: '1 day' }, { h: 48, label: '2 days' }, { h: 72, label: '3 days' }, { h: 168, label: '1 week' },
];
const OUTPOST_SELL_UNITS = [{ id: 'min', label: 'min', h: 1 / 60 }, { id: 'h', label: 'hours', h: 1 }, { id: 'd', label: 'days', h: 24 }];
let _opSellCustom = false;   // Custom picked, even if its value matches a pill
let _opSellUnit = null;      // the unit picked for Custom; null = by the value
function _opSellPreset(h) {
  return OUTPOST_SELL_PRESETS.find(p => Math.abs(p.h - h) < 1e-9) || null;
}
function _opSellUnitFor(h) {
  if (_opSellUnit) return OUTPOST_SELL_UNITS.find(u => u.id === _opSellUnit);
  if (h < 1) return OUTPOST_SELL_UNITS[0];
  if (h >= 24 && Math.abs(h / 24 - Math.round(h / 24)) < 1e-9) return OUTPOST_SELL_UNITS[2];
  return OUTPOST_SELL_UNITS[1];
}
function pickOutpostSellPreset(h) {
  _opSellCustom = false;
  _opSellUnit = null;
  setOutpostSellHours(h);
}
function openOutpostSellCustom() {
  _opSellCustom = true;
  renderOutpostsTab();
  document.querySelector('#outpost-view .op-sell-num')?.select();
}
function setOutpostSellCustom(v) {
  const n = parseFloat(v);
  if (!(n > 0)) { renderOutpostsTab(); return; }
  _opSellCustom = true;
  setOutpostSellHours(n * _opSellUnitFor(outpostSellHours).h);
}
// Changing the unit keeps the number and reads it in the new unit.
function setOutpostSellUnit(id) {
  const from = _opSellUnitFor(outpostSellHours);
  const to = OUTPOST_SELL_UNITS.find(u => u.id === id);
  if (!to || to === from) return;
  _opSellCustom = true;
  _opSellUnit = id;
  setOutpostSellHours(+(outpostSellHours / from.h).toFixed(4) * to.h);
}
function setRegionDepotCap(v) {
  const n = Math.round(parseFloat(String(v).replace(/,/g, '')));
  const base = Number(_outpostRegion(priceProfileId)?.depotItemCap) || 0;
  if (Number.isFinite(n) && n > 0 && n !== base) outpostDepotCaps[priceProfileId] = n;
  else delete outpostDepotCaps[priceProfileId];
  _outpostSettingChanged();
}
function setOutpostTweak(id, key, value) {
  const t = { ...(outpostTweaks[id] || {}) };
  if (key === 'bonus') {
    const n = parseFloat(value);
    if (Number.isFinite(n) && n !== OUTPOST_OPERATOR_BONUS) t.bonus = Math.max(-100, Math.min(500, n));
    else delete t.bonus;
  } else if (key === 'defense') {
    if (value) delete t.defense; else t.defense = false;
  }
  if (Object.keys(t).length) outpostTweaks[id] = t; else delete outpostTweaks[id];
  _outpostSettingChanged();
}
// Whether an outpost may buy a product it lists: off, the solver and the
// ledger leave it out of that outpost, as if the game didn't list it there.
function setOutpostItemOn(id, itemId, on) {
  const t = { ...(outpostTweaks[id] || {}) };
  const off = new Set(t.off || []);
  if (on) off.delete(itemId); else off.add(itemId);
  if (off.size) t.off = [...off].sort(); else delete t.off;
  if (Object.keys(t).length) outpostTweaks[id] = t; else delete outpostTweaks[id];
  _outpostSettingChanged();
}
// The card's header box: every product it lists on, or every one off.
function setOutpostAllItems(id, on) {
  const t = { ...(outpostTweaks[id] || {}) };
  const listed = (_outpostRegion(priceProfileId)?.outposts || []).find(o => o.id === id)?.items || [];
  if (on || !listed.length) delete t.off; else t.off = [...listed].sort();
  if (Object.keys(t).length) outpostTweaks[id] = t; else delete outpostTweaks[id];
  _outpostSettingChanged();
}
function resetOutpostSettings() {
  outpostSellHours = OUTPOST_SELL_HOURS;
  outpostHoardHours = OUTPOST_HOARD_HOURS;
  _opSellCustom = false;
  _opSellUnit = null;
  outpostDepotCaps = {};
  outpostTweaks = {};
  _outpostSettingChanged();
}

// Persistence. The settings are a region's outpost profile: each region keeps
// its own in its side pane (captureRegionPanels), and the live one is the
// active region's. Model outposts is shared, like the other Advanced
// Settings. Links carry only what differs from the defaults; outpost ids
// drop their "stm_" prefix there.
function outpostStateForSave() {
  return JSON.parse(JSON.stringify({ sellHours: outpostSellHours, hoardHours: outpostHoardHours, depotCaps: outpostDepotCaps, tweaks: outpostTweaks }));
}
function applyOutpostState(s) {
  _opSellCustom = false;
  _opSellUnit = null;
  outpostSellHours = clampSellHours(s?.sellHours);
  // Saved before the hoard period existed (undefined): the default, an hour.
  outpostHoardHours = clampHoardHours(s?.hoardHours);
  outpostDepotCaps = {};
  Object.entries(s?.depotCaps || {}).forEach(([id, n]) => { if (Number(n) > 0) outpostDepotCaps[id] = Number(n); });
  outpostTweaks = {};
  Object.entries(s?.tweaks || {}).forEach(([id, t]) => {
    if (!t || typeof t !== 'object') return;
    const c = {};
    if (Number.isFinite(t.bonus)) c.bonus = t.bonus;
    if (t.defense === false) c.defense = false;
    if (Array.isArray(t.off) && t.off.length) c.off = t.off.filter(x => typeof x === 'string');
    if (Object.keys(c).length) outpostTweaks[id] = c;
  });
  _allocMemo = { key: '', value: null };
}
// The shared switches (om, ou), for saved state and links. The retired
// Minimum viable plan (mv=, outpostMargin) is ignored where old ones have it.
function outpostOptionsForSave() {
  return { outpostsOn, outpostUnique };
}
function applyOutpostOptions(s) {
  outpostsOn = s?.outpostsOn !== false;
  outpostUnique = !!s?.outpostUnique;
  _allocMemo = { key: '', value: null };
}
function encodeOutpostParams(parts) {
  if (!outpostsOn) parts.push('om=0');
  if (outpostUnique) parts.push('ou=1');
  if (outpostSellHours !== OUTPOST_SELL_HOURS) parts.push('sh=' + +outpostSellHours.toFixed(4));
  // In days; 0 is off.
  if (outpostHoardHours !== OUTPOST_HOARD_HOURS) parts.push('hp=' + (outpostHoardHours ? +(outpostHoardHours / 24).toFixed(4) : 0));
  const dc = Object.entries(outpostDepotCaps).map(([id, n]) => `${id}:${n}`);
  if (dc.length) parts.push('dc=' + dc.join(','));
  // outpost:bonus:0 where Area Defense isn't done:products turned off, as
  // ids without their "item_" prefix joined by "." (trailing empties dropped).
  const ot = Object.entries(outpostTweaks).map(([id, t]) =>
    [id.replace(/^stm_/, ''), Number.isFinite(t.bonus) ? t.bonus : '', t.defense === false ? 0 : '',
      (t.off || []).map(x => x.replace(/^item_/, '')).join('.')].join(':').replace(/:+$/, ''));
  if (ot.length) parts.push('ot=' + ot.join(','));
}
// A link's outpost profile: one without these keys describes the defaults.
function decodeOutpostParams(map) {
  const depotCaps = {}, tweaks = {};
  (map.dc || '').split(',').filter(Boolean).forEach(seg => {
    const [id, n] = seg.split(':');
    if (id && Number(n) > 0) depotCaps[id] = Number(n);
  });
  (map.ot || '').split(',').filter(Boolean).forEach(seg => {
    const [id, bonus, def, off] = seg.split(':');
    if (!id) return;
    const t = {};
    if (bonus !== undefined && bonus !== '' && Number.isFinite(parseFloat(bonus))) t.bonus = parseFloat(bonus);
    if (def === '0') t.defense = false;
    if (off) t.off = off.split('.').filter(Boolean).map(x => x.startsWith('item_') ? x : 'item_' + x);
    if (Object.keys(t).length) tweaks[id.startsWith('stm_') ? id : 'stm_' + id] = t;
  });
  const hp = map.hp == null ? undefined : parseFloat(map.hp) > 0 ? parseFloat(map.hp) * 24 : null;
  return { sellHours: map.sh, hoardHours: hp, depotCaps, tweaks };
}

/* ── Dialog ───────────────────────────────────────────────────────────── */
function _opHours(h) {
  if (!Number.isFinite(h)) return '—';
  if (h < 1) return `${+(h * 60).toFixed(1)} min`;
  if (h < 48) return `${+h.toFixed(1)} h`;
  return `${+(h / 24).toFixed(1)} days`;
}
// The exact time, to the second: "7 d 15 h 20 min 12 s".
function _opExact(h) {
  let s = Math.round(h * 3600);
  const parts = [[86400, 'd'], [3600, 'h'], [60, 'min'], [1, 's']].map(([n, u]) => {
    const v = Math.floor(s / n);
    s -= v * n;
    return v ? `${v} ${u}` : '';
  }).filter(Boolean);
  return parts.join(' ') || '0 s';
}
// A rounded time, with the exact one in a tooltip when rounding hid any of it.
function _opTime(h) {
  if (!Number.isFinite(h)) return '—';
  const shown = _opHours(h);
  const exactH = Math.round(h * 3600) / 3600;
  const back = parseFloat(shown) * (shown.endsWith('min') ? 1 / 60 : shown.endsWith('days') ? 24 : 1);
  if (Math.abs(back - exactH) < 0.5 / 3600) return shown;
  return `<span class="op-time" title="${_opExact(h)}">${shown}</span>`;
}
function _opCompact(n) {
  const a = Math.abs(n);
  if (a >= 1e6) return `${+(n / 1e6).toFixed(a >= 1e7 ? 0 : 2)}M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(a >= 1e5 ? 0 : 1)}K`;
  return Math.round(n).toLocaleString('en');
}

function refreshOutpostsIfOpen() {
  if (document.getElementById('page-outposts')?.classList.contains('open')) renderOutpostsTab();
}

function renderOutpostsTab() {
  const el = document.getElementById('outpost-view');
  if (!el) return;
  renderRegionToggles();
  const reset = document.getElementById('outpost-reset-btn');
  if (reset) reset.disabled = !outpostSettingsChanged();
  const { ledger, incomeHr, billHr, paysHr, netHr } = summaryMoney();
  const region = _outpostRegion(priceProfileId);
  const baseCap = Number(region?.depotItemCap) || 0;
  const cap = regionDepotCap();
  const shortHr = Math.max(0, paysHr - billHr);

  const T = outpostSellHours;
  const preset = _opSellCustom ? null : _opSellPreset(T);
  const unit = _opSellUnitFor(T);
  // The longest interval at which every reserve is emptied before it fills.
  const firstFull = ledger.outposts.reduce((m, o) => Math.min(m, o.fillHours), Infinity);
  const fillNote = Number.isFinite(firstFull)
    ? (T > firstFull + 1e-9
      ? `<em class="op-warn">A reserve is full after ${_opTime(firstFull)}: selling less often loses stock bills.</em>`
      : `<em>Reserves keep earning up to ${_opTime(firstFull)} between trips.</em>`)
    : '';
  const sell = `<div class="op-sell">
    <span class="op-sell-label" id="op-sell-label">Sell every</span>
    <div class="region-toggle op-seg" role="group" aria-labelledby="op-sell-label">
      ${OUTPOST_SELL_PRESETS.map(p => `<button type="button" class="region-pill${preset === p ? ' active' : ''}"
        aria-pressed="${preset === p}" onclick="pickOutpostSellPreset(${p.h})">${p.label}</button>`).join('')}
      <button type="button" class="region-pill${preset ? '' : ' active'}" aria-pressed="${!preset}"
        onclick="openOutpostSellCustom()">Custom</button>
    </div>
    ${preset ? '' : `<span class="op-sell-custom">
      <input type="number" class="num-input op-sell-num" min="0" step="any" aria-label="Sell every"
        value="${+(T / unit.h).toFixed(4)}" onchange="setOutpostSellCustom(this.value)"
        onkeydown="if (event.key === 'Enter') this.blur()">
      <span class="region-toggle op-seg op-unit" role="group" aria-label="Unit">
        ${OUTPOST_SELL_UNITS.map(u => `<button type="button" class="region-pill${u === unit ? ' active' : ''}"
          aria-pressed="${u === unit}" onclick="setOutpostSellUnit('${u.id}')">${u.label}</button>`).join('')}
      </span></span>`}
    ${fillNote}
  </div>`;

  const H = outpostHoardHours;
  const hoard = `<div class="op-field op-hoard-set">
    <span title="The stretch of time the plan banks the most it can over, from what the outposts don't buy. The game stops production 7 days after you log out. Each product's slot holds the depot cap, so output past a full slot is lost: a longer period spreads the plan over more products, each made more slowly, until every slot can fill: past that, the plan fills them as soon as it can and a longer period changes nothing. Depot value counts everything banked once every slot the plan feeds is full, past the period too.">Period to maximize</span>
    <span class="tog-wrap"><input type="checkbox" class="tog-cb" aria-label="Period to maximize" ${H ? 'checked' : ''}
      onchange="setOutpostHoardOn(this.checked)"><span class="tog-track"></span></span>
    ${H ? `<input type="number" class="num-input op-hoard-num" min="0" step="any" aria-label="Period to maximize, in days"
        value="${_opDays(H)}" onchange="setOutpostHoardDays(this.value)" onkeydown="if (event.key === 'Enter') this.blur()">
      <em>days<span class="op-hoard-ceil">${_hoardCeilText()}</span></em>`
      : '<em>Off: the depot keeps everything the outposts don\'t buy, without limit</em>'}
  </div>`;

  const settings = `<div class="op-settings">
    ${sell}
    <label class="op-field"><span>Depot cap per item</span>
      <input type="text" inputmode="numeric" class="num-input op-cap" value="${cap ? cap.toLocaleString('en') : ''}" placeholder="No cap"
        onchange="setRegionDepotCap(this.value)" onkeydown="if (event.key === 'Enter') this.blur()">
      ${baseCap && cap !== baseCap ? `<em>game: ${baseCap.toLocaleString('en')}</em>` : ''}</label>
    ${hoard}
  </div>`;

  const stats = `<div class="fp-stats">
    <div class="fp-stat"><span>Outposts pay</span><strong>${fmt(paysHr)}</strong><em>stock bills / hr</em></div>
    <div class="fp-stat"><span>Sold to them</span><strong class="${shortHr > 1 ? 'op-warn' : ''}">${fmt(billHr)}</strong>
      <em>${shortHr > 1 ? `${fmt(shortHr)} / hr left in reserves` : 'every reserve emptied'}</em></div>
    ${H && ledger.fullHours > 0
      // The plan aims at the period, but the slots it feeds keep filling past
      // it: the stat is everything banked once they are all full, and the
      // average rate over the time that takes.
      ? `<div class="fp-stat"><span>Depot value</span><strong>${_hoardCompact(ledger.fullTotal)}</strong>
          <em>stock bills banked once every slot fills, in ${_opHours(ledger.fullHours)}: peak ${fmt(ledger.peakHr)} / hr, average ${fmt(ledger.fullTotal / ledger.fullHours)} / hr${ledger.lostHr > 1
            ? `, <span class="op-warn">${fmt(ledger.lostHr)} / hr lost to full slots</span>` : ''}</em></div>`
      : H
      ? `<div class="fp-stat"><span>Depot value</span><strong>${_hoardCompact(ledger.hoardTotal)}</strong>
          <em>stock bills banked in ${_opHours(ledger.planHours)}${ledger.planHours < H ? ', every slot full' : ''} (${fmt(ledger.hoardHr)} / hr)${ledger.lostHr > 1
            ? `, <span class="op-warn">${fmt(ledger.lostHr)} / hr lost to full slots</span>` : ''}</em></div>`
      : `<div class="fp-stat"><span>Excess stock</span><strong>${fmt(netHr)}</strong><em>value / hr not sold to outposts</em></div>`}
    <div class="fp-stat"><span>Outposts can buy</span><strong>${Number.isFinite(ledger.capPerMin) && ledger.capPerMin < 1e6 ? _fmtRate(ledger.capPerMin) : 'any'}</strong>
      <em>${cap ? `of each product / min: the depot holds ${cap.toLocaleString('en')} a trip` : 'no depot cap'}</em></div>
  </div>`;

  const cards = ledger.outposts.length ? `<div class="fp-cards op-cards">${ledger.outposts.map(o => {
    const share = o.pays > 0 ? Math.min(1, o.soldHr / o.pays) : 0;
    const goods = o.listed.filter(id => itemById[id]).sort((a, b) => priceOf(b) - priceOf(a) || itemById[a].name.localeCompare(itemById[b].name));
    return `<article class="fp-card op-card">
      <header class="fp-card-head"><strong>${_esc(o.name)}</strong><span>Lv ${o.level}</span></header>
      <div class="fp-card-body">
        <div class="op-knobs">
          <label class="op-field"><span>Operator bonus</span>
            <input type="number" class="num-input op-bonus" step="5" value="${o.bonus}"
              onchange="setOutpostTweak('${o.id}','bonus',this.value)" onkeydown="if (event.key === 'Enter') this.blur()"><em>%</em></label>
          ${o.defense
            ? `<label class="op-field op-toggle"><span>Area Defense done</span>
                <span class="tog-wrap"><input type="checkbox" class="tog-cb" ${o.defenseDone ? 'checked' : ''}
                  onchange="setOutpostTweak('${o.id}','defense',this.checked)"><span class="tog-track"></span></span>
                <em>+${OUTPOST_DEFENSE_BONUS}%</em></label>`
            : '<span class="op-field op-none">No Area Defense here</span>'}
        </div>
        <dl class="op-facts">
          <div><dt>Earns</dt><dd>${fmt(o.earns)} / hr <small>base ${fmt(o.earnPerHour)}</small></dd></div>
          <div><dt>Reserve</dt><dd>${_opCompact(o.reserve)} <small>full after ${_opTime(o.fillHours)}</small></dd></div>
          <div><dt>Per trip</dt><dd>${fmt(o.pays * outpostSellHours)}${o.pays < o.earns - 1e-6 ? ' <small class="op-warn">reserve caps it</small>' : ''}</dd></div>
        </dl>
        <div class="op-fill" role="img" aria-label="${fmt(o.soldHr)} of ${fmt(o.pays)} stock bills per hour sold">
          <div class="op-fill-bar"><i style="width:${(share * 100).toFixed(1)}%"></i></div>
          <span>${fmt(o.soldHr)} <small>of ${fmt(o.pays)} / hr</small></span>
        </div>
        ${(() => {
          // Ticked when it buys everything, blank when nothing, mixed between
          // (set as `indeterminate` once the dialog is drawn; a click on it
          // ticks them all).
          const nOn = goods.filter(id => !o.off.has(id)).length;
          return `<div class="op-goods-head"><label title="Tick or untick every product this outpost buys">
            <input type="checkbox" class="op-good-cb" ${nOn === goods.length ? 'checked' : ''} ${nOn && nOn < goods.length ? 'data-mixed' : ''}
              aria-label="${_esc(o.name)}: buys every product" onchange="setOutpostAllItems('${o.id}',this.checked)">
            <span>Buys</span></label><em>${nOn} of ${goods.length}</em></div>`;
        })()}
        <ul class="op-goods">${goods.map(id => {
          const v = o.goods.get(id), off = o.off.has(id);
          const name = _esc(itemById[id].name);
          return `<li class="${off ? 'off' : v ? 'on' : ''}"><label title="${off ? `${name} isn't sold here: tick to let this outpost buy it` : `Untick so this outpost doesn't buy ${name}`}">
            <input type="checkbox" class="op-good-cb" ${off ? '' : 'checked'} aria-label="${o.name ? _esc(o.name) + ' buys ' : ''}${name}"
              onchange="setOutpostItemOn('${o.id}','${id}',this.checked)">
            ${itemIconHTML(itemById[id])}<span>${name}</span>
            <b>${off ? 'off' : v ? `${_fmtRate(v)}/min` : priceOf(id)}</b></label></li>`;
        }).join('')}</ul>
      </div>
    </article>`;
  }).join('')}</div>` : '<div class="empty-state">This region has no outposts in the game data</div>';

  const rows = [...ledger.items.entries()];
  const rate = v => v > 1e-9 ? _fmtRate(v) : '—';
  const table = rows.length ? `<table class="fp-table op-table">
    <thead><tr><th>Product</th><th class="op-num">Made / min</th><th class="op-num">To outposts</th>
      ${H ? '<th class="op-num">To depot</th><th class="op-num">Lost</th><th class="op-num">Slot full after</th>'
        : '<th class="op-num">Excess</th>'}</tr></thead>
    <tbody>${rows.map(([id, i]) => `<tr><td><span class="fp-prod">${itemIconHTML(itemById[id])}${_esc(itemById[id]?.name || id)}</span></td>
        <td class="op-num">${_fmtRate(i.rate)}</td>
        <td class="op-num">${rate(i.sold)}</td>
        <td class="op-num">${rate(i.hoard)}</td>
        ${H ? `<td class="op-num${i.lost > 1e-9 ? ' op-warn' : ''}">${rate(i.lost)}</td>
          <td class="op-num">${Number.isFinite(i.fillHours) ? _opTime(i.fillHours) : '—'}</td>` : ''}</tr>`).join('')}</tbody></table>` : '';

  el.innerHTML = `${settings}${stats}
    ${H ? `<section class="op-section"><h3 class="op-h">Depot value</h3>
      <div id="hoard-chart" class="op-chart hoard-chart" data-variant="full"></div></section>` : ''}
    <section class="op-section"><h3 class="op-h">Over time</h3><div id="outpost-chart" class="op-chart"></div></section>
    ${table ? `<section class="op-section"><h3 class="op-h">Depot</h3>${table}</section>` : ''}
    <section class="op-section"><h3 class="op-h">Outposts</h3>${cards}</section>
    <p class="fp-note">Earns is the game's hourly estimate: the base rate plus the operator's bonus and the Area Defense
      bonus. Selling every ${_opHours(outpostSellHours)}, an outpost pays what its reserve gathered since the last trip,
      and buys only what the depot holds: at most its cap of each product a trip. The solver sells to the
      outposts first; ${H
        ? `the rest goes to the depot, where each product's slot also holds the goods waiting for the next
      trip. Over ${_opHours(H)} the plan banks the most value it can; output past a full slot is lost.`
        : 'the rest is excess, kept past the depot and counted at its price.'}</p>`;
  el.querySelectorAll('.op-goods-head input[data-mixed]').forEach(cb => { cb.indeterminate = true; });
  renderOutpostChart(ledger);
  if (H) drawHoardChart(document.getElementById('hoard-chart'), ledger);
}

/* ── Chart: depot stock and outpost reserves over a few selling trips ─── */
// Categorical slots (dataviz reference palette, dark steps; validated on the
// dialog surface). A product keeps its slot from its place among the priced
// targets, an outpost from its place in the region, so a series never
// changes colour as others come and go.
const OP_SERIES = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const OP_SERIES_OTHER = '#71717a';
let _opChartObserver = null;
let _opChartData = null;

// Simulates the depot and the reserves from just after a selling trip, with
// both empty: output and reserves grow between trips (each held to its cap),
// and each trip sells what the ledger plans, as far as stock and reserves go.
function simulateOutposts(ledger) {
  const T = outpostSellHours;
  const trips = Math.max(4, Math.min(48, Math.ceil(24 / T)));
  const H = trips * T;
  const per = Math.max(4, Math.floor(480 / trips));
  const cap = ledger.depotCap > 0 ? ledger.depotCap : Infinity;
  const goods = [...ledger.items.entries()].map(([id, i]) => ({ id, price: i.price, perHr: i.rate * 60 }));
  const stock = new Map(goods.map(g => [g.id, 0]));
  const reserve = new Map(ledger.outposts.map(o => [o.k, 0]));
  const t = [], depot = new Map(goods.map(g => [g.id, []])), res = new Map(ledger.outposts.map(o => [o.k, []]));
  const sample = time => {
    t.push(time);
    goods.forEach(g => depot.get(g.id).push(stock.get(g.id)));
    ledger.outposts.forEach(o => res.get(o.k).push(reserve.get(o.k)));
  };
  sample(0);
  for (let n = 0; n < trips; n++) {
    for (let s = 1; s <= per; s++) {
      const dt = T / per;
      goods.forEach(g => stock.set(g.id, Math.min(cap, stock.get(g.id) + g.perHr * dt)));
      ledger.outposts.forEach(o => reserve.set(o.k, Math.min(o.reserve, reserve.get(o.k) + o.earns * dt)));
      sample((n * per + s) * dt);
    }
    // The trip: the stock and reserves just before it, then just after.
    ledger.outposts.forEach(o => o.goods.forEach((perMin, id) => {
      const g = goods.find(x => x.id === id);
      if (!g) return;
      const give = Math.min(perMin * 60 * T, stock.get(id), reserve.get(o.k) / g.price);
      stock.set(id, stock.get(id) - give);
      reserve.set(o.k, reserve.get(o.k) - give * g.price);
    }));
    sample((n + 1) * T);
  }
  return { t, H, T, trips, cap, goods, depot, res };
}

function renderOutpostChart(ledger) {
  const host = document.getElementById('outpost-chart');
  if (!host) return;
  if (!ledger.items.size && !ledger.outposts.length) {
    host.innerHTML = '<div class="empty-state">Nothing sells yet</div>';
    return;
  }
  const sim = simulateOutposts(ledger);
  const pricedTargets = production.filter(p => priceOf(p.id) > 0).map(p => p.id);
  const itemColor = id => OP_SERIES[pricedTargets.indexOf(id)] || OP_SERIES_OTHER;
  const depotSeries = sim.goods.map(g => ({ key: g.id, name: itemById[g.id]?.name || g.id, color: itemColor(g.id), ys: sim.depot.get(g.id), unit: 'items' }));
  const resSeries = ledger.outposts.map(o => ({ key: o.k, name: o.name, color: OP_SERIES[o.k] || OP_SERIES_OTHER, ys: sim.res.get(o.k), unit: 'bills' }));
  _opChartData = { sim, panels: [
    { title: 'Depot stock', sub: Number.isFinite(sim.cap) ? `items, cap ${sim.cap.toLocaleString('en')} each` : 'items', series: depotSeries, cap: sim.cap },
    { title: 'Outpost reserves', sub: 'stock bills waiting to be paid out', series: resSeries, cap: null },
  ] };
  host.innerHTML = `<div class="op-chart-panels"></div><div class="op-tip" hidden></div>`;
  drawOutpostChart();
  if (!_opChartObserver && typeof ResizeObserver !== 'undefined') {
    let w = 0;
    _opChartObserver = new ResizeObserver(entries => {
      const nw = Math.round(entries[0].contentRect.width);
      if (nw && nw !== w) { w = nw; drawOutpostChart(); }
    });
  }
  _opChartObserver?.disconnect();
  _opChartObserver?.observe(host);
}

function _opTicks(max, count = 4) {
  if (!(max > 0)) return [0];
  const raw = max / count, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) || raw;
  // Up to the first tick at or above the top, so nothing runs off the plot.
  const out = [0];
  while (out[out.length - 1] < max - step * 1e-9) out.push(out[out.length - 1] + step);
  return out;
}

function drawOutpostChart() {
  const host = document.getElementById('outpost-chart');
  const wrap = host?.querySelector('.op-chart-panels');
  if (!wrap || !_opChartData) return;
  const { sim, panels } = _opChartData;
  const W = Math.max(320, Math.round(host.clientWidth || 640));
  const M = { l: 52, r: 14, t: 10, b: 24 }, PH = 150;
  const x = time => M.l + (time / sim.H) * (W - M.l - M.r);
  const inHours = sim.H >= 2;
  const span = inHours ? sim.H : sim.H * 60;
  const xTicks = _opTicks(span, Math.max(3, Math.floor((W - M.l - M.r) / 90))).filter(v => v <= span + 1e-9);
  const tripLines = sim.trips <= 24;
  wrap.innerHTML = panels.map((p, pi) => {
    const max = Math.max(1, ...p.series.flatMap(s => s.ys), Number.isFinite(p.cap) ? p.cap : 0);
    const yTicks = _opTicks(max);
    const top = yTicks[yTicks.length - 1] || max;
    const y = v => M.t + (1 - v / top) * PH;
    const legend = p.series.length > 1
      ? `<div class="fp-legend op-legend">${p.series.map(s => `<span><i style="background:${s.color}"></i>${_esc(s.name)}</span>`).join('')}</div>` : '';
    const grid = yTicks.map(v => `<line class="op-grid" x1="${M.l}" x2="${W - M.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text class="op-axis" x="${M.l - 6}" y="${y(v) + 3}" text-anchor="end">${_opCompact(v)}</text>`).join('');
    const xs = xTicks.map(v => {
      const px = x(inHours ? v : v / 60);
      return `<text class="op-axis" x="${px}" y="${M.t + PH + 16}" text-anchor="middle">${+v.toFixed(2)}${inHours ? 'h' : 'm'}</text>`;
    }).join('');
    const trips = tripLines ? Array.from({ length: sim.trips }, (_, n) => {
      const px = x((n + 1) * sim.T);
      return `<line class="op-trip" x1="${px}" x2="${px}" y1="${M.t}" y2="${M.t + PH}"/>`
        + (pi === 0 && sim.trips <= 12 ? `<text class="op-trip-label" x="${px - 3}" y="${M.t + 9}" text-anchor="end">sell</text>` : '');
    }).join('') : '';
    const capLine = Number.isFinite(p.cap) && p.cap > 0
      ? `<line class="op-cap" x1="${M.l}" x2="${W - M.r}" y1="${y(p.cap)}" y2="${y(p.cap)}"/>
         <text class="op-axis op-cap-label" x="${M.l + 4}" y="${y(p.cap) - 4}">depot cap</text>` : '';
    const lines = p.series.map(s => `<polyline class="op-line" style="stroke:${s.color}" points="${
      s.ys.map((v, i) => `${x(sim.t[i]).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"/>`).join('');
    return `<figure class="op-panel" data-panel="${pi}">
      <figcaption><strong>${p.title}</strong><span>${p.sub}</span></figcaption>${legend}
      <svg class="op-svg" width="${W}" height="${M.t + PH + M.b}" viewBox="0 0 ${W} ${M.t + PH + M.b}" role="img"
        aria-label="${p.title} over ${sim.trips} selling trips, every ${_opHours(sim.T)}">
        ${grid}${trips}${capLine}${lines}
        <line class="op-cross" x1="0" x2="0" y1="${M.t}" y2="${M.t + PH}" hidden/>
        ${xs}
        <rect class="op-hit" x="${M.l}" y="${M.t}" width="${W - M.l - M.r}" height="${PH}"/>
      </svg></figure>`;
  }).join('');
  wrap.dataset.w = W;
  const tip = host.querySelector('.op-tip');
  const hide = () => { tip.hidden = true; wrap.querySelectorAll('.op-cross').forEach(c => c.setAttribute('hidden', '')); };
  wrap.querySelectorAll('.op-hit').forEach(hit => {
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('pointermove', e => {
      const svg = hit.ownerSVGElement, box = svg.getBoundingClientRect();
      const px = Math.max(M.l, Math.min(W - M.r, e.clientX - box.left));
      const time = ((px - M.l) / (W - M.l - M.r)) * sim.H;
      let i = 0;
      while (i < sim.t.length - 1 && sim.t[i + 1] <= time) i++;
      if (i < sim.t.length - 1 && sim.t[i + 1] - time < time - sim.t[i]) i++;
      wrap.querySelectorAll('.op-cross').forEach(c => {
        c.removeAttribute('hidden'); c.setAttribute('x1', x(sim.t[i])); c.setAttribute('x2', x(sim.t[i]));
      });
      const p = panels[+svg.closest('.op-panel').dataset.panel];
      const when = inHours ? `${+sim.t[i].toFixed(2)} h` : `${+(sim.t[i] * 60).toFixed(1)} min`;
      tip.innerHTML = `<b>${when}</b>${[...p.series].sort((a, b) => b.ys[i] - a.ys[i]).map(s =>
        `<span><i style="background:${s.color}"></i>${_esc(s.name)}<em>${Math.round(s.ys[i]).toLocaleString('en')}</em></span>`).join('')}`;
      tip.hidden = false;
      const hb = host.getBoundingClientRect();
      const left = e.clientX - hb.left + 14, tw = tip.offsetWidth;
      tip.style.left = `${Math.min(left, hb.width - tw - 4)}px`;
      tip.style.top = `${e.clientY - hb.top + 12}px`;
    });
  });
}

/* ── Hoard: what the depot banks over the hoard period ─────────────────── */
// Each product the outposts don't fully take is a band: its height the value
// it adds to the depot a minute (bills/min), ending when its slot is full.
// Bands stack longest-lasting at the bottom, so the top outline is the
// depot's value a minute, stepping down as slots fill. The area left of the
// handle (the hoard period) is the hoard; dragging the handle sets the period
// and re-solves in place. The dialog draws it in full; the side pane
// ("Hoard" panel) draws only the outline.
function _opDays(h) { return +(h / 24).toFixed(2); }
// A hoard total to three figures: 18.9M, 4.32M, 512K.
function _hoardCompact(n) {
  const a = Math.abs(n);
  if (a >= 1e6) return `${+(n / 1e6).toFixed(a >= 1e8 ? 0 : a >= 1e7 ? 1 : 2)}M`;
  return _opCompact(n);
}
// Beside the period, once it is past the knee: when every slot fills.
function _hoardCeilText() {
  const Hp = hoardPlanHours();
  return Hp && Hp < outpostHoardHours ? ` · every slot fills by day ${(Hp / 24).toFixed(1)}: a longer period banks no more` : '';
}
function hoardBands(ledger) {
  const priced = production.filter(p => priceOf(p.id) > 0).map(p => p.id);
  const bands = [];
  ledger.items.forEach((i, id) => {
    const inflow = Math.max(0, i.rate - i.sold);
    if (!(inflow > 1e-9) || i.minor) return;   // leftovers: see outpostLedger
    // wait: the goods in the slot waiting for the next trip, beside the hoard.
    bands.push({ id, name: itemById[id]?.name || id, color: OP_SERIES[priced.indexOf(id)] || OP_SERIES_OTHER,
      v: inflow * i.price, q: inflow, price: i.price, room: i.room, end: i.fillHours,
      wait: i.sold * 60 * outpostSellHours });
  });
  // Stacked from the bottom, the last to fill lowest: `base` is where each
  // band starts, in depot value a minute.
  bands.sort((a, b) => (b.end - a.end) || (b.v - a.v));
  let base = 0;
  bands.forEach(b => { b.base = base; base += b.v; });
  return bands;
}
// The unit of the product rows in the chart's tooltip: stock bills or items.
let _hoardUnit = 'bills';
function setHoardUnit(u) {
  _hoardUnit = u === 'items' ? 'items' : 'bills';
  drawHoardChart(document.getElementById('hoard-chart'));
}
// Depot value a minute at `t` hours, and the value banked by then.
function _hoardAt(bands, t) {
  let rate = 0, banked = 0;
  bands.forEach(b => {
    if (b.end > t) rate += b.v;
    banked += b.v * 60 * Math.min(t, b.end);
  });
  return { rate, banked };
}
// The axis: 30 days, or longer for a longer period. Held while dragging so
// the plot doesn't rescale under the pointer.
function _hoardAxisHours(host, H) {
  return host._axis || Math.max(720, Math.ceil((H * 1.25) / 24) * 24);
}
// Dragged to a length: whole hours up to 2 days, then tenths of a day.
function _hoardSnap(h) {
  return h < 48 ? Math.max(1, Math.round(h)) : Math.round(h / 2.4) * 2.4;
}
function _opDayTick(h) {
  return h < 48 ? `${+h.toFixed(1)}h` : `${+(h / 24).toFixed(1)}d`;
}

let _hoardObserver = null;
function drawHoardChart(host, ledger = outpostLedger()) {
  const H = outpostHoardHours;
  if (!host || !H) return;
  const compact = host.dataset.variant === 'side';
  const bands = hoardBands(ledger);
  const axis = _hoardAxisHours(host, H);
  const W = Math.max(compact ? 160 : 320, Math.round(host.clientWidth || (compact ? 260 : 640)));
  const M = compact ? { l: 4, r: 6, t: 16, b: 16 } : { l: 52, r: 14, t: 22, b: 24 };
  const PH = compact ? 56 : 170;
  const total = bands.reduce((s, b) => s + b.v, 0);
  // One height for every period: the shortest period's peak.
  const scale = Math.max(total, outpostHoardPeak || 0);
  const yTicks = compact ? [0] : _opTicks(scale || 1);
  const top = (compact ? scale : yTicks[yTicks.length - 1]) || 1;
  const plotW = W - M.l - M.r;
  const x = h => M.l + Math.min(1, Math.max(0, h / axis)) * plotW;
  const y = v => M.t + (1 - v / top) * PH;
  host._geom = { M, plotW, axis, PH, top };

  // The outline: depot value a minute, stepping down as each slot fills.
  const asc = [...bands].sort((a, b) => a.end - b.end);
  let cur = total, d = `M${x(0).toFixed(1)},${y(cur).toFixed(1)}`;
  for (const b of asc) {
    if (!(b.end < axis)) break;
    d += ` H${x(b.end).toFixed(1)} V${y(cur - b.v).toFixed(1)}`;
    cur -= b.v;
  }
  d += ` H${x(axis).toFixed(1)}`;
  const hx = x(H);

  // A band a product: solid inside the period, faded past it.
  const rects = bands.map(b => {
    const y1 = y(b.base + b.v), h = Math.max(0, y(b.base) - y1);
    const end = Math.min(b.end, axis);
    const inW = Math.max(0, x(Math.min(H, end)) - M.l);
    const outW = end > H ? x(end) - hx : 0;
    const id = _esc(b.id);
    return `<rect class="hoard-band" data-id="${id}" style="fill:${b.color}" x="${M.l}" y="${y1.toFixed(1)}" width="${inW.toFixed(1)}" height="${h.toFixed(1)}"/>`
      + (outW > 0 ? `<rect class="hoard-band hoard-after" data-id="${id}" style="fill:${b.color}" x="${hx.toFixed(1)}" y="${y1.toFixed(1)}" width="${outW.toFixed(1)}" height="${h.toFixed(1)}"/>` : '');
  }).join('');
  let body = '';
  if (compact) {
    body = `${rects}<path class="hoard-outline" d="${d}"/>
      <line class="op-grid" x1="${M.l}" x2="${W - M.r}" y1="${y(0)}" y2="${y(0)}"/>
      <text class="op-axis" x="${M.l}" y="${M.t + PH + 12}">0</text>
      <text class="op-axis" x="${W - M.r}" y="${M.t + PH + 12}" text-anchor="end">${_opDayTick(axis)}</text>`;
  } else {
    const grid = yTicks.map(v => `<line class="op-grid" x1="${M.l}" x2="${W - M.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text class="op-axis" x="${M.l - 6}" y="${y(v) + 3}" text-anchor="end">${_opCompact(v)}</text>`).join('');
    const xTicks = _opTicks(axis / 24, Math.max(3, Math.floor(plotW / 80))).filter(v => v <= axis / 24 + 1e-9)
      .map(v => `<text class="op-axis" x="${x(v * 24)}" y="${M.t + PH + 16}" text-anchor="middle">${+v.toFixed(1)}d</text>`).join('');
    body = `${grid}${rects}<path class="hoard-outline" d="${d}"/>${xTicks}`;
  }
  const Hp = ledger.planHours;
  // The period, then the depot's value once every slot is full (as the stat).
  const full = ledger.fullHours > 0
    ? ` · ${_hoardCompact(ledger.fullTotal)} once full (day ${(ledger.fullHours / 24).toFixed(1)})`
    : ` · ${_hoardCompact(ledger.hoardTotal)} banked${Hp && Hp < H ? ` · full by day ${(Hp / 24).toFixed(1)}` : ''}`;
  const label = compact ? `${_opDays(H)} d` : `${_opDays(H)} days${full}`;
  const anchor = hx > W - M.r - 90 ? 'end' : 'start';
  const handle = `<g class="hoard-handle">
      <line x1="${hx.toFixed(1)}" x2="${hx.toFixed(1)}" y1="${M.t - 4}" y2="${M.t + PH}"/>
      <rect class="hoard-grip" x="${(hx - 4).toFixed(1)}" y="${M.t - 10}" width="8" height="12" rx="2"/>
      <text class="hoard-label" x="${(hx + (anchor === 'start' ? 8 : -8)).toFixed(1)}" y="${M.t - 1}" text-anchor="${anchor}">${label}</text>
    </g>`;
  const legend = compact || !bands.length ? ''
    : `<div class="fp-legend op-legend">${bands.map(b => `<span data-id="${_esc(b.id)}"><i style="background:${b.color}"></i>${_esc(b.name)}</span>`).join('')}</div>`;
  const unit = bands.length ? `<span class="region-toggle op-seg op-unit hoard-unit" role="group" aria-label="Products in">
      ${[['bills', 'bills / min'], ['items', 'items / min']].map(([u, l]) => `<button type="button" class="region-pill${_hoardUnit === u ? ' active' : ''}"
        aria-pressed="${_hoardUnit === u}" onclick="setHoardUnit('${u}')">${l}</button>`).join('')}</span>` : '';
  const caption = compact ? '' : `<figcaption><strong>Depot value / min</strong><span>${bands.length
    ? `each band ends when that product's slot is full · drag to set the period to maximize`
    : 'the outposts take everything made: nothing goes to the depot'}</span>${unit}</figcaption>`;
  host.innerHTML = `<figure class="op-panel">${caption}${legend}
    <svg class="op-svg hoard-svg" width="${W}" height="${M.t + PH + M.b}" viewBox="0 0 ${W} ${M.t + PH + M.b}" role="img"
      aria-label="Depot value a minute over time; the period to maximize is ${_opDays(H)} days">
      ${body}${handle}
      <line class="op-cross" x1="0" x2="0" y1="${M.t}" y2="${M.t + PH}" hidden/>
      <rect class="op-hit hoard-hit" x="${M.l}" y="${M.t - 12}" width="${plotW}" height="${PH + 12}"/>
    </svg></figure><div class="op-tip" hidden></div>`;
  host._bands = bands;
  _bindHoardChart(host);
  if (!_hoardObserver && typeof ResizeObserver !== 'undefined') {
    _hoardObserver = new ResizeObserver(entries => entries.forEach(e => {
      // The dialog's chart is rebuilt with the dialog: let go of the old one.
      if (!e.target.isConnected) { _hoardObserver.unobserve(e.target); return; }
      const w = Math.round(e.contentRect.width);
      if (w && w !== e.target._w) { e.target._w = w; if (!e.target._drag) drawHoardChart(e.target); }
    }));
  }
  if (_hoardObserver && !host._observed) { _hoardObserver.observe(host); host._observed = true; }
}

// The handle follows the pointer anywhere on the plot; the host keeps the
// pointer while its SVG is redrawn under it.
function _bindHoardChart(host) {
  if (host._bound) return;
  host._bound = true;
  const hoursAt = e => {
    const { M, plotW, axis } = host._geom || {};
    if (!plotW) return null;
    const px = e.clientX - host.querySelector('svg').getBoundingClientRect().left;
    return Math.max(0, Math.min(1, (px - M.l) / plotW)) * axis;
  };
  host.addEventListener('pointerdown', e => {
    if (!e.target.closest?.('.hoard-hit, .hoard-handle') || e.button !== 0) return;
    e.preventDefault();
    host._drag = true;
    host._axis = _hoardAxisHours(host, outpostHoardHours);
    try { host.setPointerCapture(e.pointerId); } catch (err) {}
    _dragging = true;
    clearTimeout(_controlSolveTimer); _controlSolveTimer = null;
    clearTimeout(_settleTimer);
    host.classList.add('dragging');
    const h = hoursAt(e);
    if (h != null) previewHoardHours(_hoardSnap(h));
  });
  host.addEventListener('pointermove', e => {
    if (host._drag) {
      const h = hoursAt(e);
      if (h != null) previewHoardHours(_hoardSnap(h));
      return;
    }
    _hoardTip(host, e, hoursAt(e));
  });
  const end = () => {
    if (!host._drag) return;
    host._drag = false;
    host._axis = null;
    host.classList.remove('dragging');
    _dragging = false;
    commitHoardDrag();
  };
  host.addEventListener('pointerup', end);
  host.addEventListener('pointercancel', end);
  host.addEventListener('pointerleave', () => {
    const tip = host.querySelector('.op-tip');
    if (tip) tip.hidden = true;
    host.querySelector('.op-cross')?.setAttribute('hidden', '');
    _hoardHighlight(host, null);
  });
}
// The product under the pointer: its band, and its name in the legend and
// the tooltip, stand out.
function _hoardHighlight(host, id) {
  host.classList.toggle('hl', !!id);
  host.querySelectorAll('[data-id]').forEach(el => el.classList.toggle('on', el.dataset.id === id));
}
function _hoardTip(host, e, t) {
  const tip = host.querySelector('.op-tip');
  const cross = host.querySelector('.op-cross');
  if (!tip || t == null || !e.target.closest?.('.hoard-hit')) {
    if (tip) tip.hidden = true;
    cross?.setAttribute('hidden', '');
    _hoardHighlight(host, null);
    return;
  }
  const { M, plotW, axis, PH, top } = host._geom;
  const bands = host._bands || [];
  const { rate, banked } = _hoardAt(bands, t);
  const px = M.l + (t / axis) * plotW;
  cross.removeAttribute('hidden'); cross.setAttribute('x1', px); cross.setAttribute('x2', px);
  // The band at the pointer's height, among those still filling.
  const py = e.clientY - host.querySelector('svg').getBoundingClientRect().top;
  const v = (1 - (py - M.t) / PH) * top;
  const at = bands.find(b => b.end > t && v >= b.base && v < b.base + b.v);
  _hoardHighlight(host, at?.id || null);
  // Product rows, top band first: what it adds a minute and what its slot
  // holds by then, in stock bills or items.
  const items = _hoardUnit === 'items';
  const rows = [...bands].reverse().map(b => {
    const full = !(b.end > t);
    // The slot: the hoard so far and the goods waiting for the next trip.
    const stored = (Number.isFinite(b.room) ? Math.min(b.q * 60 * t, b.room) : b.q * 60 * t) + b.wait;
    const r = full ? 'full' : items ? _fmtRate(b.q) : fmt(b.v);
    const s = items ? _opCompact(stored) : _hoardCompact(stored * b.price);
    return `<span class="hoard-tip-row${b === at ? ' on' : ''}${full ? ' done' : ''}"><i style="background:${b.color}"></i>${_esc(b.name)}<em>${r}</em><em>${s}</em></span>`;
  }).join('');
  tip.innerHTML = `<b>${_opHours(t)}</b>
    <span><i style="background:transparent"></i>Depot value<em>${fmt(rate)} / min</em></span>
    <span><i style="background:transparent"></i>Banked by then<em>${_hoardCompact(banked)}</em></span>
    ${rows ? `<span class="hoard-tip-row hoard-tip-head"><i></i>Product<em>${items ? 'items/min' : 'bills/min'}</em><em>stored</em></span>${rows}` : ''}`;
  tip.hidden = false;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  if (host.dataset.variant === 'side') {
    // The side pane clips what overflows it: the tip sits on the page,
    // beside the pointer, inside the window.
    tip.classList.add('op-tip-float');
    const left = e.clientX + 14 + tw > innerWidth - 4 ? e.clientX - 14 - tw : e.clientX + 14;
    tip.style.left = `${Math.max(4, left)}px`;
    tip.style.top = `${Math.max(4, Math.min(e.clientY + 12, innerHeight - th - 4))}px`;
    return;
  }
  const hb = host.getBoundingClientRect();
  const left = e.clientX - hb.left + 14;
  tip.style.left = `${Math.max(0, Math.min(left, hb.width - tw - 4))}px`;
  tip.style.top = `${e.clientY - hb.top + 12}px`;
}

// The side pane's Hoard panel: shown while outposts are modelled with a
// hoard period.
function renderHoardPanel() {
  const panel = document.getElementById('panel-hoard');
  if (!panel) return;
  const H = outpostHoardHours;
  const on = outpostsOn && !!H;
  panel.hidden = !on;
  if (!on) return;
  const ledger = outpostLedger();
  const num = document.getElementById('hoard-days');
  if (num && document.activeElement !== num) num.value = _opDays(H);
  const total = document.getElementById('hoard-total');
  if (total) {
    const full = ledger.fullHours > 0;
    total.textContent = _hoardCompact(full ? ledger.fullTotal : ledger.hoardTotal);
    total.title = full
      ? `Stock bills in the depot once every slot the plan feeds is full, by day ${(ledger.fullHours / 24).toFixed(1)}`
      : 'Stock bills banked over the period';
  }
  const rates = document.getElementById('hoard-rates');
  if (rates) {
    const full = ledger.fullHours > 0;
    rates.hidden = !full;
    if (full) rates.innerHTML = `<span title="Banked an hour at the start, before any slot is full">peak <b>${fmt(ledger.peakHr)}</b> / hr</span>
      <span title="The value once every slot is full, over the ${_opHours(ledger.fullHours)} that takes">average <b>${fmt(ledger.fullTotal / ledger.fullHours)}</b> / hr</span>`;
  }
  const ceil = document.getElementById('hoard-ceil');
  if (ceil) {
    const Hp = ledger.planHours, knee = Hp && Hp < H, F = ledger.fullHours;
    ceil.textContent = F > 0 ? `full by ${F < 48 ? _opHours(F) : `day ${(F / 24).toFixed(1)}`}` : '';
    ceil.title = F > 0 ? `Every slot the plan feeds is full after ${_opExact(F)}${knee
      ? ': a longer period banks no more, so the plan fills them by then' : ''}` : '';
  }
  drawHoardChart(document.getElementById('hoard-side-chart'), ledger);
}
// Both hoard charts, with the numbers beside them: during a drag (the period
// moves before the plan catches up) and after each in-place solve.
function refreshHoardCharts() {
  renderHoardPanel();
  const host = document.getElementById('hoard-chart');
  if (!host || !document.getElementById('page-outposts')?.classList.contains('open')) return;
  drawHoardChart(host);
  const num = document.querySelector('#outpost-view .op-hoard-num');
  if (num && document.activeElement !== num && outpostHoardHours) num.value = _opDays(outpostHoardHours);
  const ceil = document.querySelector('#outpost-view .op-hoard-ceil');
  if (ceil) ceil.textContent = _hoardCeilText();
}
