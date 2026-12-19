import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chain } from '../src/chain';
import { startKeeper } from '../src/keeper';
import { Watchdog, liveness } from '../src/watchdog';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  liveness.uninstall();
  vi.restoreAllMocks();
});

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (secs: number) => (t += secs * 1000) };
}

describe('Watchdog', () => {
  it('stays quiet while cycles complete', () => {
    const c = clock();
    const onStall = vi.fn();
    const w = new Watchdog({ stallSecs: 900, now: c.now, onStall });
    for (let b = 1; b <= 100; b++) {
      c.advance(60);
      w.head(b);
      w.progress(b);
      expect(w.check()).toBeNull();
    }
    expect(onStall).not.toHaveBeenCalled();
  });

  it('fires once a cycle has been stuck past the limit, and names where', () => {
    const c = clock();
    const onStall = vi.fn();
    const w = new Watchdog({ stallSecs: 900, now: c.now, onStall });
    w.progress(41);
    w.at('#42 aDOT/HOLLAR');
    // blocks keep arriving — and are dropped because the cycle is busy
    for (let i = 0; i < 449; i++) {
      c.advance(2);
      w.head(43 + i);
    }
    expect(w.check()).toBeNull(); // 898s
    c.advance(2);
    w.head(500);
    const msg = w.check();
    expect(msg).toMatch(/STALL: no keeper cycle completed for 900s/);
    expect(msg).toMatch(/last completed #41/);
    expect(msg).toMatch(/last block heard #500 0s ago/);
    expect(msg).toMatch(/stuck at "#42 aDOT\/HOLLAR" for 900s/);
    expect(onStall).toHaveBeenCalledTimes(1);
    c.advance(60);
    expect(w.check()).toBeNull(); // at most once
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('fires when blocks stop arriving altogether', () => {
    const c = clock();
    const onStall = vi.fn();
    const w = new Watchdog({ stallSecs: 900, now: c.now, onStall });
    w.head(7);
    w.progress(7);
    c.advance(901);
    expect(w.check()).toMatch(/last block heard #7 901s ago; stuck at "idle"/);
  });

  it('covers a startup that never finishes', () => {
    const c = clock();
    const onStall = vi.fn();
    const w = new Watchdog({ stallSecs: 300, now: c.now, onStall });
    w.at('startup');
    c.advance(300);
    expect(w.check()).toMatch(/no block heard; stuck at "startup"/);
  });

  it('STALL_EXIT_SECS=0 is off', () => {
    const c = clock();
    const onStall = vi.fn();
    const w = new Watchdog({ stallSecs: 0, now: c.now, onStall }).start();
    c.advance(10 ** 6);
    expect(w.check()).toBeNull();
    expect(onStall).not.toHaveBeenCalled();
    w.stop();
  });

  it('runs on its own timer', () => {
    vi.useFakeTimers();
    try {
      const onStall = vi.fn();
      const w = new Watchdog({ stallSecs: 60, checkEveryMs: 1000, onStall }).start();
      vi.advanceTimersByTime(59_000);
      expect(onStall).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2_000);
      expect(onStall).toHaveBeenCalledTimes(1);
      w.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('startKeeper + watchdog', () => {
  // the 2026-12-14 shape: one await in the cycle never settles, `busy` stays
  // true, every later block returns early, and nothing is ever logged again
  function hangingChain(): { chain: Chain; fire: (n: number) => Promise<void> } {
    let handler: (n: number) => Promise<void> = async () => {};
    let calls = 0;
    const provider = {
      on: (_ev: string, fn: (n: number) => Promise<void>) => {
        handler = fn;
      },
      // first cycle completes, the second hangs forever
      getBlock: () => (++calls === 1 ? Promise.resolve({ timestamp: 1 }) : new Promise(() => {})),
    };
    return { chain: { provider } as unknown as Chain, fire: (n) => handler(n) };
  }

  it('a hung cycle stops progress, and the watchdog reports where it hung', async () => {
    const c = clock();
    const onStall = vi.fn();
    const w = liveness.install(new Watchdog({ stallSecs: 900, now: c.now, onStall }));
    const f = hangingChain();
    // evaluate() needs a real vault; an empty vault list still exercises the loop
    await startKeeper(f.chain, []);

    await f.fire(1); // completes
    void f.fire(2); // hangs in getBlock
    await Promise.resolve();
    for (let b = 3; b < 500; b++) {
      c.advance(2);
      await f.fire(b); // dropped: busy
    }
    const msg = w.check();
    expect(msg).toMatch(/last completed #1/);
    expect(msg).toMatch(/stuck at "#2 getBlock"/);
    expect(msg).toMatch(/last block heard #499/);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('a cycle that throws is not progress', async () => {
    const c = clock();
    const onStall = vi.fn();
    const w = liveness.install(new Watchdog({ stallSecs: 900, now: c.now, onStall }));
    let handler: (n: number) => Promise<void> = async () => {};
    const provider = {
      on: (_ev: string, fn: (n: number) => Promise<void>) => {
        handler = fn;
      },
      getBlock: () => Promise.reject(new Error('timeout')),
    };
    await startKeeper({ provider } as unknown as Chain, []);
    for (let b = 1; b <= 460; b++) {
      c.advance(2);
      await handler(b);
    }
    expect(w.check()).toMatch(/STALL/);
  });
});
