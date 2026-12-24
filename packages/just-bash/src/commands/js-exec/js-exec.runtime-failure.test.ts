import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bash } from "../../Bash.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs a script whose tool call breaks the worker that is running it. */
async function execBreakingWorker(
  breakWorker: (worker: Worker) => void,
  onRuntimeFailure = vi.fn(),
) {
  const postMessage = vi.spyOn(Worker.prototype, "postMessage");
  const bash = new Bash({
    onRuntimeFailure,
    javascript: {
      asyncTools: true,
      invokeTool: () => {
        breakWorker(postMessage.mock.contexts.at(-1) as Worker);
        return new Promise<string>(() => {});
      },
    },
  });
  const result = await bash.exec(`js-exec -c "await tools.hold({})"`);
  return { result, onRuntimeFailure };
}

describe("js-exec runtime failures", () => {
  it("rejects exec() with an exception of the callback", async () => {
    const error = new Error("host callback failed");

    await expect(
      execBreakingWorker(
        (worker) => void worker.terminate(),
        vi.fn(() => {
          throw error;
        }),
      ),
    ).rejects.toBe(error);
  });

  it("reports a worker that exited before completion", async () => {
    const { result, onRuntimeFailure } = await execBreakingWorker((worker) => {
      void worker.terminate();
    });

    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr:
        "js-exec: JavaScript runtime worker exited before completion with code 1.\n",
    });
    expect(onRuntimeFailure).toHaveBeenCalledOnce();
  });

  it("reports a worker that broke the protocol", async () => {
    const { result, onRuntimeFailure } = await execBreakingWorker((worker) => {
      worker.emit("message", { type: "unknown" });
    });

    expect(result).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: "js-exec: Invalid worker-to-main worker protocol message.\n",
    });
    expect(onRuntimeFailure).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "an error posing as a runtime failure",
      `const e = new Error('JavaScript runtime worker exited before completion with code 1.'); e.code = 'RUN_PROTOCOL_ERROR'; e.stack = ''; throw e`,
      "js-exec: JavaScript runtime worker exited before completion with code 1.\n",
    ],
    [
      "an error whose code a stack hook set",
      `Error.prepareStackTrace = (e) => { Object.defineProperty(e, 'code', { value: 'RUN_PROTOCOL_ERROR' }); }; return () => {};`,
      "js-exec: property is not configurable\n",
    ],
    [
      "an oversized error",
      `const C = function (x) { x(() => { throw String.fromCharCode(1).repeat(20000); }, () => {}); }; const p = Promise.resolve(); Object.defineProperty(p, 'constructor', { value: { [Symbol.species]: C } }); p.then(() => {});`,
      "js-exec: JavaScript runtime worker error exceeds the result size limit.\n",
    ],
  ])("does not report %s", async (_label, source, stderr) => {
    const onRuntimeFailure = vi.fn();
    const bash = new Bash({ javascript: true, onRuntimeFailure });

    const result = await bash.exec(`js-exec -c "${source}"`);

    expect(result).toMatchObject({ exitCode: 1, stdout: "", stderr });
    expect(onRuntimeFailure).not.toHaveBeenCalled();
  });
});
