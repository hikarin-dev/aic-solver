// Solver cost weights — edit this file to tune LP behaviour.
//
// surplus  — penalty per unit/min of unpriced items with no downstream consumer
//            (e.g. copper_nugget when only sewage is needed from copper smelting).
//            Raise if the solver wastes raw materials generating unwanted byproducts.
//
// machine  — base penalty per facility (x_ri) in the objective.
//            Discourages running unnecessary intermediate steps when profit is equal.
//            Keep small so it never overrides real profit differences.
//
// outpost  — how much more a product sold to an outpost counts than the same
//            product left unsold in the depot (excess stock). A sale is worth
//            its price × (1 + outpost); excess, its price. High enough that the
//            solver fills every outpost's stock bill reserve before it builds up
//            excess, while excess still decides between plans that fill them
//            equally. See _addOutpostBlock in solver_pipeline.js.
//
// outpostItem — with "One item per outpost" on: what each product an outpost
//            buys costs, as a share of what that outpost pays. 0.05 means a
//            second product is worth adding to an outpost only when one leaves
//            its reserve more than ~0.5% short (a sale counts `outpost` times
//            over) or would cost over 5% of its pay in excess.
//
// raw      — with "Minimum viable plan" on: the cost of using a whole raw
//            resource limit (any one; 1% of a limit costs raw × 0.01). Far
//            above the machine/power tie-breaks, far below what a sale earns,
//            so the plan fills the outposts and the margin, then draws as
//            little of the limits as it can.
//
// power    — additional penalty per kW of facility power draw, per facility.
//            Total per-facility penalty = machine + power * facility.power_kw.
//            Set to 0 to disable (power-blind, original behaviour).
//            Example: 0.00005 adds 0.001 for a 20 kW Fitting Unit — same order
//            as the base machine penalty, so high-power facilities are gently
//            preferred against when profit is otherwise equal.
window.SOLVER_CONFIG = {
  weights: {
    surplus: 0.05,
    machine: 0.001,
    power:   0.00005,
    outpost: 10,
    outpostItem: 0.05,
    raw:     10,
    // Virtual price applied to zero-price production targets so the LP
    // maximises their output instead of conserving resources.
    // Must exceed machine + power penalties; keep well below real item prices.
    target:  0.1
  },
  // Items in this list are stripped from ITEMS_DB and RECIPES_DB at load time.
  // Use for raw materials that exist in the data but are unobtainable in-game
  // (e.g. Wood, which has no facility that produces it).
  blacklist: [
    'item_plant_tundra_wood',

    // Event-exclusive items whose event has ended. The game's own list is
    // TableCfg/LimitedFormulaItemIdReverseTable.json (item -> activity); the
    // dates are TimeRangeTable.json["time_<activity>"].
    //
    // Removing items from ITEMS_DB shifts every later base36 item index used
    // by shared links, so retire a chain only while nothing published sits
    // after it. Regenerate initialization.json and bump APP_VERSION in
    // endfield_calculator.js at the same time.

    // activity_limited_formula_1 — Xiranite Gourd, 2026-04-28 to 2026-05-19.
    'item_activity_xiranite_bottle',
    'item_activity_xiranite_cmpt',
    'item_activity_xiranite_enr_bottle',
    'item_activity_xiranite_enr_cmpt',
    'item_activity_xiranite_enr_hulu',
    'item_activity_xiranite_enr_tool',
    'item_activity_xiranite_hulu',
    // Also in this event, but deliberately NOT blacklisted: it sits mid-catalogue,
    // so removing it would shift 89 published item indices. It is already inert:
    // every recipe that touched it uses a blacklisted item above, so it can't be
    // targeted, priced or produced.
    // 'item_fbottle_xiranenr_grass_2',

    // activity_limited_formula_2 — Chubby Lung, 2026-09-16 to 2026-10-07.
    'item_activity_copper_poly',
    'item_activity_copper_poly_cmpt',
    'item_activity_copper_poly_gas',
    'item_activity_copper_poly_tool',
    'item_activity_copper_xiranite_tool',
    'item_activity_xiranite_box',
    'item_activity_xiranite_enr_box',
    'item_activity_xiranite_enr_lung',
    'item_activity_xiranite_enr_nugget',
    'item_activity_xiranite_lung',
    'item_activity_xiranite_nugget',
  ]
};
