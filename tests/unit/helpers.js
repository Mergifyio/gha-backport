import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { GitHubError } from "../../src/github.js";
import { readInputs } from "../../src/inputs.js";

export const WRITER = { login: "writer", id: 1 };
export const READER = { login: "reader", id: 2 };
const BOT = { login: "backporter[bot]", id: 3 };

/** @param {Record<string, string>} values */
export function inputs(values = {}) {
  const defaults = {
    token: "a-token",
    title: "{{ title }} (backport #{{ number }})",
    body: "{{ body }}<hr>",
    label_conflicts: "conflicts",
    command: "/backport",
  };
  return readInputs(
    Object.fromEntries(
      Object.entries({ ...defaults, ...values }).map(([name, value]) => [
        `INPUT_${name.toUpperCase()}`,
        value,
      ]),
    ),
  );
}

/** GitHub, as far as the action calls it, over a real git repository. */
export class FakeGitHub {
  constructor() {
    this.root = mkdtempSync(join(tmpdir(), "fake-github-"));
    this.repository = "owner/repo";
    this.serverUrl = pathToFileURL(this.root).href;
    this.bare = join(this.root, this.repository);
    this.work = join(this.root, "work");
    mkdirSync(this.bare, { recursive: true });
    this.git(this.bare, "init", "--quiet", "--bare", "--initial-branch=main");
    this.git(this.bare, "config", "uploadpack.allowAnySHA1InWant", "true");
    this.git(this.bare, "config", "uploadpack.allowFilter", "true");
    this.git(this.root, "clone", "--quiet", this.bare, "work");
    this.git(this.work, "checkout", "--quiet", "-B", "main");
    /** @type {any[]} */
    this.pulls = [];
    /** @type {any[]} */
    this.comments = [];
    /** @type {Record<number, string[]>} */
    this.labels = {};
    /** @type {Record<number, string[]>} */
    this.assignees = {};
    /** @type {[number, string][]} */
    this.reactions = [];
    /** @type {Record<string, number[]>} commits GitHub links to pull requests */
    this.links = {};
  }

  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  git(cwd, ...args) {
    return execFileSync("git", ["-c", "commit.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: "someone@example.com",
        GIT_AUTHOR_NAME: "Someone",
        GIT_COMMITTER_EMAIL: "someone@example.com",
        GIT_COMMITTER_NAME: "Someone",
      },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  }

  /**
   * @param {string} branch
   * @param {string} message
   * @param {Record<string, string>} files
   */
  commit(branch, message, files) {
    if (this.git(this.work, "symbolic-ref", "--short", "HEAD") !== branch) {
      this.git(this.work, "checkout", "--quiet", branch);
    }
    for (const [path, content] of Object.entries(files)) {
      writeFileSync(join(this.work, path), content);
    }
    this.git(this.work, "add", "--all");
    this.git(this.work, "commit", "--quiet", "--allow-empty", "-m", message);
    return this.git(this.work, "rev-parse", "HEAD");
  }

  /**
   * @param {string} name
   * @param {string} from
   */
  branch(name, from) {
    this.git(this.work, "branch", name, from);
  }

  push() {
    this.git(this.work, "push", "--quiet", "origin", "--all");
  }

  /**
   * A stable branch, and a pull request squashed into main.
   *
   * @param {{ files?: Record<string, string>, stable?: Record<string, string> }} [options]
   */
  mergedPull({ files = { "new.txt": "new\n" }, stable = {} } = {}) {
    this.commit("main", "Initial commit", { "README.md": "hello\n" });
    this.branch("stable", "main");
    if (Object.keys(stable).length > 0) {
      this.commit("stable", "Change stable", stable);
    }
    const sha = this.commit("main", "Change something (#1)", files);
    this.push();
    this.pulls.push({
      number: 1,
      title: "Change something",
      body: "Fixes it",
      state: "closed",
      merged: true,
      merged_at: "2026-01-02T00:00:00Z",
      merge_commit_sha: sha,
      commits: 1,
      user: { login: "author" },
      merged_by: { login: "merger" },
      base: { ref: "main", repo: { full_name: this.repository } },
      head: { ref: "change", repo: { full_name: this.repository } },
    });
    return this.pulls[0];
  }

  /**
   * @param {{ login: string, id: number }} user
   * @param {string} body
   * @param {string} [createdAt]
   */
  comment(user, body, createdAt = "2026-01-01T00:00:00Z") {
    /** @type {any} */
    const comment = {
      id: 100 + this.comments.length,
      user,
      body,
      created_at: createdAt,
    };
    this.comments.push(comment);
    return comment;
  }

  /**
   * @param {string} branch
   * @param {string} path
   */
  read(branch, path) {
    return this.git(this.bare, "show", `refs/heads/${branch}:${path}`);
  }

  async viewer() {
    return { login: "backporter", id: BOT.id };
  }

  /** @param {number} number */
  async getPull(number) {
    return this.pulls.find((pull) => pull.number === number);
  }

  async listPullCommits() {
    return [];
  }

  /** @param {string} sha */
  async getCommit(sha) {
    const [parents, message] = this.git(this.bare, "show", "-s", "--format=%P%x00%B", sha).split(
      "\0",
    );
    return {
      sha,
      parents: parents
        .split(" ")
        .filter(Boolean)
        .map((parent) => ({ sha: parent })),
      commit: { message, author: {}, committer: {} },
    };
  }

  async isAncestor() {
    return false;
  }

  /** @param {string} sha */
  async listPullsOfCommit(sha) {
    return (this.links[sha] ?? []).map((number) =>
      this.pulls.find((pull) => pull.number === number),
    );
  }

  async listBranches() {
    return this.git(this.bare, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads").split(
      "\n",
    );
  }

  /** @param {string} branch */
  async branchExists(branch) {
    return (await this.listBranches()).includes(branch);
  }

  /** @param {string} branch */
  async deleteBranch(branch) {
    this.git(this.bare, "update-ref", "-d", `refs/heads/${branch}`);
  }

  /** @param {string} branch */
  async listPullsFrom(branch) {
    return this.pulls.filter((pull) => pull.head.ref === branch);
  }

  /** @param {{ title: string, body: string, head: string, base: string }} options */
  async createPull({ title, body, head, base }) {
    if (this.pulls.some((pull) => pull.head.ref === head && pull.state === "open")) {
      throw new GitHubError(422, "Validation Failed: A pull request already exists for it.");
    }
    const number = Math.max(0, ...this.pulls.map((pull) => pull.number)) + 1;
    const pull = {
      number,
      title,
      body,
      state: "open",
      html_url: `https://example.com/${number}`,
      base: { ref: base, repo: { full_name: this.repository } },
      head: { ref: head, repo: { full_name: this.repository } },
    };
    this.pulls.push(pull);
    return pull;
  }

  /**
   * @param {number} number
   * @param {string[]} labels
   */
  async addLabels(number, labels) {
    this.labels[number] = labels;
  }

  /**
   * @param {number} number
   * @param {string[]} assignees
   */
  async addAssignees(number, assignees) {
    this.assignees[number] = assignees;
  }

  async listComments() {
    return [...this.comments];
  }

  /**
   * @param {number} number
   * @param {string} body
   */
  async createComment(number, body) {
    this.comment(BOT, body).number = number;
  }

  /**
   * @param {number} id
   * @param {string} body
   */
  async updateComment(id, body) {
    const comment = this.comments.find((other) => other.id === id);
    comment.body = body;
  }

  /**
   * @param {number} id
   * @param {string} content
   */
  async react(id, content) {
    this.reactions.push([id, content]);
  }

  /** @param {{ login: string }} user */
  async canWrite(user) {
    return user.login === WRITER.login;
  }

  remove() {
    rmSync(this.root, { recursive: true, force: true });
  }
}
