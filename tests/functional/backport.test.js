import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Sandbox } from "./sandbox.js";

/**
 * @param {string} name
 * @param {string} slug
 * @param {(sandbox: Sandbox) => Promise<void>} test
 */
function scenario(name, slug, test) {
  it(name, async () => {
    const sandbox = new Sandbox(slug);
    try {
      await test(sandbox);
    } finally {
      await sandbox.tearDown();
    }
  });
}

/**
 * @param {Sandbox} sandbox
 * @param {any} backport
 * @param {string} path
 */
async function readFile(sandbox, backport, path) {
  const file = await sandbox.github.repo("GET", `/contents/${path}?ref=${backport.head.sha}`);
  return Buffer.from(file.content, "base64").toString("utf8");
}

describe("backports", { concurrency: true }, () => {
  scenario("fails on a conflict when asked to", "conflict", async (sandbox) => {
    await sandbox.setUp({ conflicts: "conflicts incoming" });
    const pull = await sandbox.merge(await sandbox.openPull([{ conflicts: "ohoh" }]));

    const result = await sandbox.runAction(pull, {
      branches: sandbox.stable,
      ignore_conflicts: "false",
    });

    assert.equal(result.failed, true);
    assert.equal(result.conclusion, "failure");
    assert.match(result.summary, /^#### No backports have been created$/m);
    assert.ok(
      result.summary.includes(
        `* Backport to branch \`${sandbox.stable}\` failed due to conflicts\n\nCherry-pick of ${pull.head.sha} has failed:\n\`\`\`\nOn branch mergify/bp/${sandbox.stable}/pr-${pull.number}\n`,
      ),
      result.summary,
    );
    assert.match(result.summary, /^\tboth added: {6}conflicts$/m);
    assert.deepEqual(result.pullRequests, [
      { branch: sandbox.stable, status: "failed", number: null, url: null, conflicting: true },
    ]);
    assert.deepEqual(
      await sandbox.github.listPullsFrom(`mergify/bp/${sandbox.stable}/pr-${pull.number}`),
      [],
    );
  });

  scenario("opens a pull request with the conflict in it", "ignore-conflict", async (sandbox) => {
    await sandbox.setUp({ conflicts: "conflicts incoming" });
    const pull = await sandbox.merge(await sandbox.openPull([{ conflicts: "ohoh" }]));

    const result = await sandbox.runAction(pull, {
      branches: sandbox.stable,
      labels: "backported",
    });

    assert.equal(result.conclusion, "success");
    assert.match(result.summary, /^#### Backports have been created$/m);
    assert.match(result.summary, /but encountered conflicts/);
    const backport = await sandbox.github.getPull(result.pullRequests[0].number);
    assert.equal(backport.base.ref, sandbox.stable);
    assert.deepEqual(backport.labels.map((/** @type {any} */ label) => label.name).sort(), [
      "backported",
      "conflicts",
    ]);
    const comments = await sandbox.github.listComments(backport.number);
    const conflicts = comments.filter((comment) =>
      comment.body.includes(`Cherry-pick of ${pull.head.sha} has failed:`),
    );
    assert.equal(conflicts.length, 1);
    assert.match(conflicts[0].body, /To fix up this pull request, you can check it out locally/);
  });

  scenario("writes the conflict in the diff3 style", "diff3", async (sandbox) => {
    await sandbox.setUp({ conflicts: "conflicts incoming" });
    const pull = await sandbox.merge(await sandbox.openPull([{ conflicts: "ohoh" }]));

    const result = await sandbox.runAction(pull, {
      branches: sandbox.stable,
      merge_conflict_style: "diff3",
    });

    assert.equal(result.conclusion, "success");
    const backport = await sandbox.github.getPull(result.pullRequests[0].number);
    const commit = `${pull.head.sha.slice(0, 7)} (Change something, commit 1)`;
    assert.equal(
      await readFile(sandbox, backport, "conflicts"),
      `<<<<<<< HEAD\nconflicts incoming\n||||||| parent of ${commit}\n=======\nohoh\n>>>>>>> ${commit}\n`,
    );
  });

  scenario("skips a commit the branch already has", "already-there", async (sandbox) => {
    await sandbox.setUp({ "test.txt": "test" });
    const pull = await sandbox.merge(
      await sandbox.openPull([{ "test.txt": "test" }, { "other.txt": "other" }]),
    );

    const result = await sandbox.runAction(pull, { branches: sandbox.stable });

    assert.equal(result.conclusion, "success");
    const backport = await sandbox.github.getPull(result.pullRequests[0].number);
    assert.equal(backport.title, `Change something (backport #${pull.number})`);
    assert.equal(backport.head.ref, `mergify/bp/${sandbox.stable}/pr-${pull.number}`);
    assert.equal(backport.commits, 1);
    const [commit] = await sandbox.github.listPullCommits(backport.number);
    assert.equal(
      commit.commit.message,
      `Change something, commit 2\n\n(cherry picked from commit ${pull.head.sha})`,
    );
  });

  scenario("leaves out the merge of the base branch", "base-merge", async (sandbox) => {
    await sandbox.setUp();
    const pull = await sandbox.openPull([{ "new.txt": "new" }]);
    const base = await sandbox.commit([sandbox.root], "Change the base", { "base.txt": "base" });
    await sandbox.github.repo("PATCH", `/git/refs/heads/${sandbox.base}`, { sha: base });
    await sandbox.github.repo("POST", "/merges", {
      base: pull.head.ref,
      head: sandbox.base,
      commit_message: "Take the base branch",
    });
    const merged = await sandbox.merge(pull);
    assert.equal(merged.commits, 2);

    const result = await sandbox.runAction(merged, { branches: sandbox.stable });

    assert.equal(result.conclusion, "success", result.summary);
    const files = await sandbox.github.list(`/pulls/${result.pullRequests[0].number}/files`);
    assert.deepEqual(
      files.map((file) => file.filename),
      ["new.txt"],
    );
  });

  scenario("answers the comment that asks for a backport", "comment", async (sandbox) => {
    await sandbox.setUp();
    const pull = await sandbox.merge(await sandbox.openPull([{ "new.txt": "new" }]));

    const { comment, result } = await sandbox.runComment(pull, `/backport ${sandbox.stable}`);

    assert.equal(result.conclusion, "success", result.summary);
    assert.equal(result.pullRequests[0].status, "created");
    const backport = await sandbox.github.getPull(result.pullRequests[0].number);
    assert.equal(backport.base.ref, sandbox.stable);
    assert.equal(await readFile(sandbox, backport, "new.txt"), "new");
    const comments = await sandbox.github.listComments(pull.number);
    assert.equal(comments.find(({ id }) => id === comment.id)?.reactions.eyes, 1);
    const answers = comments.filter(({ body }) => body.includes(`answer to ${comment.id} `));
    assert.equal(answers.length, 1);
    assert.match(answers[0].body, /^#### Backports have been created$/m);
    assert.ok(answers[0].body.includes(backport.html_url), answers[0].body);
  });

  // `functional-event.yml` runs the action here, on GitHub's own event.
  scenario("runs by itself when a pull request is merged", "direct", async (sandbox) => {
    await sandbox.setUp();
    const pull = await sandbox.merge(
      await sandbox.openPull([{ "new.txt": "new" }], { labels: ["backport"] }),
    );

    const backport = await sandbox.eventually("the backport", async () => {
      const head = `mergify/bp/${sandbox.stable}/pr-${pull.number}`;
      return (await sandbox.github.listPullsFrom(head))[0];
    });

    assert.equal(backport.base.ref, sandbox.stable);
    assert.equal(backport.title, `Change something (backport #${pull.number})`);
    assert.equal(await readFile(sandbox, backport, "new.txt"), "new");
  });

  for (const method of /** @type {const} */ (["squash", "rebase"])) {
    scenario(`backports a ${method} merge once, whoever asks`, method, async (sandbox) => {
      await sandbox.setUp();
      const pull = await sandbox.merge(
        await sandbox.openPull([{ "one.txt": "1" }, { "two.txt": "2" }], {
          title: "Change $(id) `it` {{ body }}",
          body: "The body, {{ number }}",
        }),
        method,
      );

      const inputs = { regexes: `${sandbox.prefix}/main-stable/` };
      const first = await sandbox.runAction(pull, inputs);
      const second = await sandbox.runAction(pull, inputs);

      assert.equal(first.pullRequests[0].status, "created");
      const backport = await sandbox.github.getPull(first.pullRequests[0].number);
      assert.equal(backport.commits, method === "squash" ? 1 : 2);
      assert.equal(backport.changed_files, 2);
      assert.equal(backport.title, `Change $(id) \`it\` {{ body }} (backport #${pull.number})`);
      assert.ok(
        backport.body.startsWith("The body, {{ number }}<hr>This is an automatic backport"),
      );
      assert.equal(second.pullRequests[0].status, "existing");
      assert.equal(second.pullRequests[0].number, backport.number);
    });
  }
});
