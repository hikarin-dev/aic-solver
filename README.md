# Endfield Production Solver

A browser-based linear programming solver for production planning in **Arknights: Endfield**.

Set your production targets, raw resource limits, and facility caps — the solver finds the optimal allocation that maximises profit per hour.

## Features

- **LP solver** — powered by [HiGHS](https://highs.dev/) (WebAssembly), runs entirely in the browser with no backend
- **Production targets** — add items you want to produce; pin rates or let the solver optimize freely
- **Raw resource limits** — cap inputs like ores and water to reflect your outpost's actual yield
- **Facility limits** — constrain how many of each facility type can run simultaneously
- **Power consumption** — track battery cost against production income
- **Item prices** — set sell prices per item; the LP objective maximises net profit/hr. Switch between the Wuling and Valley IV outpost price profiles; edits are kept per profile and travel in shared links
- **Outposts** — each outpost earns stock bills into a reserve and buys only its own goods; set how often you sell, the depot's per-item cap, each outpost's operator bonus, whether its Area Defense is done, and which of its goods it may buy (untick a product on an outpost's card and the solver won't sell it there). Outposts buy only from the depot, so each product sells at most the depot cap per trip; the solver clears the reserves first and hoards the rest. With a *period to maximize* (an hour by default, the shortest: the plan banks value as fast as it can; the game stops production a week after you log out) each product's depot slot holds at most its cap, so the plan banks the most value it can by the end of the period, spreading over more products as the period grows until every slot can fill (past that, a longer period changes nothing: the plan fills every slot as soon as it can); drag the handle on the Depot value chart (in the Outposts dialog or the side pane) to change it; Depot value shows what the depot holds once every slot fills, with its peak and average rate per hour; or turn it off to treat the depot as unlimited. A second chart shows the depot and the reserves over a few selling trips. Each region keeps its own outpost settings; turn off *Model outposts* in Advanced Settings to count every product at its price against a fixed outpost bill instead. Under it, *One item per outpost* has each outpost buy a single product and no product sell to two outposts; a plan that can't clear every outpost that way is unsolvable
- **Saved productions** — snapshot any result and compare across configurations
- **Auto-solve** — re-runs the LP on every change; toggle off for manual control

## Usage

Host the folder with any static file server and open the localhost URL in your browser.

No build step required.

## Project Structure

```
index.html              — app shell and tab layout
endfield_calculator.js  — UI, state management, rendering
endfield_calculator.css — styles
solver_pipeline.js      — LP graph construction and HiGHS adapter
outposts.js             — Outposts dialog, sales ledger, hoard chart and depot/reserve chart
assets/
  items.json            — item catalogue
  recipes.json          — recipes and facility definitions
  solver_config.js      — cost weights and item blacklist
  icons/                — item and facility icons
```

## Configuration

Edit [`assets/solver_config.js`](assets/solver_config.js) to tune solver behaviour:

| Key | Description |
|---|---|
| `weights.surplus` | Penalty per unit/min of unpriced waste byproducts |
| `weights.machine` | Base penalty per facility run |
| `weights.power` | Additional penalty per kW of facility power draw |
| `weights.outpost` | How much more a sale to an outpost counts than the same product hoarded in the depot |
| `blacklist` | Item IDs stripped from the dataset at load time |

## Disclaimer

Arknights: Endfield is a trademark of Hypergryph. This tool is not affiliated with or endorsed by Hypergryph.

## License

[MIT](LICENSE.md) © 2025 Hikarin
