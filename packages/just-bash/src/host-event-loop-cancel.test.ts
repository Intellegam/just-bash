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

  it(
    "lets rg release its file leases when a timeout stops it",
    async () => {
      // Each file takes about 30 ms to scan, so rg parks between files while
      // the unscanned ones of its batch still hold their live-byte leases.
      const content = `alpha ${"x".repeat(300)} beta omega 7\n`.repeat(100);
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
        `timeout 0.1 rg -c '${BACKTRACKING_PATTERN}' /r; echo "first $?"
         rg -c '${BACKTRACKING_PATTERN}' /r; echo "second $?"`,
      );

      expect(result).toMatchObject({
        stdout: "first 124\nsecond 1\n",
        stderr: "",
        exitCode: 0,
      });
    },
    TEST_TIMEOUT_MS,
  );
});
