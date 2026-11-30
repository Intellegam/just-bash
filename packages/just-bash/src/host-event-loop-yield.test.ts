import { beforeAll, describe, expect, it } from "vitest";
import { Bash } from "./Bash.js";
import { InMemoryFs } from "./fs/in-memory-fs/index.js";

// The commands aim for 50 ms, but the full suite's parallel CPU load
// stretches each slice; without parks the gap is the whole 1,500 ms run.
const MAX_GAP_MS = 600;
const DEADLINE_MS = 1_500;
const TEST_TIMEOUT_MS = 30_000;

// Which layer reports a deadline or abort (the command or the dispatch
// around it) is best effort, so the tests pin the exit status and the kind of
// diagnostic, not its exact site.
const DEADLINE_DIAGNOSTIC =
  /^bash: [\w-]+ exceeded (?:its )?execution deadline(?: \(\d+ms\))?\n$/;
const ABORT_DIAGNOSTIC = /^bash: [\w-]+ aborted\n$/;

const LIMITS = {
  maxLoopIterations: 1_000_000_000,
  maxCommandCount: 1_000_000_000,
  maxAwkIterations: 1_000_000_000,
};

// Each line holds every literal of BACKTRACKING_PATTERN, so the whole-file
// prefilter admits the file and the regex backtracks through the line before
// failing.
const LINE = `alpha ${"x".repeat(60)} beta omega 7`;
const BACKTRACKING_PATTERN = "alpha.*beta.*omega [0-9]+x";
const HIT_PATTERN = "hit [0-9]+-[0-9]+";

function tree(dirs: number, filesPerDir: number, linesPerFile: number) {
  const files: Record<string, string> = Object.create(null);
  const lines = `${LINE}\n`.repeat(linesPerFile);
  for (let d = 0; d < dirs; d++) {
    for (let f = 0; f < filesPerDir; f++) {
      const name = String(f).padStart(3, "0");
      files[`/data/d${d}/f${name}.txt`] =
        `${lines}hit ${d}-${f} hit ${f}-${d}\n`;
    }
  }
  return files;
}

function bashOver(files: Record<string, string>, maxExecutionTimeMs: number) {
  return new Bash({
    fs: new InMemoryFs(files),
    defenseInDepth: true,
    executionLimits: { ...LIMITS, maxExecutionTimeMs },
  });
}

/**
 * Run `work` while a 10 ms heartbeat and a one-shot 50 ms timer, both
 * scheduled just before it starts, watch the host event loop.
 */
async function observeHostLoop<T>(work: () => Promise<T>) {
  let pending = true;
  let timerFiredWhilePending = false;
  let ticksWhilePending = 0;
  let maxGapMs = 0;
  const started = performance.now();
  let last = started;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
    if (pending) ticksWhilePending++;
  }, 10);
  const timer = setTimeout(() => {
    timerFiredWhilePending = pending;
  }, 50);
  try {
    const result = await work();
    pending = false;
    const settled = performance.now();
    maxGapMs = Math.max(maxGapMs, settled - last);
    return {
      result,
      maxGapMs,
      ticksWhilePending,
      timerFiredWhilePending,
      elapsedMs: settled - started,
    };
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timer);
  }
}

beforeAll(async () => {
  // Load every command used below, so a lazy import is not measured.
  await bashOver(tree(1, 2, 1), 60_000).exec(
    `grep -R -o x /data; rg -o x /data; awk '{ n++ }' /data/d0/f000.txt`,
  );
});

// About 12 ms to scan each file, so a batch of 50 scanned without a park
// between its files would block for over half a second.
const SEARCH_TREE = tree(10, 100, 300);

describe("host event loop during long commands", () => {
  it.each([
    [
      "grep -R over a thousand files",
      SEARCH_TREE,
      `grep -R -c -E '${BACKTRACKING_PATTERN}' /data`,
    ],
    [
      "rg over a thousand files",
      SEARCH_TREE,
      `rg -c '${BACKTRACKING_PATTERN}' /data`,
    ],
    [
      "an awk loop over input records",
      { "/in.txt": "record\n".repeat(200_000) },
      `awk '{ for (i = 0; i < 1000; i++) n++ } END { print n }' /in.txt`,
    ],
    [
      "a bash arithmetic for loop",
      {},
      "for ((i = 0; i < 1000000000; i++)); do :; done",
    ],
  ])(
    "keeps host timers on time during %s",
    async (_workload, files, script) => {
      const bash = bashOver(files, DEADLINE_MS);

      const seen = await observeHostLoop(() => bash.exec(script));

      expect(seen.result).toMatchObject({ stdout: "", exitCode: 124 });
      expect(seen.result.stderr).toMatch(DEADLINE_DIAGNOSTIC);
      expect(seen.timerFiredWhilePending).toBe(true);
      expect(seen.maxGapMs).toBeLessThan(MAX_GAP_MS);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops grep -R when a host timer aborts the signal",
    async () => {
      // Without the deadline, this search runs for several seconds.
      const bash = bashOver(SEARCH_TREE, 60_000);
      const controller = new AbortController();
      const abort = setTimeout(() => controller.abort(), 200);

      try {
        const seen = await observeHostLoop(() =>
          bash.exec(`grep -R -c -E '${BACKTRACKING_PATTERN}' /data`, {
            signal: controller.signal,
          }),
        );

        expect(seen.result).toMatchObject({ stdout: "", exitCode: 124 });
        expect(seen.result.stderr).toMatch(ABORT_DIAGNOSTIC);
        expect(seen.elapsedMs).toBeLessThan(1_000);
        expect(seen.maxGapMs).toBeLessThan(MAX_GAP_MS);
      } finally {
        clearTimeout(abort);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ["grep", `grep -R -o -E '${BACKTRACKING_PATTERN}|${HIT_PATTERN}' /data`],
    ["rg", `rg --sort path -o '${BACKTRACKING_PATTERN}|${HIT_PATTERN}' /data`],
  ])(
    "keeps %s output in file order across parks",
    async (_command, script) => {
      // About a second of work here, far beyond the 50 ms before a park.
      const files = tree(20, 100, 10);
      const expected = Object.keys(files)
        .sort()
        .map((path) => {
          const [, d, f] = /d(\d+)\/f(\d+)/.exec(path) ?? [];
          const [dir, file] = [Number(d), Number(f)];
          return `${path}:hit ${dir}-${file}\n${path}:hit ${file}-${dir}\n`;
        })
        .join("");

      const seen = await observeHostLoop(() =>
        bashOver(files, 60_000).exec(script),
      );

      expect(seen.result).toMatchObject({
        stdout: expected,
        stderr: "",
        exitCode: 0,
      });
      // The run parked at least once, so the order survived a park.
      expect(seen.ticksWhilePending).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS,
  );
});
