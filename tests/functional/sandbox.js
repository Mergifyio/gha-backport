import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { GitHub, GitHubError } from "../../src/github.js";

const run = promisify(execFile);
const MAIN = fileURLToPath(new URL("../../src/main.js", import.meta.url));

/** @param {string} name */
function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`The functional tests need ${name}.`);
  }
  return value;
}

/**
 * Branches of a real repository, and pull requests between them, that one test
 * creates and closes. The branches share no history with the repository's own.
 */
export class Sandbox {
  /** @param {string} name */
  constructor(name) {
    this.token = required("GITHUB_TOKEN");
    this.repository = required("GITHUB_REPOSITORY");
    this.github = new GitHub({
      token: this.token,
      repository: this.repository,
      apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
      graphqlUrl: process.env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql",
    });
    const id = `${process.env.GITHUB_RUN_ID ?? Date.now()}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}`;
    this.prefix = `functional/${id}/${name}`;
    this.base = `${this.prefix}/main`;
    // With what git, a shell and a URL each read their own way.
    this.stable = `${this.base}-stable/#3.1`;
    this.root = "";
    /** @type {Set<number>} */
    this.pulls = new Set();
  }

  /**
   * @param {string[]} parents
   * @param {string} message
   * @param {Record<string, string>} files
   * @returns {Promise<string>}
   */
  async commit(parents, message, files) {
    const parent = parents[0] ? await this.github.repo("GET", `/git/commits/${parents[0]}`) : null;
    const tree = await this.github.repo("POST", "/git/trees", {
      base_tree: parent?.tree.sha,
      tree: Object.entries(files).map(([path, content]) => ({
        path,
        content,
        mode: "100644",
        type: "blob",
      })),
    });
    const commit = await this.github.repo("POST", "/git/commits", {
      message,
      parents,
      tree: tree.sha,
    });
    return commit.sha;
  }

  /**
   * @param {string} name
   * @param {string} sha
   */
  async branch(name, sha) {
    await this.github.repo("POST", "/git/refs", { ref: `refs/heads/${name}`, sha });
  }

  /** @param {Record<string, string>} [stableFiles] what only the stable branch has */
  async setUp(stableFiles = {}) {
    this.root = await this.commit([], "Initial commit", { "README.md": "functional test\n" });
    await this.branch(this.base, this.root);
    const stable =
      Object.keys(stableFiles).length > 0
        ? await this.commit([this.root], "Change the stable branch", stableFiles)
        : this.root;
    await this.branch(this.stable, stable);
  }

  /**
   * Open a pull request with one commit per set of files.
   *
   * @param {Record<string, string>[]} commits
   * @param {{ title?: string, body?: string, labels?: string[] }} [options]
   */
  async openPull(commits, { title = "Change something", body = "", labels = [] } = {}) {
    let head = this.root;
    for (const [index, files] of commits.entries()) {
      head = await this.commit([head], `${title}, commit ${index + 1}`, files);
    }
    const branch = `${this.prefix}/change`;
    await this.branch(branch, head);
    const pull = await this.github.createPull({ title, body, head: branch, base: this.base });
    this.pulls.add(pull.number);
    if (labels.length > 0) {
      await this.github.addLabels(pull.number, labels);
    }
    return pull;
  }

  /**
   * @param {any} pull
   * @param {"merge" | "squash" | "rebase"} [method]
   */
  async merge(pull, method = "merge") {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.github.repo("PUT", `/pulls/${pull.number}/merge`, { merge_method: method });
        break;
      } catch (error) {
        // GitHub has not computed yet whether the pull request is mergeable.
        if (attempt === 10 || !(error instanceof GitHubError && error.status === 405)) {
          throw error;
        }
        await sleep(2000);
      }
    }
    return this.github.getPull(pull.number);
  }

  /**
   * Run the action on the merge of a pull request.
   *
   * @param {any} pull
   * @param {Record<string, string>} inputs
   */
  runAction(pull, inputs) {
    return this.#run("pull_request_target", { action: "closed", pull_request: pull }, inputs);
  }

  /**
   * Comment on a pull request, and run the action on that comment as if someone
   * who may push had written it: in CI an app writes it, and the action obeys none.
   *
   * @param {any} pull
   * @param {string} body
   */
  async runComment(pull, body) {
    const collaborators = await this.github.list("/collaborators?permission=push");
    const user = collaborators.find((collaborator) => collaborator.type === "User");
    if (!user) {
      throw new Error("Nobody may push to the repository.");
    }
    const comment = await this.github.createComment(pull.number, body);
    const issue = { number: pull.number, pull_request: {} };
    const event = { action: "created", comment: { ...comment, user }, issue };
    return { comment, result: await this.#run("issue_comment", event, {}) };
  }

  /**
   * Run the action as the runner does.
   *
   * @param {string} eventName
   * @param {object} payload
   * @param {Record<string, string>} inputs
   */
  async #run(eventName, payload, inputs) {
    const directory = await mkdtemp(join(tmpdir(), "functional-"));
    try {
      const event = join(directory, "event.json");
      const output = join(directory, "output");
      await writeFile(event, JSON.stringify(payload));
      await writeFile(output, "");
      const { INPUT_TOKEN: _, ...inherited } = process.env;
      /** @type {NodeJS.ProcessEnv} */
      const env = {
        ...inherited,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: this.repository,
        GITHUB_STEP_SUMMARY: join(directory, "summary"),
        ...(await defaultInputs()),
        INPUT_TOKEN: this.token,
      };
      for (const [name, value] of Object.entries(inputs)) {
        env[`INPUT_${name.toUpperCase()}`] = value;
      }
      let failed = false;
      try {
        await run(process.execPath, [MAIN], { env });
      } catch {
        failed = true;
      }
      const outputs = parseOutputs(await readFile(output, "utf8"));
      const pullRequests = JSON.parse(outputs.pull_requests);
      for (const { number } of pullRequests) {
        if (number) {
          this.pulls.add(number);
        }
      }
      return { failed, conclusion: outputs.conclusion, summary: outputs.summary, pullRequests };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  /**
   * @template T
   * @param {string} what
   * @param {() => Promise<T | null | undefined>} read
   * @returns {Promise<T>}
   */
  async eventually(what, read) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      const value = await read();
      if (value) {
        return value;
      }
      await sleep(5000);
    }
    throw new Error(`Waited 5 minutes for ${what}.`);
  }

  async tearDown() {
    for (const pull of await this.github.list("/pulls?state=open")) {
      if (pull.head.ref.includes(this.prefix)) {
        this.pulls.add(pull.number);
      }
    }
    for (const number of this.pulls) {
      const pull = await this.github.getPull(number);
      if (pull.state === "open") {
        await this.github.repo("PATCH", `/pulls/${number}`, { state: "closed" });
      }
    }
    for (const prefix of [this.prefix, `mergify/bp/${this.prefix}`]) {
      for (const { ref } of await this.github.repo("GET", `/git/matching-refs/heads/${prefix}/`)) {
        await this.github.deleteBranch(ref.replace("refs/heads/", ""));
      }
    }
  }
}

/** The defaults the runner reads from `action.yml`. */
async function defaultInputs() {
  const manifest = await readFile(new URL("../../action.yml", import.meta.url), "utf8");
  const inputs = manifest.slice(manifest.indexOf("\ninputs:"), manifest.indexOf("\noutputs:"));
  /** @type {Record<string, string>} */
  const env = {};
  for (const [, name, block] of inputs.matchAll(/^ {2}(\w+):\n((?: {4}.*\n|\n)+)/gm)) {
    const value = /^ {4}default: (.*(?:\n {6}.*)*)/m.exec(block)?.[1] ?? "";
    env[`INPUT_${name.toUpperCase()}`] = value
      .replace(/^>-\n/, "")
      .replace(/^"(.*)"$/s, "$1")
      .split("\n")
      .map((line) => line.trim())
      .join(" ");
  }
  return env;
}

/** @param {string} text */
function parseOutputs(text) {
  /** @type {Record<string, string>} */
  const outputs = {};
  for (const match of text.matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) {
    outputs[match[1]] = match[3];
  }
  return outputs;
}
