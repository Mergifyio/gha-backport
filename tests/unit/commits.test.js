import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { commitsToCherryPick } from "../../src/commits.js";
import { BackportError, RetryableError } from "../../src/errors.js";

const REPOSITORY = "owner/repo";

/**
 * @param {string} sha
 * @param {string[]} parents
 * @param {{ message?: string, author?: string, committer?: string }} [options]
 */
function commit(sha, parents, { message = sha, author = sha, committer = sha } = {}) {
  return {
    sha,
    parents: parents.map((parent) => ({ sha: parent })),
    commit: { message, author: { date: author }, committer: { date: committer } },
  };
}

/**
 * @param {object} options
 * @param {ReturnType<typeof commit>[]} options.base what the merge wrote, and what is under it
 * @param {ReturnType<typeof commit>[]} options.pullCommits
 * @param {Record<string, (number | [number, string])[]>} [options.links]
 * @param {number} [options.count]
 * @param {string[]} [options.onBase] the commits the base branch had before the merge
 */
function select({ base, pullCommits, links = {}, count = pullCommits.length, onBase = [] }) {
  const github = {
    isAncestor: async (/** @type {string} */ sha, /** @type {string} */ descendant) =>
      descendant === "tip" && onBase.includes(sha),
    getCommit: async (/** @type {string} */ sha) => base.find((other) => other.sha === sha),
    listPullCommits: async () => pullCommits,
    listPullsOfCommit: async (/** @type {string} */ sha) =>
      (links[sha] ?? []).map((link) => {
        const [number, repository] = Array.isArray(link) ? link : [link, REPOSITORY];
        return { number, base: { repo: { full_name: repository } } };
      }),
  };
  const pull = {
    number: 6,
    commits: count,
    merge_commit_sha: base[0].sha,
    base: { ref: "main", repo: { full_name: REPOSITORY } },
  };
  return commitsToCherryPick(/** @type {any} */ (github), pull).then((commits) =>
    commits.map((selected) => selected.sha),
  );
}

describe("a squash merge", () => {
  it("is one commit", async () => {
    const pullCommits = [commit("c1", ["p"]), commit("c2", ["c1"])];
    const base = [commit("squash", ["tip"]), commit("tip", ["older"])];
    assert.deepEqual(await select({ base, pullCommits, links: { tip: [5] } }), ["squash"]);
    assert.deepEqual(await select({ base, pullCommits }), ["squash"]);
  });

  it("is one commit over a direct push with the message of one of its commits", async () => {
    const pullCommits = [
      commit("c1", ["p"], { message: "Update README.md" }),
      commit("c2", ["c1"]),
    ];
    const base = [
      commit("squash", ["tip"]),
      commit("tip", ["older"], { message: "Update README.md" }),
    ];
    assert.deepEqual(await select({ base, pullCommits }), ["squash"]);
  });

  it("ignores another repository's pull request of the same number", async () => {
    const base = [commit("squash", ["tip"]), commit("tip", ["older"])];
    assert.deepEqual(
      await select({
        base,
        pullCommits: [commit("c1", ["p"])],
        links: { tip: [[6, "fork/repo"]] },
      }),
      ["squash"],
    );
  });
});

describe("a rebase merge", () => {
  const pullCommits = [
    commit("c1", ["p"], { message: "one", author: "monday" }),
    commit("c2", ["c1"], { message: "two", author: "tuesday" }),
  ];
  const r2 = commit("r2", ["r1"], { message: "two", author: "tuesday", committer: "merge" });
  const r1 = commit("r1", ["tip"], { message: "one", author: "monday", committer: "merge" });
  const tip = commit("tip", ["older"]);

  it("is every commit GitHub links to the pull request", async () => {
    assert.deepEqual(
      await select({ base: [r2, r1, tip], pullCommits, links: { r1: [6], tip: [5] } }),
      ["r1", "r2"],
    );
  });

  it("takes a replayed commit GitHub links to nothing", async () => {
    assert.deepEqual(await select({ base: [r2, r1, tip], pullCommits }), ["r1", "r2"]);
  });

  it("waits when an unlinked commit only has the message of one", async () => {
    const other = commit("r1", ["tip"], { message: "one", author: "monday", committer: "before" });
    await assert.rejects(select({ base: [r2, other, tip], pullCommits }), RetryableError);
  });

  it("does not take the replay of another pull request", async () => {
    assert.deepEqual(await select({ base: [r2, r1, tip], pullCommits, links: { r1: [5] } }), [
      "r2",
    ]);
  });

  it("refuses more than 50 commits", async () => {
    const base = Array.from({ length: 60 }, (_, index) => commit(`r${index}`, [`r${index + 1}`]));
    const links = Object.fromEntries(base.map(({ sha }) => [sha, [6]]));
    await assert.rejects(select({ base, pullCommits, links, count: 60 }), /more than 50 commits/);
  });
});

describe("a merge commit", () => {
  const merge = [commit("merge", ["tip", "head"])];

  it("is the commits of the pull request, parents first", async () => {
    const pullCommits = [commit("c3", ["c2"]), commit("c1", ["p"]), commit("c2", ["c1"])];
    assert.deepEqual(await select({ base: merge, pullCommits }), ["c1", "c2", "c3"]);
  });

  it("leaves out the merges of the base branch", async () => {
    const pullCommits = [
      commit("c1", ["p"]),
      commit("m", ["c1", "older"], { message: "Merge remote-tracking branch 'origin/main'" }),
      commit("c2", ["m"]),
    ];
    assert.deepEqual(await select({ base: merge, pullCommits, onBase: ["older"] }), ["c1", "c2"]);
  });

  it("refuses the merge of another branch", async () => {
    const pullCommits = [
      commit("c1", ["p"]),
      commit("m", ["c1", "x"], { message: "Merge branch 'main' into change" }),
    ];
    await assert.rejects(select({ base: merge, pullCommits }), /contains a merge commit \(m\)/);
  });

  it("refuses a list GitHub cut", async () => {
    await assert.rejects(
      select({ base: merge, pullCommits: [commit("c1", ["p"])], count: 251 }),
      /lists only 1 of the 251 commits/,
    );
  });

  it("refuses more than two parents", async () => {
    await assert.rejects(
      select({ base: [commit("octopus", ["a", "b", "c"])], pullCommits: [] }),
      BackportError,
    );
  });
});
