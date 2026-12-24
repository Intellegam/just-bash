import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("grep operands with square brackets", () => {
  // Each bracketed name has a sibling that it matches when read as a glob.
  const files = {
    "/d/a [x].md": "needle literal\n",
    "/d/a x.md": "needle sibling\n",
    "/d/b [x] 1*.md": "needle literal\n",
    "/d/b x 12.md": "needle sibling\n",
    "/e/q?.md": "needle literal\n",
    "/e/qq.md": "needle sibling\n",
    "/f [y]/z.md": "needle literal\n",
    "/f y/z.md": "needle sibling\n",
  };
  const all = "/d/a [x].md\n/d/a x.md\n/d/b [x] 1*.md\n/d/b x 12.md\n";

  it.each([
    ["a quoted file", "grep needle '/d/a [x].md'", "needle literal\n"],
    [
      "a quoted folder",
      "grep -r needle '/f [y]'",
      "/f [y]/z.md:needle literal\n",
    ],
    [
      "a quoted file whose name also has a wildcard",
      "grep needle '/d/b [x] 1*.md'",
      "needle literal\n",
    ],
    ["each file of an unquoted glob once", "grep -l needle /d/*.md", all],
    [
      "each file from xargs once",
      "find /d -type f -print0 | xargs -0 grep -l needle",
      all,
    ],
    [
      "an unquoted bracket glob",
      "grep -h needle /d/a\\ [x].md",
      "needle sibling\n",
    ],
    [
      "every file of a glob that is also a file name",
      "grep -l needle /e/q?.md",
      "/e/q?.md\n/e/qq.md\n",
    ],
    ["a quoted glob", "grep -l needle '/d/*.md'", all],
    [
      "a quoted glob in a bracketed folder",
      "grep -h needle '/f [y]/*.md'",
      "needle literal\n",
    ],
  ])("searches %s", async (_label, command, stdout) => {
    const result = await new Bash({ files }).exec(command);
    expect(result).toMatchObject({ stdout, stderr: "", exitCode: 0 });
  });

  it.each([
    ["file", "grep needle '/d/a [xz].md'", "/d/a [xz].md"],
    ["folder", "grep -r needle '/f [yz]'", "/f [yz]"],
  ])("reports a missing %s instead of searching its sibling", async (_label, command, path) => {
    const result = await new Bash({ files }).exec(command);
    expect(result).toMatchObject({
      stdout: "",
      stderr: `grep: ${path}: No such file or directory\n`,
      exitCode: 2,
    });
  });

  it("still searches the other folders when one is missing", async () => {
    const result = await new Bash({ files }).exec(
      "grep -r needle '/f [y]' '/f [yz]'",
    );
    expect(result).toMatchObject({
      stdout: "/f [y]/z.md:needle literal\n",
      stderr: "grep: /f [yz]: No such file or directory\n",
      exitCode: 2,
    });
  });
});
