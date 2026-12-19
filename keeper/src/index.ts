import { ethers } from 'ethers';
import { loadKeeperConfig, resolveDwellSecs, type GlobalConfig } from './config';
import {
  createChain,
  createVaultContext,
  disambiguateTags,
  measureBlockTimeSecs,
  readProxyCaps,
  type VaultCtx,
} from './chain';
import { initialState, startKeeper } from './keeper';
import { log } from './log';
import { startStatus, status } from './status';
import { isMmFeed } from './oracle';
import { Watchdog, liveness } from './watchdog';

async function main(): Promise<void> {
  installProcessHandlers();

  // A config error is fatal for the whole process, by design: it is operator
  // error, and half a keeper is worse than none. Runtime errors are the
  // opposite — per vault and non-fatal (see startKeeper).
  const { global, vaults: cfgs } = loadKeeperConfig();

  // armed before the first RPC call: a startup that hangs is a stall too
  liveness.install(new Watchdog({ stallSecs: global.STALL_EXIT_SECS })).start();
  liveness.at('startup');

  const chain = createChain(global);

  // Measured once, shared: only used to translate the deprecated DWELL_BLOCKS.
  const blockTimeSecs = await measureBlockTimeSecs(chain.provider);

  globalBanner(global, cfgs.length, blockTimeSecs);

  const vaults: VaultCtx[] = [];
  for (const cfg of cfgs) vaults.push(await createVaultContext(chain, cfg, blockTimeSecs));
  disambiguateTags(vaults);

  for (const v of vaults) {
    vaultBanner(v, blockTimeSecs);
    await validateRoles(v);
    v.state = await initialState(v);
  }

  await startKeeper(chain, vaults);
  liveness.progress();

  // after the block subscription, and never fatal: no listener is a working
  // keeper, a keeper that will not start is not
  try {
    startStatus(global, chain, vaults, { blockTimeSecs });
  } catch (e: any) {
    log(`warn: status listener not started (${e?.message ?? e})`);
  }
}

function globalBanner(cfg: GlobalConfig, vaultCount: number, blockTimeSecs: number): void {
  log(`Gamma keeper — ${vaultCount} vault${vaultCount === 1 ? '' : 's'}, one signer, one nonce`);
  log(`  rpc          ${cfg.RPC_URL}  (~${blockTimeSecs.toFixed(2)}s/block)`);
  log(`  gas          limit ${cfg.GAS_LIMIT}, +${cfg.GAS_PRICE_MARKUP_PCT}% over eth_gasPrice, floor ${cfg.GAS_FLOOR_WEI} wei`);
  log(`  tx           ${cfg.CONFIRMATIONS} confirmations, poll ${cfg.POLL_INTERVAL_MS}ms, lookback ${cfg.STARTUP_LOOKBACK_BLOCKS} blocks`);
  log(`  indexer      ${cfg.INDEXER_URL ?? 'off'}`);
  log(`  watchdog     ${cfg.STALL_EXIT_SECS ? `exit after ${cfg.STALL_EXIT_SECS}s without a completed cycle` : 'OFF — a wedged cycle will hang the keeper silently'}`);
  log(`  status       ${cfg.STATUS_PORT ? `:${cfg.STATUS_PORT} (overlay only)` : 'off'}`);
  log(`  mode         ${cfg.DRY_RUN ? 'DRY_RUN (no tx)' : 'LIVE'}`);
}

// Per vault, because with several of them the interleaved per-block output is
// only readable if the reader already knows what each tag was configured with.
function vaultBanner(ctx: VaultCtx, blockTimeSecs: number): void {
  const { cfg } = ctx;
  const model = cfg.ENTRYPOINT === 'proxy' ? 'Model B (RebalanceProxy — bounded rebalancer key)' : 'Model A (signs as vault owner)';
  const dwell = resolveDwellSecs(cfg, blockTimeSecs);

  ctx.log(`vault        ${cfg.VAULT} — ${model}`);
  ctx.log(`  pool         ${ctx.pool.address}  (${ctx.symbol0}/${ctx.symbol1}, spacing ${ctx.tickSpacing})`);
  ctx.log(`  signer       ${ctx.chain.signer.address}`);
  ctx.log(`  vault.owner  ${ctx.owner}`);
  ctx.log(`  feeRecipient ${ctx.feeRecipient}`);
  ctx.log(`  strategy     base ±${cfg.BASE_HALF_WIDTH_MULT}×spacing, trigger >${cfg.REBALANCE_THRESHOLD_MULT}×spacing, limit ${cfg.LIMIT_WIDTH_MULT}×spacing`);
  ctx.log(
    `  fold         ${
      cfg.FOLD_ENABLED
        ? `ON — bank a >=${(cfg.FOLD_MIN_SHARE * 100).toFixed(0)}% mixed limit into the base (limit >= ${(cfg.FOLD_MIN_LIMIT_SHARE * 100).toFixed(0)}% of NAV)`
        : 'off — a traversed limit is only re-placed by refresh/re-center'
    }`,
  );
  ctx.log(`  gates        twap ${cfg.TWAP_ENABLED ? `on (${cfg.TWAP_WINDOW_SECS}s, maxDev ${cfg.MAX_DEV_TICKS})` : 'OFF'}, dwell ${dwell.secs}s, minInterval ${cfg.MIN_INTERVAL_SECS}s`);
  ctx.log(`  oracle       ${cfg.ORACLE_ENABLED ? `${cfg.ORACLE_FEED0}${ctx.oracle && isMmFeed(ctx.oracle.feed0) ? ` (MM, asset ${ctx.oracle.feed0.asset})` : ''}${cfg.ORACLE_FEED1 ? ` / ${cfg.ORACLE_FEED1}` : ' (token1 = USD side)'} (maxDev ${cfg.ORACLE_MAX_DEV_TICKS}, maxAge ${cfg.ORACLE_MAX_AGE_SECS}s)` : 'off'}`);
  ctx.log(`  mins         ${cfg.MINS_TOLERANCE_BPS} bps tolerance`);
  ctx.log(
    `  re-anchor    ${
      cfg.REANCHOR_ENABLED
        ? `on — swap spot to the oracle past ${cfg.ORACLE_MAX_DEV_TICKS} ticks (max ${cfg.REANCHOR_MAX_TICKS}), ` +
          `budget ${cfg.REANCHOR_MAX_IN0}/${cfg.REANCHOR_MAX_IN1} raw, >=${cfg.REANCHOR_MIN_INTERVAL_SECS}s apart`
        : 'off'
    }`,
  );
  if (ctx.reanchor) {
    ctx.reanchor.sides.forEach((s, i) => {
      const sym = i === 0 ? ctx.symbol0 : ctx.symbol1;
      ctx.log(
        `    ${sym}: asset ${s.assetId ?? '?'}, ED ${s.ed?.toString() ?? '?'}` +
          `${s.wrap ? `, wraps ${s.wrap.underlying.address}` : ''}` +
          `${s.gasRoute ? `, gas route from asset ${cfg.REANCHOR_GAS_ASSET}` : ', no gas route'}` +
          `${s.unresolved ? ' (a lookup failed, retried hourly)' : ''}`,
      );
    });
  }
  ctx.log(`  compound     ${cfg.COMPOUND_ENABLED ? `every ${cfg.COMPOUND_INTERVAL_SECS}s via Admin ${cfg.ADMIN_ADDRESS}, bounded` : 'off'}`);

  // Loud on purpose. DWELL_BLOCKS silently meant a different length of time
  // every time the chain's block time or the keeper's cycle cost changed.
  if (dwell.derived) {
    ctx.log(`  ⚠ dwell      ${dwell.note}`);
  }
  if (!cfg.TWAP_ENABLED) {
    ctx.log('  ⚠ TWAP gate OFF — the band follows raw spot. Local/throwaway chains only.');
  }
  if (!cfg.ORACLE_ENABLED) {
    ctx.log('  ⚠ external oracle clamp OFF — the pool is its own only price reference.');
  }
  if (cfg.COMPOUND_ENABLED && cfg.COMPOUND_INTERVAL_SECS > 3600) {
    ctx.log(
      `  ⚠ COMPOUND_INTERVAL_SECS=${cfg.COMPOUND_INTERVAL_SECS} is long. Each sweep tips the whole\n` +
        '    idle balance into the pool at once, and what a sandwich can extract scales with\n' +
        '    that pile. Prefer minutes.',
    );
  }
}

// Fail fast on a misconfigured access model: a keeper that can never land a tx
// should say so at startup, not silently log preflight reverts forever. Runs
// per vault — one vault's broken roles say nothing about the others'.
async function validateRoles(ctx: VaultCtx): Promise<void> {
  const signer = ctx.chain.signer.address.toLowerCase();

  // the ⚠ lines below print exactly as before and are ALSO kept as data: they
  // scroll away in a week-old log, and the fleet view has to show a deadlock.
  const warnings: string[] = [];
  const warn = (msg: string) => {
    warnings.push(msg);
    ctx.log(`  ⚠ ${msg}`);
  };
  let rebalancerOk = true;
  let adminOk = true;
  let exempted = false;
  let deadlock = false;

  if (ctx.proxy) {
    const [rebalancer, admin] = await Promise.all([
      ctx.proxy.rebalancers(ctx.vault.address),
      ctx.proxy.admins(ctx.vault.address),
    ]);
    const caps = await readProxyCaps(ctx.proxy, ctx.vault.address);
    ctx.log(`  proxy        ${ctx.proxy.address}`);
    ctx.log(`  proxy caps   maxTranslation ${caps.maxTranslation}, maxWidth ${caps.maxWidth}, minInterval ${caps.minIntervalSecs}s${caps.exempted ? ' (vault EXEMPTED — caps not enforced)' : ''}`);
    if (rebalancer.toLowerCase() !== signer) {
      rebalancerOk = false;
      warn(`signer is NOT the proxy's rebalancer for this vault (${rebalancer}) — every call will revert "only rebalancer".`);
    }
    if (admin === ethers.constants.AddressZero) {
      adminOk = false;
      warn('no Admin set on the proxy for this vault — RebalanceProxy.rebalance will revert.');
    } else if (admin.toLowerCase() !== ctx.owner.toLowerCase()) {
      adminOk = false;
      warn(`vault.owner (${ctx.owner}) is not the proxy's Admin (${admin}) — the Admin must own the vault.`);
    }
    if (caps.exempted) {
      exempted = true;
      warn('vault is exempted on the proxy: translation/width caps are NOT enforced on-chain.');
    }

    // A configured band width the proxy's maxWidth can never accept would make
    // the keeper skip every block forever. Catch it here rather than in a log
    // line that scrolls past once a block.
    if (!caps.exempted) {
      const [lower, upper] = await Promise.all([ctx.vault.baseLower(), ctx.vault.baseUpper()]);
      const currentWidth = upper - lower;
      const targetWidth = 2 * ctx.cfg.BASE_HALF_WIDTH_MULT * ctx.tickSpacing + ctx.tickSpacing;
      const delta = Math.abs(targetWidth - currentWidth);
      if (delta > caps.maxWidth) {
        deadlock = true;
        warn(
          `DEADLOCK: band width ${currentWidth} -> ${targetWidth} is a change of ${delta}, ` +
            `over the proxy's maxWidth ${caps.maxWidth}. Every rebalance will be skipped.`,
        );
        ctx.log(
          `    Fix: set BASE_HALF_WIDTH_MULT to ~${Math.round((currentWidth - ctx.tickSpacing) / (2 * ctx.tickSpacing))}, ` +
            `or have governance raise maxWidth to >= ${delta} (RebalanceProxy.setCustomDiffWidth).`,
        );
      }
    }
  } else if (ctx.owner.toLowerCase() !== signer) {
    rebalancerOk = false;
    warn('signer is NOT the vault owner — rebalance() is onlyOwner and will revert.');
    ctx.log('    Set PRIVATE_KEY to the owner key, or transferOwnership() to the signer.');
  }

  ctx.roles = { rebalancerOk, adminOk, exempted, deadlock, warnings };
}

// last resort, never relied on: hooks, tees and the listener are never-throw by
// construction. exiting on a stray rejection would lose dwell, regime, the
// price trail and lastCompoundTs, which costs more than a logged line — so an
// uncaught throw is counted into /status instead, and a keeper that is alive
// but has thrown is visible rather than silent. registered from main() so
// importing this module never installs process-wide handlers.
function installProcessHandlers(): void {
  process.on('unhandledRejection', (e: any) => {
    status.fatal();
    log(`unhandled rejection: ${e?.stack ?? e?.message ?? e}`);
  });
  process.on('uncaughtException', (e: any) => {
    status.fatal();
    log(`uncaught exception: ${e?.stack ?? e?.message ?? e}`);
  });
}

main().catch((e) => {
  log(`fatal: ${e?.stack ?? e?.message ?? e}`);
  process.exit(1);
});
