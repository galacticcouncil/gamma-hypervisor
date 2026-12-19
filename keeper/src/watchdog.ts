import { log } from './log';

/**
 * Liveness watchdog: exit when no keeper cycle has completed for too long.
 *
 * The block listener is guarded by a global `busy` flag, so one await inside a
 * cycle that never settles (an RPC read ethers keeps re-polling, a dropped tx
 * that never produces a receipt) silences every later block too. The process
 * stays up, so the orchestrator sees it healthy and nothing restarts it — on
 * 2026-12-14 that froze all five vaults for 4.5 days with not one log line.
 *
 * Exiting loses in-memory dwell, regime and price trail. That costs one dwell
 * period; a wedged keeper costs every rebalance until a human notices.
 *
 * Progress = a completed cycle. Blocks arriving is not progress (they are
 * dropped while busy), and blocks NOT arriving is the same failure seen from
 * the other side — both end in no completed cycle.
 */
export interface WatchdogOpts {
  /** exit after this many seconds without a completed cycle; 0 = off */
  stallSecs: number;
  checkEveryMs?: number;
  now?: () => number;
  /** what to do on a stall; default logs and process.exit(1) */
  onStall?: (msg: string) => void;
}

export class Watchdog {
  private lastProgressMs: number;
  private lastCycleBlock: number | null = null;
  private lastHeadBlock: number | null = null;
  private lastHeadMs: number | null = null;
  private stage = 'startup';
  private stageSinceMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private fired = false;
  private readonly now: () => number;

  constructor(private readonly opts: WatchdogOpts) {
    this.now = opts.now ?? Date.now;
    this.lastProgressMs = this.now();
    this.stageSinceMs = this.lastProgressMs;
  }

  /** a block event arrived (whether or not it was evaluated) */
  head(blockNumber: number): void {
    this.lastHeadBlock = blockNumber;
    this.lastHeadMs = this.now();
  }

  /** what the cycle is awaiting right now — named in the stall line */
  at(stage: string): void {
    this.stage = stage;
    this.stageSinceMs = this.now();
  }

  /** a cycle completed, or startup finished */
  progress(blockNumber?: number): void {
    this.lastProgressMs = this.now();
    if (blockNumber !== undefined) this.lastCycleBlock = blockNumber;
    this.stage = 'idle';
    this.stageSinceMs = this.lastProgressMs;
  }

  /** the stall message if stalled, else null; fires onStall at most once */
  check(): string | null {
    const { stallSecs } = this.opts;
    if (!stallSecs || this.fired) return null;
    const now = this.now();
    const idle = Math.floor((now - this.lastProgressMs) / 1000);
    if (idle < stallSecs) return null;

    const heard =
      this.lastHeadBlock === null
        ? 'no block heard'
        : `last block heard #${this.lastHeadBlock} ${Math.floor((now - (this.lastHeadMs ?? now)) / 1000)}s ago`;
    const msg =
      `STALL: no keeper cycle completed for ${idle}s (limit STALL_EXIT_SECS=${stallSecs}); ` +
      `last completed #${this.lastCycleBlock ?? '-'}, ${heard}; ` +
      `stuck at "${this.stage}" for ${Math.floor((now - this.stageSinceMs) / 1000)}s — ` +
      'exiting so the orchestrator restarts a fresh process';
    this.fired = true;
    (this.opts.onStall ?? defaultOnStall)(msg);
    return msg;
  }

  start(): this {
    if (!this.opts.stallSecs || this.timer) return this;
    // not unref'd: the watchdog is the reason to stay alive if everything else wedges
    this.timer = setInterval(() => this.check(), this.opts.checkEveryMs ?? 15_000);
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function defaultOnStall(msg: string): void {
  log(msg);
  // stdout to a pipe/file is synchronous on Linux, so the line above is written
  process.exit(1);
}

// module-level hooks, same pattern as status: no-ops until installed, never throw
let current: Watchdog | null = null;

export const liveness = {
  install(w: Watchdog): Watchdog {
    current = w;
    return w;
  },
  uninstall(): void {
    current?.stop();
    current = null;
  },
  head(blockNumber: number): void {
    current?.head(blockNumber);
  },
  at(stage: string): void {
    current?.at(stage);
  },
  progress(blockNumber?: number): void {
    current?.progress(blockNumber);
  },
};
