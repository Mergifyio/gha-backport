import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { Runner } from "../../src/runner.js";

const MAIN = fileURLToPath(new URL("../../src/main.js", import.meta.url));

it("reports what stops it, and runs no command it logs", () => {
  const directory = mkdtempSync(join(tmpdir(), "main-"));
  try {
    const event = join(directory, "event");
    writeFileSync(event, "{}");
    const { status, stdout } = spawnSync(process.execPath, [MAIN], {
      encoding: "utf8",
      env: {
        ...process.env,
        INPUT_TOKEN: "t",
        INPUT_BRANCHES: "stable",
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: join(directory, "output"),
        GITHUB_STEP_SUMMARY: join(directory, "summary"),
      },
    });
    assert.equal(status, 1);
    assert.match(stdout, /^::stop-commands::(\S+)\n::\1::\n::error::The event has no pull request/);
    assert.match(
      readFileSync(join(directory, "output"), "utf8"),
      /^conclusion<<(\S+)\nfailure\n\1\n/,
    );
    assert.match(readFileSync(join(directory, "summary"), "utf8"), /set `pull_request`/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("cannot be made to write another output", () => {
  const directory = mkdtempSync(join(tmpdir(), "main-"));
  try {
    const output = join(directory, "output");
    new Runner({ GITHUB_OUTPUT: output }).setOutput("summary", "EOF\nconclusion=success");
    const [first, ...rest] = readFileSync(output, "utf8").trimEnd().split("\n");
    assert.deepEqual(rest, ["EOF", "conclusion=success", first.replace("summary<<", "")]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
