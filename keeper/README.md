# Gamma keeper

Off-chain keeper for the Gamma ALM Hypervisor on Hydration. Each block it reads the
Uniswap-v3 pool tick and, when price has drifted out of (or far from the center of)
the vault's base band, calls `rebalance(...)` to re-center.

One process keeps **any number of vaults** — see [Several vaults in one
process](#several-vaults-in-one-process). A flat environment still configures a
single vault exactly as it always did.

## The signing key

`PRIVATE_KEY` in the environment is the default and stays supported. `PRIVATE_KEY_FILE`
names a file instead — a Docker secret at `/run/secrets/...` — so the key never reaches
the rendered stack environment, which Swarmpit exposes through its API and UI.

Both paths land on the same variable and are validated by the same regex; there is no
second, weaker route to a signing key. A trailing newline is trimmed, because
`docker secret create` leaves one. **Setting both is a startup error** rather than a
precedence rule: an operator who has set both cannot know which key is signing, and for
a key that moves real liquidity a failed deploy is the cheaper outcome.

This matters more with several vaults in one process. One signer holds
`RebalanceProxy.rebalancers[vault]` and `Admin.advisors[vault]` on *every* pool it
keeps, so the key's exposure is no longer bounded to one vault — and revoking it is a
governance call per pool.

## The manipulation question (read this first)

A concentrated-liquidity vault that re-centers on **spot** is exploitable: push the
pool with one large swap, let the keeper burn and re-mint the vault's liquidity
around the fake price, then unwind through the misplaced liquidity. This is the
canonical Gamma/Alpha-Vaults attack, and it is what the gates below exist to stop.

Four independent layers, each of which alone would blunt the attack:

| Layer | What it does | Config |
|---|---|---|
| **Placement off TWAP** | Spot may *trigger* a rebalance; the band is centered on the pool **TWAP** tick. Pushing spot cannot drag the band to the pushed price. | `TWAP_ENABLED` |
| **Deviation gate** | If spot and TWAP disagree by more than `MAX_DEV_TICKS`, do nothing at all. | `MAX_DEV_TICKS` |
| **Dwell + cooldown** | The trigger must hold continuously for `DWELL_SECS`, and rebalances are `MIN_INTERVAL_SECS` apart. Flash loans do not survive a block boundary; holding a fake price for real time costs real money and bleeds to arbitrage. | `DWELL_SECS`, `MIN_INTERVAL_SECS` |
| **External oracle clamp** | The pool TWAP itself is walkable given enough capital and patience. An exchange-fed price oracle is not. Rebalance only if the pool agrees with the outside world. | `ORACLE_*` |

Plus **non-zero slippage bounds** (`MINS_TOLERANCE_BPS`): if the price moves between
the decision and the tx landing, the rebalance reverts rather than executing at the
moved price.

Two things worth being explicit about:

- **A private keeper is not a defense.** The band and the spot price are on-chain
  and the reaction is deterministic, so an attacker can predict the keeper without
  seeing its config. Keeping it private is fine for operational reasons; it is not
  what makes this safe.
- **Fail-closed everywhere.** If the TWAP is unreadable, the oracle is stale, or a
  gate cannot be evaluated, the keeper **skips**. Never rebalance on missing data.

## Access model — who may call `rebalance`

`Hypervisor.rebalance` is `onlyOwner` and the caller chooses the fee recipient, the
tick ranges and the slippage mins, so ownership is the whole security boundary.

| `ENTRYPOINT` | Owner | Keeper holds | Risk if the key leaks |
|---|---|---|---|
| `direct` (Model A) | the keeper key | full vault ownership | **total** — dev/local only |
| `proxy` (Model B) | `Admin` | a revocable low-privilege `rebalancer` key | bounded on-chain by `minInterval` / `maxTranslation` / `maxWidth` |

**Use `proxy` anywhere that isn't a throwaway chain.** In proxy mode the keeper reads
the on-chain caps each decision and walks the band toward its target within
`maxTranslation` per interval, so a compromised key cannot relocate the vault's
liquidity in one move. `zombienet/configure-guards.ts` sets this up.

## Run

```sh
cd gamma-hypervisor/keeper
cp .env.example .env
npm install
npm test          # unit tests — tick math, TWAP, mins, oracle (no chain needed)
npm run smoke     # read-only: shows every gate's reading and which would stop it
npm run dry       # log a decision every block, send nothing
npm start         # live
```

Bring the chain + vault up first (see `../zombienet/README.md`). To watch a rebalance
fire, push the pool price with a large swap, then wait `DWELL_SECS`.

## How it decides (each block)

1. read `pool.slot0()` (spot tick) and the vault's `baseLower/baseUpper`;
2. **trigger** if spot left the band, or drifted more than `REBALANCE_THRESHOLD_MULT × tickSpacing` from its center, or the vault holds shares with nothing in the pool — a fresh **seed**, which with compounding off nothing else would ever mint (`shouldDeploySeed`); with no trigger, a stranded limit fires a **limit refresh** (`LIMIT_REFRESH_ENABLED`), and a half-traversed one fires a **fold at balance** (`FOLD_ENABLED`) — both zero-translation rebalances that leave the base ticks alone;
3. **dwell** — the trigger must hold continuously for `DWELL_SECS`;
4. **cooldown** — `MIN_INTERVAL_SECS`, and the proxy's on-chain `minInterval`;
5. **TWAP gate** — window clamped to the pool's actual history; skip if `|spot − TWAP| > MAX_DEV_TICKS`. The TWAP tick becomes the **placement** tick;
6. **oracle clamp** — skip if the pool disagrees with the price feed by more than `ORACLE_MAX_DEV_TICKS`, or the feed is older than `ORACLE_MAX_AGE_SECS`; with `REANCHOR_ENABLED`, a gap that has held for the dwell is first swapped closed (see **Re-anchor**);
7. **gas floor** — skip if the signer's WETH balance is below `GAS_FLOOR_WEI`;
8. compute the base band around the **placement** tick (`±BASE_HALF_WIDTH_MULT × tickSpacing`), clamped to the proxy's `maxTranslation`; place the limit range one-sided on the surplus token;
9. derive `inMin`/`outMin` from the current positions and price, less `MINS_TOLERANCE_BPS`;
10. `eth_call` **preflight**; if it would revert, log and skip;
11. **submit** with a pinned `pending` nonce + `CONFIRMATIONS`.

## Config (`.env`)

| var | default | meaning |
|---|---|---|
| `VAULTS_JSON` / `VAULTS_FILE` | — | list of per-vault overrides; see below |
| `RPC_URL` | `http://127.0.0.1:9999` | EVM JSON-RPC |
| `PRIVATE_KEY` | — (required) | owner key (`direct`) or rebalancer key (`proxy`) |
| `VAULT` | zombienet Hypervisor | Gamma vault address |
| `ENTRYPOINT` | `direct` | `direct` (Model A) or `proxy` (Model B) |
| `REBALANCE_PROXY` | — | RebalanceProxy address; required when `ENTRYPOINT=proxy` |
| `FEE_RECIPIENT` | — (required live) | recipient of the protocol fee cut — **the Treasury** |
| **strategy** | | |
| `BASE_HALF_WIDTH_MULT` | `10` | base half-width, in tickSpacings |
| `LIMIT_WIDTH_MULT` | `1` | limit width, in tickSpacings |
| `REBALANCE_THRESHOLD_MULT` | `5` | drift trigger, in tickSpacings |
| `FOLD_ENABLED` | `false` | bank a mixed limit into the base before it fully converts and reflects |
| `FOLD_MIN_SHARE` | `0.4` | min-leg share of the limit's value that counts as "at balance" |
| `FOLD_MIN_LIMIT_SHARE` | `0.05` | ignore limits under this fraction of NAV |
| **gates** | | |
| `MIN_INTERVAL_SECS` | `600` | min seconds between rebalances |
| `DWELL_SECS` | derived | seconds the trigger must hold continuously |
| `DWELL_BLOCKS` | `3` | **deprecated** — derives `DWELL_SECS` when that is unset |
| `TWAP_ENABLED` | `true` | gate spot vs pool `observe()` TWAP, and place off TWAP |
| `TWAP_WINDOW_SECS` | `3600` | TWAP window (clamped to available history) |
| `MIN_TWAP_WINDOW_SECS` | `600` | refuse to act on less history than this |
| `MAX_DEV_TICKS` | `100` | max spot-vs-TWAP deviation (~1%) |
| `ALLOW_UNSAFE_SPOT` | `false` | permit a live run with `TWAP_ENABLED=false` (local only) |
| `MINS_TOLERANCE_BPS` | `1000` | slippage bound per leg |
| **oracle clamp** | | |
| `ORACLE_ENABLED` | `false` | require agreement with an external feed |
| `ORACLE_FEED0` / `ORACLE_FEED1` | — | Chainlink AggregatorV3 **addresses**, one per pair; omit `FEED1` if token1 is the USD side. `FEED0` may instead be the MM's `AaveOracle` (see below) |
| `ORACLE_MAX_AGE_SECS` | `600` | reject staler feeds |
| `ORACLE_MAX_DEV_TICKS` | `200` | max pool-vs-oracle deviation (~2%) |
| **re-anchor** | | |
| `REANCHOR_ENABLED` | `false` | swap a stranded pool back to the oracle; see below |
| `REANCHOR_MAX_IN0` / `REANCHOR_MAX_IN1` | `0` | dust budget per swap, raw units of the token sold; `0` never sells that side |
| `REANCHOR_MAX_TICKS` | `1500` | leave a wider gap to an operator |
| `REANCHOR_MIN_INTERVAL_SECS` | `3600` | min seconds between re-anchor swaps |
| `REANCHOR_ACTION_INTERVAL_SECS` | `120` | min seconds between re-anchor spend actions (top-ups, bridge mints and clears) |
| `SWAP_ROUTER` / `QUOTER` | Hydration mainnet SwapRouter02 `0x5a79…4159` / QuoterV2 `0x9D7c…9974` | process-wide; startup fails if either does not serve the pool's factory, so set both on other chains |
| `POSITION_MANAGER` | Hydration mainnet NonfungiblePositionManager `0xd502…10B3` | process-wide; lays the bridge below; checked against the pool's factory like the router |
| `REANCHOR_GAS_BUY_IN` | `100000000000000` | gas money (raw) to sell for the token when the signer has neither it nor its underlying; `0` = never |
| `REANCHOR_GAS_ASSET` | `20` | the gas asset (WETH) that buys it |
| `REANCHOR_GAS_BUYS_PER_DAY` | `6` | cap on gas buys per 24h across every vault on the signer |
| **operations** | | |
| `GAS_FLOOR_WEI` | `0` | skip if signer WETH-gas balance below this |
| `GAS_LIMIT` | `3000000` | rebalance gas limit |
| `CONFIRMATIONS` | `3` | confirmations to wait per tx |
| `POLL_INTERVAL_MS` | `2000` | block poll interval |
| `STARTUP_LOOKBACK_BLOCKS` | `50000` | how far back to find the last rebalance on start |
| `DRY_RUN` | `false` | decide + log, never send |
| `STALL_EXIT_SECS` | `900` | exit (so swarm restarts it) when no block cycle has completed for this long; the log line names the call it hung in. `0` = off |
| **status listener** | | |
| `STATUS_PORT` | `0` | read-only listener, `0` = off; overlay only, never publish a port or put the keeper on `gateway` |
| `STATUS_HOST` | `0.0.0.0` | bind address — the overlay bounds the exposure, not this |
| `STATUS_RING` | `4096` | cycle records kept per vault |
| `LABEL` | — | per-vault display name: the log tag and the ui's row label |

`MAX_DEV_TICKS`/`ORACLE_MAX_DEV_TICKS` are in ticks: **1 tick ≈ 1 basis point**, so
100 ticks ≈ 1%.

### Wrapper and share tokens: `ORACLE_FEED0` = the money market's oracle

GETH and GSOL have no USD feed of their own; the money market prices them through a
`USDOracleAdapter` = stableswap EMA precompile (share -> underlying) × DIA underlying/USD.
Point `ORACLE_FEED0` at the `AaveOracle` (mainnet `0xAD33C0F0C42C5A0EAA65b5895D2BdB20cb6E8760`)
and the keeper reads that price rather than rebuilding it. The kind of address is
detected once at startup; anything that is neither a feed nor an `AaveOracle` fails there.

- **price:** `AaveOracle.getAssetPrice(asset)`, `asset` = the `FEED0_SIDE` pool token's
  `UNDERLYING_ASSET_ADDRESS()` — the MM's own number, following any change of source.
- **age:** `updatedAt` of the source's DIA leg — `XToUsdOracle()` for an adapter, the
  source itself for a plain feed. The adapter's own `latestTimestamp()` is the current
  block and its `latestRoundData()` reverts, so it is never asked.

| pool token | MM asset | MM source | age leg |
|---|---|---|---|
| GETH | 2-POOL-GETH `0x…0100001068` | adapter `0x32CC…9E90` | ETH/USD `0x1AF5…594b` |
| GSOL | 2-POOL-GSOL `0x…0100015f91` | adapter `0xCD36…Ed9A` | SOL/USD `0x2FAA…0D2C` |
| aDOT | DOT `0x…0100000005` | DOT/USD `0xFBCa…6702` | itself |

The DIA legs run on the same slow cadence as DOT's (GETH/GSOL read 37-50 min old), so
use the deploy's `ORACLE_MAX_AGE_SECS=28800`; 600s skips nearly every rebalance.
`npm run smoke` prints the resolved asset, source and age leg.

### Re-anchor (`REANCHOR_ENABLED`)

The oracle clamp assumes arbitrage pulls the pool to the market. It does not when the
side the price has to cross is empty: a vault that sold all of one token on the way down
leaves no bid, so nobody earns anything by walking the price through it, spot stays put,
and the clamp blocks every rebalance, refresh and compound until the market comes back
on its own. atBTC/HOLLAR sat like that from 18 to 20 Nov 2026, 350-600 ticks off, with
its whole inventory in a limit order 10-16% above the market.

With re-anchor on, once spot has sat more than `ORACLE_MAX_DEV_TICKS` from a fresh
oracle for the dwell, the keeper swaps through `SWAP_ROUTER` with the price limit at
the oracle price, selling at most `REANCHOR_MAX_IN0/1` of the token that pushes spot
toward it. Every unit fills between spot and the oracle, so the cost is bounded by the
budget (the vault's own dust plus the pool fee on it). It first quotes the swap and acts
only if the budget reaches the oracle; if it does not, the gap holds real liquidity and
arbitrage is paid to close it. After the swap the TWAP gate holds the rebalance until
the pool's average catches up, then the keeper re-centers as usual.

- it tops itself up when what it holds cannot reach the oracle: an aToken's underlying in the
  signer is supplied to the money market first, otherwise it buys the token with
  `REANCHOR_GAS_BUY_IN` of gas money through the runtime router (`router.sell` with an empty
  route, so the stored route; sent through the dispatch precompile), asking at least the
  token's ED out and never below `GAS_FLOOR_WEI`. It swaps on the next block. A wrap never
  leaves an underlying remainder under the ED, which the duster would sweep;
- an aToken transfer can credit the pool one wei short at a given liquidity index, which the pool
  rejects as `IIA`. A preflight revert costs nothing and is retried next block; only a swap that
  reached the chain starts `REANCHOR_MIN_INTERVAL_SECS`;
- the token a re-anchor buys back (HOLLAR here) arrives in dust amounts under its ED, so the
  duster sweeps it;
- SwapRouter02 and QuoterV2 reject a swap that crosses no liquidity at all, which is the normal
  state of a one-sided vault after a rebalance (only its own token, on the far side of spot). On
  that revert the keeper lays a **bridge**: one tick-spacing of the other token right past spot
  through `POSITION_MANAGER`, a twentieth of the swap budget at the oracle (bought with gas money
  when the signer has none), swaps through it on the next block and burns it afterwards. A gap
  counts as empty only when the node itself reports a revert (ethers v5 calls every failed
  `eth_call` a `CALL_EXCEPTION`, timeouts included) and active liquidity at spot is zero; anything
  else is retried. The full budget is quoted before anything is bought, so a gap with real liquidity
  never triggers a top-up. The keeper only touches positions it laid itself (ids kept in memory, so a restart
  between laying and burning leaves an orphan for an operator), never lays a second bridge on the
  path, clears a stale one first, and takes a leftover back once no re-anchor needs it;
- spend actions are spaced by `REANCHOR_ACTION_INTERVAL_SECS` and gas buys capped per day, so moving
  spot around an empty gap cannot make the keeper spend every block; a preflight that fails costs
  nothing and counts against neither. The oracle is sampled every 30s until the dwell is armed, and
  the regime is refreshed right before acting. `npm run once` only arms a re-anchor in `DRY_RUN`
  (bridge ids live in memory, so a live one-shot would leak them);
- `router.sell` is encoded from the runtime's metadata, which is re-fetched when the runtime
  version changes (the http provider gets no upgrade subscription);
- skipped in the `extreme` regime, on a stale or unreadable feed, and past
  `REANCHOR_MAX_TICKS`.

### Fold at balance (`FOLD_ENABLED`)

A symmetric base can only consume a matched pair of tokens, so everything the
vault holds beyond a 50/50 split by value goes to the strictly one-sided limit
range. The arithmetic is exact: at token0 share `X`, the limit ends up holding
`2X − 1` of NAV — **twice** the `X − 0.5` that actually has to be sold to reach
50/50. So a full traversal of the limit does not land at 50/50, it REFLECTS
`X → (1 − X)`: the composition flip-flop seen in the pool's first weeks.

The fold attacks the completion point. A limit that has reached a mixed
composition (`FOLD_MIN_SHARE`, default 40/60) is a conversion the vault has
been paid fees for but has not banked — left alone, the second half converts
too and the position reflects. The fold fires the same zero-translation
rebalance a limit refresh uses (base ticks unchanged, trivially inside the
proxy caps): the burn-and-remint lets the base absorb the now-pairable
inventory — the base mint is scarce-side constrained, so pairable tokens go to
the base first — and re-parks only the residual one-sided. Each fold banks
`X − 0.5` instead of letting the limit reflect it.

Self-clearing by construction: the residual limit is one-sided again, so its
min-leg share is 0 and the trigger disarms until real trading mixes it again.
Composition can only be moved by genuine swaps through the pool (in-range
amounts shift only when the price actually trades, paying the fee), and the
action still sits behind the shared dwell, cooldown, TWAP and oracle gates.

Backtested in `sim/` on three real DIA tapes (30d whipsaw, 90d bear, the
Aug 29–Sep 16 launch tape): the fold was the only variant tested that beat the
recenter+refresh baseline on **all three** (+0.7 / +1.2 / +2.2 pp vs HODL
deltas); a trend-confirmation gate lost the bear tape. `FOLD_MIN_LIMIT_SHARE`
skips folds on limits too small to be worth a cooldown slot (the backtests ran
without this floor; it only suppresses economically irrelevant folds).

### Tuning `MINS_TOLERANCE_BPS`

The bound is on **leg amounts**, not price, and a leg's amount moves much faster
than price — so the tolerance buys less price headroom than the number suggests.
Measured trip points at the default 1000 bps:

| base band | price move that reverts |
|---|---|
| ±300 ticks (`BASE_HALF_WIDTH_MULT=5`, spacing 60) | ~0.30% |
| ±600 ticks (`=10`) | ~0.60% |
| ±1200 ticks (`=20`) | ~1.17% |

Reverting is the safe direction — it costs gas, not funds. But note the gate
interaction: `MAX_DEV_TICKS=100` lets the keeper proceed with spot up to 1% off
the TWAP, and a further move of the size above between the passing preflight and
inclusion reverts on-chain. **Narrow bands and volatile pairs want a wider
tolerance** (or a tighter `MAX_DEV_TICKS`); widening it weakens sandwich
protection proportionally.

Config refuses to start on the dangerous combinations: `ENTRYPOINT=proxy` without a
proxy address, a live run without `FEE_RECIPIENT`, `ORACLE_ENABLED` without a feed,
and a live run with the TWAP gate off unless `ALLOW_UNSAFE_SPOT=true`.

## Several vaults in one process

One keeper, one signer, one nonce, N pools. The alternative — a service per pool —
means a key, a gas balance, a deployment and a monitoring target per pool, all of
which have to stay in step with each other.

### Config precedence

The **flat environment is the defaults layer**. Every variable above keeps its
meaning and becomes the default *for every vault*. On top of that:

| var | meaning |
|---|---|
| `VAULTS_JSON` | a JSON **array** of per-vault override objects, inline |
| `VAULTS_FILE` | a path to a file containing that same array — or several paths, comma-separated, each file holding one vault object (one file per pool) |

`VAULTS_FILE` wins if both are set — a file is the deliberate, reviewable form, and
a leftover inline `VAULTS_JSON` must not quietly beat it. **With neither set the
keeper synthesises a one-element list from `VAULT`**, so an existing single-vault
deployment runs unchanged. Once a list is set, the flat `VAULT` is no longer a
vault of its own: to keep aDOT/HOLLAR in the same process, list it first.
On mainnet the list is `deploy/vaults.mainnet.json`, mounted as a swarm config
at `/run/vaults.json` — never baked into the image.

Each array element is a *partial*: it is merged over the defaults and then validated
with the same refinements, **per vault**. A key set to JSON `null` drops the
inherited default rather than overriding it. A duplicate vault address is a fatal
error — two contexts on one vault would race each other for the signer's nonce.

```jsonc
// VAULTS_FILE=/run/config/vaults.json
[
  { "VAULT": "0xa206…648A" },                                  // inherits everything
  { "VAULT": "0x1234…5678",                                    // 0.05% tier: spacing 10,
    "BASE_HALF_WIDTH_MULT": 96,                                //   so a different multiple
    "REBALANCE_THRESHOLD_MULT": 66,
    "ORACLE_FEED0": "0xFBCa0A6dC5B74C042DF23025D99ef0F1fcAC6702" },
  { "VAULT": "0xGETH…vault",                                   // GETH/HOLLAR: HOLLAR is token0
    "ORACLE_FEED0_SIDE": "token1",
    "ORACLE_FEED0": "0xAD33C0F0C42C5A0EAA65b5895D2BdB20cb6E8760", // AaveOracle
    "ORACLE_MAX_AGE_SECS": 28800 }
]
```

### What is global and what is per vault

**Global** (one signer, one connection, one process): `RPC_URL`, `PRIVATE_KEY`,
`POLL_INTERVAL_MS`, `CONFIRMATIONS`, `GAS_LIMIT`, `GAS_PRICE_MARKUP_PCT`,
`GAS_FLOOR_WEI`, `DRY_RUN`, `STALL_EXIT_SECS`, `STARTUP_LOOKBACK_BLOCKS`, `INDEXER_URL`,
`INDEXER_TIMEOUT_MS`, `MM_DATA_PROVIDER`. Setting one of these inside a vault
object is an error, not a silent no-op.

**Per vault** (everything else): `VAULT`, `ENTRYPOINT`, `REBALANCE_PROXY`,
`ADMIN_ADDRESS`, `FEE_RECIPIENT`, the whole strategy block, the gates, all
`ORACLE_*`, all `REGIME_*` / `VOL_*` / `ELEVATED_*` / `MOVE_*`, `MM_UNDERLYING`,
`INDEXER_BASE_ASSET` / `INDEXER_QUOTE_ASSET`, and all `COMPOUND_*`.

`BASE_HALF_WIDTH_MULT` **must** be per vault: it is denominated in the pool's
`tickSpacing`, and a different fee tier is a different spacing, so one shared value
would mean a different band width on every pool.

### Scheduling

One block subscription. Each block, every vault is evaluated **in order**, and a
global `busy` flag skips a block if the previous cycle has not finished. Because a
submit already waits `CONFIRMATIONS`, that leaves exactly one transaction in flight
at a time — which is what a single signer's nonce wants. There is deliberately **no
concurrency and no nonce manager**.

Failures are scoped accordingly:

- a **config** error is fatal for the process, at startup — it is operator error,
  and half a keeper is worse than none;
- a **runtime** error during a block is per vault, logged, and the remaining vaults
  are still evaluated.

Every log line is prefixed with the vault's tag (`[aDOT/HOLLAR]`, derived from the
token symbols and disambiguated by address when two pools share a pair). Without
that, interleaved output is unreadable.

### One vault at a time

`npm run once` and `npm run smoke` take `--vault <address>`:

```sh
npm run once -- --vault 0xa206D0959813f17c17C87147271C49065438648A
```

With one vault configured the selector is optional. With several and no selector,
`once` errors with the list rather than guessing which pool to touch.

## Dwell is wall clock, not blocks

`DWELL_BLOCKS` counted **evaluated** blocks — and the keeper skips blocks while an
evaluation is in flight, so the number it counted was never the number of blocks
that passed. With several vaults per cycle the gap widens: each cycle takes longer,
more blocks are skipped, and 900 evaluations take progressively longer in real time
as pools are added. An anti-manipulation gate that silently tightens with pool count
is not a gate you can reason about.

`DWELL_SECS` says what the gate has always meant: **the trigger has held
continuously for X seconds.** It is the knob to set.

`DWELL_BLOCKS` still works as a deprecated alias. When `DWELL_SECS` is unset the
keeper measures the chain's block time at startup and derives
`DWELL_SECS = DWELL_BLOCKS × blockTime`, logging loudly what it resolved to:

```
[aDOT/HOLLAR]   ⚠ dwell      derived from deprecated DWELL_BLOCKS=900 x 2.25s/block
                             measured at startup = 2025s (~34 min) — set DWELL_SECS explicitly
```

Mainnet's `DWELL_BLOCKS: 900` at Hydration's ~2.25s blocks derives as 2025s — the
~34 minutes it has actually been enforcing, so the upgrade does not retune a live
gate. The same history is the argument for the change: this value was `300` when
blocks were 6s, and the block-time change to 2s silently cut the dwell to a third
of its intended length.

## Fees

`Hypervisor.fee` is a **divisor**, not a percentage: `fee = 5` means the fee recipient
takes **1/5 = 20%** of accrued swap fees, charged at every `zeroBurn` (deposit,
withdraw, rebalance). The `10%` in the contract's natspec is stale.

- `setFee(10)` → 10%, `setFee(5)` → 20% (default), `setFee(4)` → 25%.
- `setFee(0)` **bricks the vault** — `owed.div(0)` reverts, and `zeroBurn` is on the
  deposit, withdraw and rebalance paths. `setFee(1)` takes 100% of fees.
- The recipient is set from the **caller's argument on every rebalance** and persists
  until the next one, which is exactly why `rebalance` must not be permissionless.

## Preconditions on-chain

- **Grow the pool's observation cardinality** (`increaseObservationCardinalityNext`).
  A fresh pool has cardinality 1, so `observe()` reverts and *both* TWAP gates (this
  keeper's and ClearingV2's deposit check) are dead. The deploy scripts do this; the
  ring still has to fill before a full window is readable.
- **`ClearingV2.priceThreshold`** ships at `10_000`, which is compared as
  `price*10_000/priceBefore` and so allows **0%** deviation — every deposit reverts
  once a TWAP exists. Set `10_100` for 1%.
- **Whitelist the UniProxy, not an EOA.** `Hypervisor.deposit` is
  `onlyWhitelisted`; whitelisting a person bypasses ClearingV2 entirely.

## Hydration notes / gotchas

- **Gas is paid in WETH(20)**, not native — keep the signer's EVM balance funded;
  `GAS_FLOOR_WEI` guards it.
- Submits pin the **`pending` nonce** and wait for `CONFIRMATIONS` (default 3) to dodge
  the stale-pending **"nonce too low"** failure seen on lark.
- **`MaxUint256` approvals revert** — asset precompiles hold balances as `u128`, so
  `type(uint128).max` is the "infinite" sentinel.
- **First deposit ≠ active liquidity.** `deposit()` only escrows and mints shares;
  `rebalance()` is what deploys it into ranges.
- **Excluded assets:** rebasing / fee-on-transfer tokens and aTokens. The mins and
  ratio math assume balances don't move on their own, and rebase yield strands in
  the pool.

## Price feeds are AggregatorV3, not DIA

Hydration's price feeds answer Chainlink's `latestRoundData()`. They **revert** on
DIA's `getValue(string)` — verified against every feed the money market uses on
2026-08-21:

| feed | `latestRoundData()` | `getValue()` | `description()` |
| --- | --- | --- | --- |
| DOT | 0.877151 | revert | `DOT/USD Oracle` |
| SOL | 90.206235 | revert | `SOL/USD Oracle` |
| EURC | 1.170186 | revert | `EUR/USD Oracle` |
| USDT | 0.999707 | revert | `USDT/USD Oracle` |

DIA supplies the **data**; the chain serves it through the **AggregatorV3
interface**, the same feeds Aave reads. The practical consequence is that a feed
is selected by **address**, not by a key string — there is one contract per pair —
so `ORACLE_FEED0` / `ORACLE_FEED1` are addresses and the old `ORACLE_KEY*` and
`ORACLE_PRICE_DECIMALS` settings are gone (decimals come from `decimals()`).

Mainnet DOT/USD: `0xFBCa0A6dC5B74C042DF23025D99ef0F1fcAC6702` (8 decimals,
updates roughly every 2 minutes). aDOT is 1:1 with DOT — the balance rebases, the
price does not — so this feed *is* the aDOT price, with no index factor.

## Launch profile

`.env.example` is laptop-scale: oracle clamp off, ±6% band, 18-second dwell,
10-minute cooldown. **Do not run it against real money.**

`.env.mainnet.example` carries the aDOT/HOLLAR launch values, each with the
reasoning inline. The differences that matter:

| setting | dev default | launch |
| --- | --- | --- |
| `ORACLE_ENABLED` | `false` | **`true`** |
| `BASE_HALF_WIDTH_MULT` | `10` (±6.2%) | **`16`** (+10.08% / −9.15%) |
| `MIN_INTERVAL_SECS` | `600` | **`21600`** (6h) |
| `DWELL_BLOCKS` | `3` (~18s) | **`900`** (~34 min, i.e. `DWELL_SECS=2025`) |
| `MIN_TWAP_WINDOW_SECS` | `600` | **`3000`** |
| `MAX_DEV_TICKS` | `100` (1.0%) | **`50`** (0.5%) |
| `ORACLE_MAX_DEV_TICKS` | `200` (2.0%) | **`50`** (0.5%) |
| `ENTRYPOINT` | `direct` | **`proxy`** |

`TWAP_WINDOW_SECS` must match ClearingV2's `twapInterval` **and** the pool's
observation cardinality (a ring of C slots covers `(C-1) × 6s`, so 3600s needs
C ≥ 601; the launch scripts set 720). Three repos, no shared constant — reconcile
them before launch.

## Volatility regime

Uniswap v3 has one fee, fixed at pool creation. When the market turns, the vault
cannot charge more for the risk it is taking — so it takes less risk instead.

| regime | trigger | what the keeper does |
| --- | --- | --- |
| calm | — | normal band, rebalance as usual |
| elevated | 1h vol ≥ 3× its 30d median, **or** price ±2% in 15m | widen the band to `ELEVATED_HALF_WIDTH_MULT`, keep rebalancing |
| extreme | price ±8% in 1h, **or** feed stale/diverging, **or** money-market reserve paused | refuse to rebalance, log an operator alert |

Entering `extreme` is immediate. Leaving it is not: conditions must stay calm for
`REGIME_REENTRY_SECS` first, so a market oscillating across the threshold cannot
make the vault add and pull liquidity repeatedly.

### The keeper cannot pull liquidity

`Admin.pullLiquidity` is `onlyRebalancer`, and the **RebalanceProxy** holds that
role — but the proxy's only action is `rebalance`. So in `extreme` the keeper
refuses to act and prints what a human has to do:

```
1. Admin.setRebalancer(vault, <signer>)     borrow the role
2. Admin.pullLiquidity(vault, ...)          funds go idle in the vault
3. Admin.setRebalancer(vault, <proxy>)      restore (can wait — while the
                                            multisig holds it, the keeper
                                            cannot rebalance, which during
                                            an incident is what you want)
```

Shareholders keep their shares throughout; the pool just loses the vault's depth.

### Where each input comes from

| input | source | if it fails |
| --- | --- | --- |
| 1h vol vs 30d median | neckwork indexer | **trigger dropped, keeper continues** |
| price move 15m / 1h | the price feed the keeper already reads | trigger dropped until the trail fills |
| feed health | existing oracle gate | counts as extreme |
| reserve paused | Aave data provider | **unreadable counts as paused** |

Only the vol baseline needs the indexer, and it is explicitly non-fatal — a
30-day median cannot come from the chain, but everything else can, so an indexer
outage costs one trigger rather than the keeper.

The price trail is in memory and not persisted. After a restart the 15m and 1h
moves are unavailable until it refills. That is deliberate: a stale trail
reloaded after an outage would compare a fresh price against an old one and read
a normal market as a crash.

## Compounding

Harvest fees, re-mint the same ticks. It does not move the band, so it is not
bound by the proxy's `minInterval` — and its cadence sets how often the fee
recipient is actually paid.

**Off on the mainnet stack** (`COMPOUND_ENABLED=false`), for the reason below.
A seed does not need it: a vault with shares and nothing in the pool fires an
ordinary re-center (step 2 above), behind the dwell, cooldown, price gates and
mins every rebalance has. The same trigger re-mints a vault that governance
emptied with `Admin.pullLiquidity`, so to keep one out of the pool, remove it
from the keeper's `VAULTS_FILE` first.

Runs through `Admin.compound`, which is **onlyAdvisor** — a different role from
the rebalancer. The deploy scripts set the keeper as advisor via
`KEEPER_ADDRESS`; without it this reverts with "only advisor".

### Why the sweep is gated and bounded

`Hypervisor.compound()` re-mints `token{0,1}.balanceOf(vault)` into the existing
ranges at raw spot. That is a jump in pool depth between two blocks, which is
precisely what an atomic sandwich needs — buy while the pool is thin, let our
sweep deepen it, sell into the deeper book. It is the Arrakis V1 mechanism with
the vault's own money, performed voluntarily on a public schedule.

Three things address it, and they bind at different times:

| | Binds at | Covers |
|---|---|---|
| `COMPOUND_INTERVAL_SECS` (300s) | always | keeps each pile below the profit threshold |
| the shared price gates | decision time | refuses to sweep into a pool that already disagrees with its TWAP, the DIA feed, or a calm regime |
| `inMin` via `computeCompoundMins` | **execution time** | a front-run between our read and our tx landing shifts the mint's composition; the floors make `_mintLiquidity` revert `PSC` |

Only the third protects against front-running our own transaction, because the
gates are evaluated a block before the tx lands. We therefore always call the
`compound(address,uint256[4])` overload and never fall back to the unbounded
one — if the deployed `Admin` predates it, the preflight reverts and the sweep
is skipped, which is the correct failure direction.

The floors are tight: with `MINS_TOLERANCE_BPS=1000` on a ±600-tick band, a 1%
price push already drops consumption under them. Amounts move far faster than
price, which is the same conversion documented in `mins.ts`.

## Status listener

`STATUS_PORT=8787` starts a read-only `node:http` listener inside the keeper
process. It answers from memory: it never touches the provider, never throws
into the block handler, and at the default `0` it starts nothing at all — a
keeper without it behaves byte-for-byte as before.

**Overlay only.** No `ports:` in the stack file, and never the `gateway`
network. The redaction below is the belt; the private overlay is the trousers.

| route | serves |
|---|---|
| `GET /status` | one snapshot: head, busy/skipped, per-vault dwell, regime, price trail, standing, last cycle |
| | `head{number, ts, at}` is the last **evaluated** block, written as one triple; `seenHead{number, at}` is the newest block the subscription saw — they part company while a cycle is wedged |
| `GET /config` | the config, whitelist-projected — there is no slot for `PRIVATE_KEY` and urls are reduced to `{host}` |
| `GET /vaults/:id/cycles?since=&limit=&order=` | cycle records, strictly `seq > since` within this boot; a cursor from another boot serves the newest `limit`; `limit` max 500 |
| `GET /vaults/:id/log?n=` | that vault's last `n` (≤ 300) **physical** log lines, text/plain, each stamped, without the `[tag] ` prefix |
| `GET /events` | sse of cycle records, `id: <bootAt>:<seq>`; `Last-Event-ID` replays ≤ 500, and only within the same boot |
| `GET /healthz` | 200, or 503 once the head is over 60s old or a cycle has been busy over 600s |

`:id` is the lowercase vault address, the `LABEL`, or the log tag.

**`/healthz` is advisory — nothing restarts on it.** There is deliberately no
`HEALTHCHECK` in the image: a 503 during an RPC outage would restart the keeper
and erase dwell, regime, the price trail and `lastCompoundTs`, which is worse
than the outage it would be reacting to.

### What a cycle records

Every evaluated block folds into one `CycleRecord` per vault (`src/record.ts`,
zod, `v: 1`), whose `outcome.code` is the exit `evaluate()` took:

| code | means |
|---|---|
| `hold` | nothing triggered |
| `arming` | a trigger is holding but the dwell has not been met |
| `cooldown` | armed, inside `MIN_INTERVAL_SECS` (or the proxy's own) |
| `compound-only` | nothing to rebalance, but a sweep was due |
| `no-regime-feed-unreadable` | the oracle could not be read and `REGIME_ENABLED=false` |
| `regime-extreme` | the regime machine refused to act |
| `gate-blocked` | the TWAP or oracle clamp said no; `gate.failedAt` says which |
| `gas-floor` | signer balance below `GAS_FLOOR_WEI` |
| `clamp-unworkable` / `width-cap` | the proxy caps cannot accommodate the plan |
| `dry-run` | planned, not sent |
| `preflight-revert` | the call reverts, so it was never signed |
| `landed` | a tx confirmed — `tx.hash`, `tx.kind` |
| `error` | `evaluate()` threw; the cycle is still recorded |

**Precedence**, because one cycle can print several of them: `error` > `landed` >
`preflight-revert` / `dry-run` / `width-cap` / `clamp-unworkable` / `gas-floor` >
`gate-blocked` / `regime-extreme` > `no-regime-feed-unreadable` > `compound-only`
> `cooldown` > `arming` > `hold`.

`compound-only` is the subtle one. The early return needs *nothing* to be due,
compound included, so a cooled-down or still-arming vault with a sweep due runs
on through the gates and exits at the compound branch — where a gate failure is
only ever printed as `compound skipped: …`. Such records carry
`cooldown.skipped` and the arming dwell as fields, set `gate.via =
'compound-skipped'`, and still count as a `gate-blocked` **standing**, so a
lockout that shows up only on compound-due cycles forms one episode instead of a
stutter.

### Redaction

Every string that leaves the process is scrubbed **by value**, never by shape:

- the signing key itself, in either case, with or without the `0x`;
- `RPC_URL` / `INDEXER_URL`, replaced by their host;
- any `//user:pass@` userinfo, plus the `url="…"` / `requestBody="…"` fragments
  ethers v5 embeds in its `SERVER_ERROR` messages.

A 64-hex *shape* rule would be wrong everywhere but `/config`: tx hashes are
64-hex too, and `✓ rebalanced — 0x…` has to survive. `/config` is the one body
asserted to carry no 64-hex run at all.

`stdout` is untouched: `docker logs` stays byte-identical whether or not the
listener is running.

## Deploying it (Docker Swarm / Swarmpit)

Running the keeper from a laptop is fine for a demo and useless for anything else —
it stops rebalancing the moment the lid closes. `Dockerfile` and
`deploy/lark4.stack.yml` package it as a swarm service alongside the other bots on
`lark`.

**Build for the target architecture, not yours.** The `lark` swarm host is
`x86_64`; an image built natively on Apple Silicon is `arm64` and dies on the node
with `exec format error` — which surfaces as a service that restarts forever with
no useful log.

```sh
cd keeper
docker buildx build --platform linux/amd64 -t <ns>/gamma-keeper:lark4 --push .
```

Then deploy the stack (Swarmpit API, token in `~/.config/swarmpit/token`):

```sh
python3 -c "import json;print(json.dumps({'name':'gamma-keeper','spec':{'compose':open('deploy/lark4.stack.yml').read()}}))" > /tmp/p.json
curl -s -X POST -H "Authorization: Bearer $(cat ~/.config/swarmpit/token)" \
     -H 'Content-Type: application/json' --data-binary @/tmp/p.json \
     https://swarmpit.lark.hydration.cloud/api/stacks/gamma-keeper
```

Sanity-check the image before pushing — it needs no chain writes:

```sh
docker run --rm --platform linux/amd64 -e RPC_URL=… -e PRIVATE_KEY=… -e VAULT=… \
  -e ENTRYPOINT=proxy -e REBALANCE_PROXY=… -e DRY_RUN=true \
  <ns>/gamma-keeper:lark4 npm run smoke
```

### Two things to get right

**`tsx` is a runtime dependency here.** The keeper runs its TypeScript directly
rather than being compiled, so the image must `npm ci` *with* devDependencies.
Setting `NODE_ENV=production` before the install drops `tsx` and the container
starts and immediately fails to resolve its entrypoint.

**The key in the stack file is visible.** Swarmpit renders stack environment in
its API and UI, so `deploy/lark4.stack.yml` may carry Anvil #0 — a publicly
published test key worth nothing — and nothing else. A key with real authority
belongs in a docker secret read from `/run/secrets`, never in `environment:`.
Model B limits the blast radius regardless: the stack key is only the *rebalancer*,
bounded on-chain by `minInterval` / `maxTranslation` / `maxWidth`, and revocable
via `RebalanceProxy.setRebalancer` without touching vault ownership.
