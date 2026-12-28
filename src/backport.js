import { setTimeout as sleep } from "node:timers/promises";
import { commitsToCherryPick } from "./commits.js";
import { BackportError, RetryableError } from "./errors.js";
import { BranchTakenError, pushBackport } from "./git.js";
import { GitHubError } from "./github.js";
import { codeSpan, truncate } from "./markdown.js";
import { BODY_VARIABLES, render, TITLE_VARIABLES } from "./template.js";

/** @typedef {import("./github.js").GitHub} GitHub */
/** @typedef {import("./inputs.js").Inputs} Inputs */

/**
 * @typedef {object} Result
 * @property {string} branch
 * @property {"created" | "existing" | "not_needed" | "failed"} status
 * @property {number | null} number
 * @property {string | null} url
 * @property {boolean} conflicting
 * @property {string} details Markdown
 */

const MAX_SCANNED_BRANCHES = 1000;
const MAX_BODY_BYTES = 65_535;
const MAX_TITLE_LENGTH = 256;
const BACKPORT_PREFIX = "mergify/bp/";
const CHECK_OUT_THE_PULL_REQUEST =
  "To fix up this pull request, you can check it out locally. See documentation: https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/checking-out-pull-requests-locally";

/**
 * The delays between the attempts at what GitHub may not serve yet. The tests
 * shorten them.
 */
export const delays = {
  mergedCommits: [5_000, 10_000, 20_000, 40_000, 80_000],
  openingPull: [5_000, 10_000, 15_000],
};

/**
 * @param {number} number
 * @param {string} branch
 */
export function destinationBranch(number, branch) {
  return `${BACKPORT_PREFIX}${branch}/pr-${number}`;
}

/**
 * The branches named, and those a regex matches, backports excepted.
 *
 * @param {GitHub} github
 * @param {string[]} branches
 * @param {RegExp[]} regexes
 */
export async function resolveBranches(github, branches, regexes) {
  if (regexes.length === 0) {
    return branches;
  }
  const names = await github.listBranches(MAX_SCANNED_BRANCHES);
  if (names.length > MAX_SCANNED_BRANCHES) {
    throw new BackportError(
      `The repository has more than ${MAX_SCANNED_BRANCHES} branches, the most \`regexes\` is matched against. Name the branches in \`branches\` instead.`,
    );
  }
  const matched = names.filter(
    (name) => !name.startsWith(BACKPORT_PREFIX) && regexes.some((regex) => regex.test(name)),
  );
  return [...new Set([...branches, ...matched])];
}

/** Backports one merged pull request, a branch at a time. */
export class Backporter {
  /** @type {Promise<string[]> | undefined} */
  #commits;
  /** @type {Promise<{ login: string, id: number }> | undefined} */
  #user;

  /**
   * @param {object} options
   * @param {GitHub} options.github
   * @param {any} options.pull
   * @param {Inputs} options.inputs
   * @param {string} options.serverUrl
   * @param {boolean} options.explicit asked for by someone, not by a rule
   * @param {(message: string) => void} options.log
   * @param {(message: string) => void} options.warn
   */
  constructor({ github, pull, inputs, serverUrl, explicit, log, warn }) {
    this.github = github;
    this.pull = pull;
    this.inputs = inputs;
    this.serverUrl = serverUrl;
    this.explicit = explicit;
    this.log = log;
    this.warn = warn;
  }

  /** @param {string} branch */
  async backport(branch) {
    this.log(`Backporting to ${branch}`);
    try {
      return await this.#backport(branch);
    } catch (error) {
      const { message } = /** @type {Error} */ (error);
      const conflicting = error instanceof BackportError && error.conflicting;
      const reason =
        error instanceof GitHubError
          ? `GitHub answered ${error.status}: ${codeSpan(message)}`
          : message;
      return /** @type {Result} */ ({
        branch,
        status: "failed",
        number: null,
        url: null,
        conflicting,
        details: `Backport to branch ${codeSpan(branch)} failed${conflicting ? " due to conflicts" : ""}\n\n${reason}`,
      });
    }
  }

  /**
   * @param {string} branch
   * @returns {Promise<Result>}
   */
  async #backport(branch) {
    const destination = destinationBranch(this.pull.number, branch);
    const existing = await this.#existingBackport(branch, destination);
    if (existing) {
      return this.#existing(branch, existing);
    }
    if (!(await this.github.branchExists(branch))) {
      throw new BackportError(`The repository has no branch ${codeSpan(branch)}.`);
    }

    this.#commits ??= this.#readCommits();
    const commits = await this.#commits;
    this.#user ??= this.github.viewer();
    const user = await this.#user;

    let pushed;
    let conflicts;
    try {
      ({ pushed, conflicts } = await pushBackport({
        remote: { url: `${this.serverUrl}/${this.github.repository}`, token: this.inputs.token },
        user,
        noreplyHost: new URL(this.serverUrl).hostname,
        target: branch,
        destination,
        commits,
        ignoreConflicts: this.inputs.ignoreConflicts,
        conflictStyle: this.inputs.mergeConflictStyle,
      }));
    } catch (error) {
      if (!(error instanceof BranchTakenError)) {
        throw error;
      }
      // Another run of the action got there first.
      const other = await this.#pullBeingOpened(branch, destination);
      if (other) {
        return this.#existing(branch, other);
      }
      throw new BackportError(
        `${error.message}\nBranch ${codeSpan(destination)} was pushed meanwhile. Run the job again.`,
      );
    }
    if (!pushed) {
      return {
        branch,
        status: "not_needed",
        number: null,
        url: null,
        conflicting: false,
        details: `No backport to branch ${codeSpan(branch)} was needed: it already has the changes`,
      };
    }

    // One that exists already is this run's: GitHub opened it, and its answer got
    // lost. No other run opens a pull request from a branch it did not push.
    const opened =
      (await this.#open(branch, destination, commits, conflicts)) ??
      (await this.#pullBeingOpened(branch, destination));
    if (!opened) {
      throw new BackportError("GitHub says the pull request exists, but does not list it.");
    }
    await this.#finish(opened.number, conflicts);
    return {
      branch,
      status: "created",
      number: opened.number,
      url: opened.html_url,
      conflicting: conflicts !== "",
      details: `[#${opened.number} ${codeSpan(opened.title)}](${opened.html_url}) has been created for branch ${codeSpan(branch)}${conflicts ? " but encountered conflicts" : ""}`,
    };
  }

  /**
   * @param {string} branch
   * @param {any} pull
   * @returns {Result}
   */
  #existing(branch, pull) {
    return {
      branch,
      status: "existing",
      number: pull.number,
      url: pull.html_url,
      conflicting: false,
      details: `[#${pull.number} ${codeSpan(pull.title)}](${pull.html_url}) already exists for branch ${codeSpan(branch)}`,
    };
  }

  /**
   * The backport an earlier run opened. Without one, the branch that run may
   * have left behind is deleted.
   *
   * @param {string} branch
   * @param {string} destination
   */
  async #existingBackport(branch, destination) {
    const pulls = await this.github.listPullsFrom(destination);
    const found = this.#findBackport(pulls, branch);
    if (found) {
      return found;
    }
    const other = pulls.find((pull) => pull.state === "open");
    if (other) {
      throw new BackportError(
        `Branch ${codeSpan(destination)} already heads #${other.number}, open to ${codeSpan(other.base.ref)}. Change the base of that pull request, or close it and delete the branch, then run the job again.`,
      );
    }
    if (await this.github.branchExists(destination)) {
      // It may be another run's, about to open its pull request.
      const opened = pulls.length > 0 ? null : await this.#pullBeingOpened(branch, destination);
      if (opened) {
        return opened;
      }
      this.log(`Deleting ${destination}, which no open pull request uses`);
      await this.github.deleteBranch(destination);
    }
    return null;
  }

  /**
   * @param {any[]} pulls
   * @param {string} branch
   */
  #findBackport(pulls, branch) {
    const toBranch = pulls.filter((pull) => pull.base.ref === branch);
    return (
      toBranch.find((pull) => pull.state === "open") ??
      // Someone who asks again for a backport closed unmerged wants a new one.
      toBranch.find((pull) => pull.merged_at || !this.explicit) ??
      null
    );
  }

  /**
   * @param {string} branch
   * @param {string} destination
   */
  async #pullBeingOpened(branch, destination) {
    for (const delay of [0, ...delays.openingPull]) {
      await sleep(delay);
      const pull = this.#findBackport(await this.github.listPullsFrom(destination), branch);
      if (pull) {
        return pull;
      }
    }
    return null;
  }

  async #readCommits() {
    let error;
    for (const delay of [0, ...delays.mergedCommits]) {
      await sleep(delay);
      try {
        const commits = await commitsToCherryPick(this.github, this.pull);
        return commits.map((commit) => commit.sha);
      } catch (caught) {
        if (!(caught instanceof RetryableError)) {
          throw caught;
        }
        error = caught;
        this.log(caught.message);
      }
    }
    throw error;
  }

  /**
   * Open the pull request, or return null when GitHub says it is open already.
   *
   * @param {string} branch
   * @param {string} destination
   * @param {string[]} commits
   * @param {string} conflicts
   */
  async #open(branch, destination, commits, conflicts) {
    const { title, body } = this.#text(branch, commits, conflicts);
    try {
      return await this.github.createPull({ title, body, head: destination, base: branch });
    } catch (error) {
      if (error instanceof GitHubError && /pull request already exists/i.test(error.message)) {
        return null;
      }
      // A branch no pull request uses is of no use to anyone.
      await this.github.deleteBranch(destination).catch(() => {});
      if (error instanceof GitHubError && error.status === 403) {
        throw new BackportError(
          `GitHub refused to let the token open a pull request: ${codeSpan(error.message)}. The job needs the \`contents: write\` and \`pull-requests: write\` permissions. With the default \`GITHUB_TOKEN\`, "Allow GitHub Actions to create and approve pull requests" must also be on in the Actions settings of the repository.`,
        );
      }
      throw error;
    }
  }

  /**
   * @param {string} branch
   * @param {string[]} commits
   * @param {string} conflicts
   */
  #text(branch, commits, conflicts) {
    const values = {
      title: this.pull.title,
      number: String(this.pull.number),
      author: this.pull.user?.login ?? "ghost",
      base: this.pull.base.ref,
      destination_branch: branch,
      body: this.pull.body ?? "",
      cherry_pick_error: "",
      cherry_picked_commits: commits.join("\n"),
    };
    const title = this.#title(values);
    if (conflicts) {
      const without = render(this.inputs.body, BODY_VARIABLES, values);
      values.cherry_pick_error = truncate(
        `${conflicts}${CHECK_OUT_THE_PULL_REQUEST}`,
        Math.max(0, MAX_BODY_BYTES - Buffer.byteLength(without)),
      );
    }
    const body = render(this.inputs.body, BODY_VARIABLES, values);
    return { title, body: truncate(body, MAX_BODY_BYTES) };
  }

  /**
   * The title, with the original one cut when GitHub would refuse the whole.
   *
   * @param {Record<string, string>} values
   */
  #title(values) {
    const title = render(this.inputs.title, TITLE_VARIABLES, values);
    const excess = [...title].length - MAX_TITLE_LENGTH;
    if (excess <= 0) {
      return title;
    }
    const original = [...values.title];
    const cut = `${original.slice(0, Math.max(0, original.length - excess - 1)).join("")}…`;
    const shorter = render(this.inputs.title, TITLE_VARIABLES, { ...values, title: cut });
    return [...shorter].slice(0, MAX_TITLE_LENGTH).join("");
  }

  /**
   * @param {number} number
   * @param {string} conflicts
   */
  async #finish(number, conflicts) {
    const { labels, labelConflicts } = this.inputs;
    const allLabels = [...labels, ...(conflicts && labelConflicts ? [labelConflicts] : [])];
    if (allLabels.length > 0) {
      await this.#orWarn(`label #${number}`, this.github.addLabels(number, allLabels));
    }
    const assignees = this.#assignees();
    if (assignees.length > 0) {
      await this.#orWarn(`assign #${number}`, this.github.addAssignees(number, assignees));
    }
    if (conflicts) {
      const comment = truncate(`${conflicts}${CHECK_OUT_THE_PULL_REQUEST}`, MAX_BODY_BYTES);
      await this.#orWarn(
        `comment the conflicts on #${number}`,
        this.github.createComment(number, comment),
      );
    }
  }

  #assignees() {
    const people = {
      author: this.pull.user?.login ?? "",
      merged_by: this.pull.merged_by?.login ?? "",
    };
    const logins = this.inputs.assignees
      .map((assignee) => render(assignee, Object.keys(people), people).trim())
      // GitHub assigns no app.
      .filter((login) => login && !login.endsWith("[bot]"));
    return [...new Set(logins)];
  }

  /**
   * The backport is open: what it lacks is worth a warning, not a failure that
   * says there is none.
   *
   * @param {string} what
   * @param {Promise<unknown>} call
   */
  async #orWarn(what, call) {
    try {
      await call;
    } catch (error) {
      this.warn(`Could not ${what}: ${/** @type {Error} */ (error).message}`);
    }
  }
}
