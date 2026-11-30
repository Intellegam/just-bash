import { describe, expect, it } from "vitest";
import { Bash } from "./Bash.js";
import { InMemoryFs } from "./fs/in-memory-fs/index.js";

const TEST_TIMEOUT_MS = 30_000;
const BACKTRACKING_PATTERN = "alpha.*beta.*omega [0-9]+x";

/**
 * Block the host for `ms` in a check-phase callback queued `afterMs` from
 * now. A command that parked earlier in the same loop turn resumes only in
 * the next turn, after that turn's timers, so anything due by the end of the
 * block (the deadline, a `timeout`) fires while the command is still parked.
 */
function blockHostWhileParked(afterMs: number, ms: number) {
  return setTimeout(() => {
    setImmediate(() => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        // Busy-wait: the point is to hold the event loop.
      }
    });
  }, afterMs);
}

/** awk's flush of pending output to `/out` never settles. */
class NeverAppendingFs extends InMemoryFs {
  override appendFile(path: string, content: string): Promise<void> {
    if (path === "/out") return new Promise(() => {});
    return super.appendFile(path, content);
  }
}

describe("cancellation that lands while a command is parked", () => {
  it(
    "lets awk report its own deadline and keep its pending file output",
    async () => {
      const fs = new InMemoryFs();
      const bash = new Bash({
        fs,
        defenseInDepth: true,
        executionLimits: {
          maxExecutionTimeMs: 400,
          maxAwkIterations: 1_000_000_000,
        },
      });
      await bash.exec("awk 'BEGIN {}'");
      // Runs once awk parks again, at about 150-200 ms, and holds the loop
      // past the 400 ms deadline.
      const block = blockHostWhileParked(100, 300);

      try {
        const result = await bash.exec(
          `awk 'BEGIN { print "kept" >> "/out"; for (i = 0; i < 1000000000; i++) n++ }'`,
        );

        expect(result).toMatchObject({
          stdout: "",
          stderr: "bash: awk exceeded execution deadline (400ms)\n",
          exitCode: 124,
        });
        expect(await fs.readFile("/out")).toBe("kept\n");
      } finally {
        clearTimeout(block);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ["with -c", "-c"],
    // A matching file hands its lease to the batch for the JSON pass, so a
    // file that finished before another is cancelled still holds one.
    ["with --json", "--json"],
  ])(
    "lets rg release its file leases when a timeout stops it %s",
    async (_mode, flag) => {
      // Each file takes about 30 ms to scan, so rg parks between files while
      // files of its batch still hold their live-byte leases.
      const content = `${`alpha ${"x".repeat(300)} beta omega 7\n`.repeat(100)}alpha beta omega 7x\n`;
      const files: Record<string, string> = Object.create(null);
      for (let f = 0; f < 10; f++) files[`/r/f${f}.txt`] = content;
      // Room for one run's leases (twice each file's size), not for a leak.
      const maxLiveBytes = 10 * content.length * 2 + 20_000;
      const bash = new Bash({
        fs: new InMemoryFs(files),
        defenseInDepth: true,
        executionLimits: { maxExecutionTimeMs: 60_000, maxLiveBytes },
      });

      const result = await bash.exec(
        `timeout 0.1 rg ${flag} '${BACKTRACKING_PATTERN}' /r >/dev/null; echo "first $?"
         rg ${flag} '${BACKTRACKING_PATTERN}' /r >/dev/null; echo "second $?"`,
      );

      expect(result).toMatchObject({
        stdout: "first 124\nsecond 0\n",
        stderr: "",
        exitCode: 0,
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "revokes a command at the deadline without waiting on a parked sibling",
    async () => {
      // xargs -P 2 runs sleep and awk at once. Only awk is parked when the
      // deadline passes, so xargs and sleep are revoked on time instead of
      // getting the parked command's cleanup interval.
      const graceMs = 1_000;
      const bash = new Bash({
        fs: new InMemoryFs(),
        defenseInDepth: true,
        executionLimits: {
          maxExecutionTimeMs: 400,
          maxExtensionCleanupTimeMs: graceMs,
          maxAwkIterations: 1_000_000_000,
        },
      });
      await bash.exec("awk 'BEGIN {}'; xargs < /dev/null");
      const block = blockHostWhileParked(100, 300);

      try {
        const started = performance.now();
        const result = await bash.exec(
          `printf '%s\\n' sleep awk | xargs -P 2 -I CMD bash -c 'if [ CMD = sleep ]; then sleep 5; else awk "BEGIN { for (i = 0; i < 1000000000; i++) n++ }"; fi'`,
        );
        const elapsedMs = performance.now() - started;

        expect(result).toMatchObject({
          stdout: "",
          stderr: "bash: xargs exceeded its execution deadline\n",
          exitCode: 124,
        });
        expect(elapsedMs).toBeLessThan(400 + graceMs / 2);
      } finally {
        clearTimeout(block);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "waits one cleanup interval in all for a parked command that never settles",
    async () => {
      const graceMs = 500;
      const bash = new Bash({
        fs: new NeverAppendingFs(),
        defenseInDepth: true,
        executionLimits: {
          maxExecutionTimeMs: 400,
          maxExtensionCleanupTimeMs: graceMs,
          maxAwkIterations: 1_000_000_000,
        },
      });
      await bash.exec("awk 'BEGIN {}'");
      // Parks awk across the deadline, so dispatch lets it resume; its flush
      // of the pending output then never settles.
      const block = blockHostWhileParked(100, 300);

      try {
        const started = performance.now();
        const result = await bash.exec(
          `awk 'BEGIN { print "lost" >> "/out"; for (i = 0; i < 1000000000; i++) n++ }'`,
        );
        const elapsedMs = performance.now() - started;

        expect(result).toMatchObject({
          stdout: "",
          stderr: "bash: awk exceeded its execution deadline\n",
          exitCode: 124,
        });
        // The block ends by about 500 ms; two intervals would end past 1,000.
        expect(elapsedMs).toBeLessThan(500 + graceMs + 250);
      } finally {
        clearTimeout(block);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
