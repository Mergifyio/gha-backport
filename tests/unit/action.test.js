import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Action } from "../../src/action.js";
import { delays } from "../../src/backport.js";
import { FakeGitHub, inputs, READER, WRITER } from "./helpers.js";

delays.mergedCommits = [];
delays.openingPull = [0];

/** @type {FakeGitHub} */
let github;
beforeEach(() => {
  github = new FakeGitHub();
});
afterEach(() => github.remove());

/**
 * @param {string} eventName
 * @param {any} event
 * @param {Record<string, string>} [values]
 */
async function act(eventName, event, values) {
  /** @type {Record<string, string>} */
  const outputs = {};
  /** @type {string[]} */
  const logs = [];
  const runner = {
    failed: false,
    log: (/** @type {string} */ message) => logs.push(message),
    addSummary: () => {},
    warn: (/** @type {string} */ message) => logs.push(`warning: ${message}`),
    fail: () => {
      runner.failed = true;
    },
    setOutput: (/** @type {string} */ name, /** @type {string} */ value) => {
      outputs[name] = value;
    },
  };
  await new Action({
    github: /** @type {any} */ (github),
    inputs: inputs(values),
    runner: /** @type {any} */ (runner),
    eventName,
    event,
    serverUrl: github.serverUrl,
  }).run();
  return {
    failed: runner.failed,
    conclusion: outputs.conclusion,
    summary: outputs.summary,
    pulls: JSON.parse(outputs.pull_requests),
    logs,
  };
}

/** @param {Record<string, string>} [values] */
const merged = (values, action = "closed") =>
  act("pull_request_target", { action, pull_request: { number: 1 } }, values);

/** @param {any} comment */
const commented = (comment, values = {}) =>
  act(
    "issue_comment",
    { action: "created", comment, issue: { number: 1, pull_request: {} } },
    values,
  );

const BACKPORT = "mergify/bp/stable/pr-1";

describe("a merged pull request", () => {
  it("is backported with the labels and assignees asked for", async () => {
    const pull = github.mergedPull();
    const result = await merged({
      branches: "stable",
      labels: "a label",
      assignees: "{{ author }}\n{{ merged_by }}\nauthor\nrenovate[bot]",
      title: "{{ destination_branch }}: {{ title }} from {{ base }} by {{ author }} {{ body }}",
      body: "{{ body }}\n{{ cherry_picked_commits }}{{ cherry_pick_error }}",
    });

    assert.deepEqual(result.pulls, [
      {
        branch: "stable",
        status: "created",
        number: 2,
        url: "https://example.com/2",
        conflicting: false,
      },
    ]);
    assert.equal(result.conclusion, "success");
    const backport = github.pulls[1];
    assert.equal(backport.head.ref, BACKPORT);
    assert.equal(backport.title, "stable: Change something from main by author {{ body }}");
    assert.equal(backport.body, `Fixes it\n${pull.merge_commit_sha}`);
    assert.deepEqual(github.labels[2], ["a label"]);
    assert.deepEqual(github.assignees[2], ["author", "merger"]);
    assert.equal(github.read(BACKPORT, "new.txt"), "new");
    // The host of the address is the server's, and this one has none.
    const [author, committer, email, body] = github
      .git(github.bare, "log", "-1", "--format=%an|%cn|%ce|%b", BACKPORT)
      .split("|");
    assert.deepEqual([author, committer], ["Someone", "backporter"]);
    assert.match(email, /^3\+backporter@users\.noreply/);
    assert.equal(body, `(cherry picked from commit ${pull.merge_commit_sha})`);
  });

  it("runs no filter its files name", async () => {
    github.mergedPull({
      files: { ".gitattributes": "* filter=runner\n", "a.txt": "a\n" },
      stable: { "a.txt": "b\n" },
    });
    // As Git LFS is on GitHub's runners, with a filter that always fails.
    const config = join(github.root, "gitconfig");
    writeFileSync(
      config,
      '[filter "runner"]\n\trequired = true\n\tclean = false\n\tsmudge = false\n',
    );
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      assert.equal((await merged({ branches: "stable" })).pulls[0].status, "created");
    } finally {
      delete process.env.GIT_CONFIG_GLOBAL;
    }
    assert.match(github.read(BACKPORT, "a.txt"), /^<<<<<<< HEAD\nb\n=======\na\n>>>>>>> /);
  });

  it("is backported once per branch, by any event", async () => {
    github.mergedPull();
    await merged({ branches: "stable" });
    assert.equal((await merged({ branches: "stable" }, "labeled")).pulls[0].status, "existing");
    github.pulls[1].state = "closed";
    assert.equal((await merged({ branches: "stable" }, "labeled")).pulls[0].status, "existing");
    assert.equal(github.pulls.length, 2);
  });

  it("is backported again on request when the backport was closed unmerged", async () => {
    github.mergedPull();
    await merged({ branches: "stable" });
    github.pulls[1].state = "closed";
    const event = { inputs: {} };
    const again = await act("workflow_dispatch", event, { branches: "stable", pull_request: "1" });
    assert.equal(again.pulls[0].number, 3);
    github.pulls[2].state = "closed";
    github.pulls[2].merged_at = "2026-01-03T00:00:00Z";
    const merge = await act("workflow_dispatch", event, { branches: "stable", pull_request: "1" });
    assert.equal(merge.pulls[0].number, 3);
  });

  it("replaces a branch left by an interrupted run", async () => {
    github.mergedPull();
    github.git(github.bare, "branch", BACKPORT, "stable");
    assert.equal((await merged({ branches: "stable" })).pulls[0].status, "created");
    assert.equal(github.read(BACKPORT, "new.txt"), "new");
  });

  it("does not take the branch of a pull request to another base", async () => {
    github.mergedPull();
    await merged({ branches: "stable" });
    github.pulls[1].base.ref = "other";
    const result = await merged({ branches: "stable" });
    assert.equal(result.failed, true);
    assert.match(result.summary, /already heads #2, open to `other`/);
    assert.equal(github.read(BACKPORT, "new.txt"), "new");
  });

  it("is not needed where the change already is", async () => {
    github.mergedPull({ stable: { "new.txt": "new\n" } });
    const result = await merged({ branches: "stable" });
    assert.equal(result.failed, false);
    assert.equal(result.pulls[0].status, "not_needed");
    assert.equal(github.pulls.length, 1);
    assert.equal(await github.branchExists(BACKPORT), false);
  });

  it("goes on after the branch that fails", async () => {
    github.mergedPull();
    const result = await merged({ branches: "missing stable", report_mode: "check comment" });
    assert.equal(result.failed, true);
    assert.deepEqual(
      result.pulls.map((/** @type {any} */ pull) => pull.status),
      ["failed", "created"],
    );
    assert.match(result.summary, /Backport failed for 1 of 2 branches/);
    assert.match(result.summary, /The repository has no branch `missing`/);
    assert.equal(github.comments.length, 1);
    assert.equal(github.comments[0].body, result.summary);
  });

  it("is backported to the branches a regex matches", async () => {
    github.mergedPull();
    github.git(github.bare, "branch", "not-stable", "stable");
    const result = await merged({ regexes: "stab", branches: "stable" });
    assert.deepEqual(
      result.pulls.map((/** @type {any} */ pull) => pull.branch),
      ["stable"],
    );
    await assert.rejects(merged({ regexes: "nothing" }), /No destination branches found/);
  });

  it("is not backported to a backport or to its own base by a regex", async () => {
    github.mergedPull();
    github.git(github.bare, "branch", "mergify/bp/stable/pr-9", "stable");
    const result = await merged({ regexes: ".*" });
    assert.deepEqual(
      result.pulls.map((/** @type {any} */ pull) => pull.branch),
      ["stable"],
    );
    assert.equal((await merged({ regexes: "main" })).conclusion, "skipped");
  });

  it("keeps the end of a title too long for GitHub", async () => {
    github.mergedPull().title = "é".repeat(250);
    await merged({ branches: "stable" });
    assert.equal(github.pulls[1].title, `${"é".repeat(241)}… (backport #1)`);
    assert.equal(github.pulls[1].title.length, 256);
  });

  it("is reported once, until something changes", async () => {
    github.mergedPull({ stable: { "new.txt": "new\n" } });
    const values = { branches: "stable", report_mode: "comment" };
    await merged(values);
    await merged(values, "labeled");
    assert.equal(github.comments.length, 1);
  });

  it("is reported to the runner even when the comment fails", async () => {
    github.mergedPull();
    github.createComment = async () => {
      throw new Error("no comment");
    };
    const result = await merged({ branches: "stable", report_mode: "comment" });
    assert.equal(result.failed, false);
    assert.equal(result.pulls[0].status, "created");
    assert.ok(result.logs.includes("warning: Could not comment on #1: no comment"));
  });
});

describe("a conflict", () => {
  const conflict = { files: { "a.txt": "a\n" }, stable: { "a.txt": "b\n" } };

  it("is opened with its markers, a label and a comment", async () => {
    const pull = github.mergedPull(conflict);
    const result = await merged({
      branches: "stable",
      labels: "backport",
      body: "{{ cherry_pick_error }}",
    });
    assert.equal(result.failed, false);
    assert.equal(result.pulls[0].conflicting, true);
    assert.deepEqual(github.labels[2], ["backport", "conflicts"]);
    assert.equal(github.comments[0].number, 2);
    for (const text of [github.comments[0].body, github.pulls[1].body]) {
      assert.ok(text.startsWith(`Cherry-pick of ${pull.merge_commit_sha} has failed:\n\`\`\`\n`));
      assert.match(text, /\tboth added: {6}a\.txt/);
    }
  });

  it("is labeled when GitHub opens the pull request but its answer is lost", async () => {
    github.mergedPull(conflict);
    const createPull = github.createPull.bind(github);
    github.createPull = async (options) => {
      await createPull(options);
      return createPull(options);
    };
    const result = await merged({ branches: "stable" });
    assert.equal(result.pulls[0].status, "created");
    assert.equal(result.pulls[0].conflicting, true);
    assert.deepEqual(github.labels[2], ["conflicts"]);
  });

  it("fails the backport when asked to", async () => {
    github.mergedPull(conflict);
    const result = await merged({ branches: "stable", ignore_conflicts: "false" });
    assert.equal(result.failed, true);
    assert.match(result.summary, /^\* Backport to branch `stable` failed due to conflicts$/m);
    assert.equal(await github.branchExists(BACKPORT), false);
  });
});

describe("a pull request that is not merged", () => {
  it("is left alone", async () => {
    github.mergedPull().merged = false;
    const result = await merged({ branches: "stable" });
    assert.equal(result.conclusion, "skipped");
    assert.equal(github.pulls.length, 1);
  });
});

describe("a comment", () => {
  it("backports to the branches it names, and gets an answer", async () => {
    github.mergedPull();
    const comment = github.comment(WRITER, "/backport stable missing");
    const result = await commented(comment);
    assert.equal(result.failed, true);
    assert.equal(github.pulls[1].base.ref, "stable");
    assert.deepEqual(github.reactions, [[comment.id, "eyes"]]);
    assert.equal(github.comments.length, 2);
    assert.match(github.comments[1].body, /#### Backport failed for 1 of 2 branches/);
  });

  it("does nothing for someone who may not push", async () => {
    github.mergedPull();
    const comment = github.comment(READER, "/backport stable");
    assert.equal((await commented(comment)).conclusion, "skipped");
    assert.deepEqual(github.reactions, [[comment.id, "confused"]]);
    assert.equal(github.pulls.length, 1);
    assert.equal(github.comments.length, 1);
  });

  it("must ask for a backport", async () => {
    github.mergedPull();
    assert.equal((await commented(github.comment(WRITER, "LGTM"))).conclusion, "skipped");
    assert.deepEqual(github.reactions, []);
  });

  it("starts a step that names branches only for the pull request it names", async () => {
    github.mergedPull();
    const comment = github.comment(READER, "/release");
    assert.equal((await commented(comment, { branches: "stable" })).conclusion, "skipped");
    const values = { branches: "stable", pull_request: "1" };
    assert.equal((await commented(comment, values)).pulls[0].status, "created");
  });

  it("must name a branch", async () => {
    github.mergedPull();
    assert.equal((await commented(github.comment(WRITER, "/backport"))).failed, true);
    assert.match(github.comments[1].body, /Name at least one branch, as in `\/backport <branch>`/);
  });

  it("waits for the merge, and answers in one comment", async () => {
    const pull = github.mergedPull();
    pull.merged = false;
    pull.state = "open";
    const comment = github.comment(WRITER, "/backport stable");
    assert.equal((await commented(comment)).conclusion, "skipped");
    assert.match(github.comments[1].body, /Waiting for the merge .* to backport it to `stable`/);
    assert.equal(github.pulls.length, 1);

    pull.merged = true;
    pull.state = "closed";
    assert.equal((await merged({}, "labeled")).conclusion, "skipped");
    assert.equal((await merged()).conclusion, "success");
    assert.equal(github.pulls[1].base.ref, "stable");
    assert.equal(github.comments.length, 2);
    assert.match(github.comments[1].body, /#### Backports have been created/);
  });

  it("is not read at the merge from someone who may not push, nor when posted after", async () => {
    github.mergedPull();
    github.comment(READER, "/backport stable");
    github.comment(WRITER, "/backport stable", "2026-01-03T00:00:00Z");
    assert.equal((await merged()).conclusion, "skipped");
    assert.equal(github.pulls.length, 1);
  });

  it("does not wait on a pull request closed without a merge", async () => {
    github.mergedPull().merged = false;
    await commented(github.comment(WRITER, "/backport stable"));
    assert.match(github.comments[1].body, /closed without being merged/);
  });

  it("does not get its answer written over someone else's comment", async () => {
    github.mergedPull();
    const comment = github.comment(WRITER, "/backport stable");
    const forged = `<!-- gha-backport: answer to ${comment.id} -->\nmine`;
    github.comment(READER, forged);
    await commented(comment);
    assert.equal(github.comments[1].body, forged);
    assert.equal(github.comments.length, 3);
  });
});
