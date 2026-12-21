import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { defineCommand } from "../../custom-commands.js";

const HOST_GROUP =
  "Object.getOwnPropertyNames(globalThis).find((k) => /^__jbHost_[0-9a-z]+$/.test(k))";

describe("js-exec tool context", () => {
  it("rejects a legacy pause config before running a script", () => {
    const javascript = { asyncTools: true, pause: { resume: {} } };
    expect(() => new Bash({ javascript })).toThrow(
      "javascript.pause is no longer supported",
    );
  });

  it.each([
    false,
    true,
  ])("passes request indexes and rejects interrupts with asyncTools=%s", async (asyncTools) => {
    const indexes: number[] = [];
    const bash = new Bash({
      javascript: {
        asyncTools,
        invokeTool: async (path, _args, _signal, call) => {
          indexes.push(call.requestIndex);
          if (path === "write") call.interrupt({});
          return '"ok"';
        },
      },
    });

    expect(
      await bash.exec(
        `js-exec -c "console.log(await tools.read({})); try { await tools.write({}) } catch (error) { console.log(error.message) }"`,
      ),
    ).toMatchObject({
      exitCode: 0,
      stderr: "",
      stdout: "ok\nThis script cannot pause for approval.\n",
    });
    expect(indexes).toHaveLength(2);
    expect(indexes.every((i) => Number.isSafeInteger(i) && i >= 0)).toBe(true);
    expect(indexes[1]).toBeGreaterThan(indexes[0] ?? Infinity);
  });

  it("keeps js-exec host options out of other commands", async () => {
    const peek = defineCommand("peek", async (_args, ctx) => ({
      exitCode: 0,
      stderr: "",
      stdout: `${"jsExecHost" in ctx}\n`,
    }));
    const bash = new Bash({
      customCommands: [peek],
      javascript: { asyncTools: true },
    });

    expect(await bash.exec("peek")).toMatchObject({
      exitCode: 0,
      stderr: "",
      stdout: "false\n",
    });
  });

  it("checks the synchronous tool binding's arguments", async () => {
    const paths: unknown[] = [];
    const bash = new Bash({
      javascript: {
        invokeTool: async (path) => {
          paths.push(path);
          return "";
        },
      },
    });

    expect(
      await bash.exec(
        `js-exec -c 'console.log(JSON.stringify(globalThis[${HOST_GROUP}].invokeTool(1, {})))'`,
      ),
    ).toMatchObject({
      exitCode: 0,
      stderr: "",
      stdout:
        '{"error":"Tool path and arguments must be strings","ok":false}\n',
    });
    expect(paths).toEqual([]);
  });
});
