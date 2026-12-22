import { Backporter, resolveBranches } from "./backport.js";
import { parseCommand } from "./command.js";
import { BackportError } from "./errors.js";
import { checkBranchCount } from "./inputs.js";
import { codeSpan, truncate } from "./markdown.js";
import { report } from "./report.js";

/** @typedef {import("./github.js").GitHub} GitHub */
/** @typedef {import("./inputs.js").Inputs} Inputs */
/** @typedef {import("./runner.js").Runner} Runner */

const MAX_COMMENT_BYTES = 65_535;

/** @param {number} commentId */
const answerMarker = (commentId) => `<!-- gha-backport: answer to ${commentId} -->`;

/** What the action does for one event. */
export class Action {
  /** @type {Promise<{ id: number }> | undefined} */
  #viewer;

  /**
   * @param {object} options
   * @param {GitHub} options.github
   * @param {Inputs} options.inputs
   * @param {Runner} options.runner
   * @param {string} options.eventName
   * @param {any} options.event
   * @param {string} options.serverUrl
   */
  constructor({ github, inputs, runner, eventName, event, serverUrl }) {
    this.github = github;
    this.inputs = inputs;
    this.runner = runner;
    this.eventName = eventName;
    this.event = event;
    this.serverUrl = serverUrl;
  }

  async run() {
    const { branches, regexes } = this.inputs;
    const named = branches.length > 0 || regexes.length > 0;
    const ofComment = this.eventName === "issue_comment";
    if (ofComment && !named) {
      return this.#answerComment();
    }
    if (ofComment && !this.inputs.pullRequest) {
      // Anyone can comment: no comment starts a step written for a merge.
      return this.#skip("On a comment, `branches` and `regexes` also need `pull_request`.");
    }
    const number = this.inputs.pullRequest ?? this.event.pull_request?.number;
    if (!number) {
      throw new BackportError("The event has no pull request: set `pull_request`.");
    }
    if (!named && this.eventName.startsWith("pull_request")) {
      if (this.event.action !== "closed") {
        return this.#skip("No branch is named, and comments wait for the merge.");
      }
      return this.#runWaitingCommands(await this.github.getPull(number));
    }

    const pull = await this.github.getPull(number);
    if (!pull.merged) {
      return this.#skip(`#${number} is not merged.`);
    }
    const matched = await resolveBranches(this.github, branches, regexes);
    if (matched.length === 0) {
      throw new BackportError(
        "No destination branches found. Name at least one in `branches`, or change `regexes` to match one.",
      );
    }
    const targets = checkBranchCount(
      matched.filter((branch) => branch !== pull.base.ref || branches.includes(branch)),
    );
    if (targets.length === 0) {
      return this.#skip("`regexes` only matches the branch the pull request was merged into.");
    }
    const explicit = ofComment || this.eventName === "workflow_dispatch";
    const results = await this.#backport(pull, targets, explicit);
    const outcome = report(results);
    this.#publish([outcome]);
    // An event that finds every backport already open has nothing to announce.
    const news = results.some((result) => result.status !== "existing");
    if (this.inputs.comment && news) {
      const body = truncate(`#### ${outcome.title}\n\n${outcome.summary}`, MAX_COMMENT_BYTES);
      await this.#comment(number, body, (previous) => previous === body);
    }
  }

  /** The comment of an `issue_comment` event. */
  async #answerComment() {
    const { comment, issue, action } = this.event;
    if (action !== "created" || !issue.pull_request) {
      return this.#skip("The event is not a new comment on a pull request.");
    }
    const branches = parseCommand(comment.body ?? "", this.inputs.commands);
    if (branches === null) {
      return this.#skip("The comment asks for no backport.");
    }
    if (!(await this.github.canWrite(comment.user))) {
      await this.github.react(comment.id, "confused").catch(() => {});
      return this.#skip(`${comment.user.login} may not push to the repository.`);
    }
    await this.github.react(comment.id, "eyes").catch(() => {});

    const pull = await this.github.getPull(issue.number);
    if (branches.length > 0 && !pull.merged) {
      const closed = pull.state === "closed";
      await this.#answer(
        pull.number,
        comment.id,
        closed
          ? "The pull request was closed without being merged: there is nothing to backport."
          : `Waiting for the merge of the pull request to backport it to ${branches.map(codeSpan).join(", ")}.`,
      );
      return this.#skip(`#${pull.number} is not merged.`);
    }
    this.#publish([await this.#runCommand(pull, comment.id, branches)]);
  }

  /**
   * The commands posted before the merge. Read again from the comments: who
   * may push is decided now, and a deleted comment asks for nothing.
   *
   * @param {any} pull
   */
  async #runWaitingCommands(pull) {
    if (!pull.merged) {
      return this.#skip(`#${pull.number} is not merged.`);
    }
    const outcomes = [];
    for (const comment of await this.github.listComments(pull.number)) {
      const branches = parseCommand(comment.body ?? "", this.inputs.commands);
      if (
        !branches?.length ||
        !comment.user ||
        Date.parse(comment.created_at) > Date.parse(pull.merged_at) ||
        !(await this.github.canWrite(comment.user))
      ) {
        continue;
      }
      outcomes.push(await this.#runCommand(pull, comment.id, branches));
    }
    if (outcomes.length === 0) {
      return this.#skip("No comment asked for a backport before the merge.");
    }
    this.#publish(outcomes);
  }

  /**
   * @param {any} pull
   * @param {number} commentId
   * @param {string[]} branches
   */
  async #runCommand(pull, commentId, branches) {
    let outcome;
    try {
      if (branches.length === 0) {
        throw new BackportError(
          `Name at least one branch, as in ${codeSpan(`${this.inputs.commands[0]} <branch>`)}.`,
        );
      }
      outcome = report(await this.#backport(pull, checkBranchCount(branches), true));
    } catch (error) {
      if (!(error instanceof BackportError)) {
        throw error;
      }
      outcome = {
        conclusion: "failure",
        title: "No backports have been created",
        summary: error.message,
        pullRequests: [],
      };
    }
    await this.#answer(pull.number, commentId, `#### ${outcome.title}\n\n${outcome.summary}`);
    return outcome;
  }

  /**
   * Answer a comment, in the answer it already has if any.
   *
   * @param {number} number
   * @param {number} commentId
   * @param {string} text
   */
  async #answer(number, commentId, text) {
    const marker = answerMarker(commentId);
    const body = `${marker}\n${truncate(text, MAX_COMMENT_BYTES - marker.length - 1)}`;
    await this.#comment(number, body, (previous) => previous.startsWith(marker));
  }

  /**
   * Write a comment, over the one it replaces if any. The backports are done by
   * then: a comment that cannot be written is worth a warning, not a failure.
   *
   * @param {number} number
   * @param {string} body
   * @param {(previous: string) => boolean} replaces
   */
  async #comment(number, body, replaces) {
    try {
      this.#viewer ??= this.github.viewer();
      const { id } = await this.#viewer;
      // Anyone can write the same text: only the token's own comment counts.
      const previous = (await this.github.listComments(number)).find(
        (comment) => comment.user?.id === id && replaces(comment.body ?? ""),
      );
      if (!previous) {
        await this.github.createComment(number, body);
      } else if (previous.body !== body) {
        await this.github.updateComment(previous.id, body);
      }
    } catch (error) {
      this.runner.warn(`Could not comment on #${number}: ${/** @type {Error} */ (error).message}`);
    }
  }

  /**
   * @param {any} pull
   * @param {string[]} branches
   * @param {boolean} explicit
   */
  async #backport(pull, branches, explicit) {
    const backporter = new Backporter({
      github: this.github,
      pull,
      inputs: this.inputs,
      serverUrl: this.serverUrl,
      explicit,
      log: (message) => this.runner.log(message),
      warn: (message) => this.runner.warn(message),
    });
    const results = [];
    for (const branch of branches) {
      results.push(await backporter.backport(branch));
    }
    return results;
  }

  /** @param {string} reason */
  #skip(reason) {
    this.runner.log(`Nothing to do. ${reason}`);
    this.runner.setOutput("conclusion", "skipped");
    this.runner.setOutput("pull_requests", "[]");
    this.runner.setOutput("summary", reason);
  }

  /** @param {ReturnType<typeof report>[]} outcomes */
  #publish(outcomes) {
    const failures = outcomes.filter((outcome) => outcome.conclusion === "failure");
    const summary = outcomes
      .map((outcome) => `#### ${outcome.title}\n\n${outcome.summary}`)
      .join("\n\n");
    this.runner.log(summary);
    this.runner.addSummary(summary);
    this.runner.setOutput("conclusion", failures.length > 0 ? "failure" : "success");
    this.runner.setOutput(
      "pull_requests",
      JSON.stringify(outcomes.flatMap((outcome) => outcome.pullRequests)),
    );
    this.runner.setOutput("summary", summary);
    if (failures.length > 0) {
      this.runner.fail(failures.map((outcome) => outcome.title).join("\n"));
    }
  }
}
