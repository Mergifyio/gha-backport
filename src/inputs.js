import { BackportError } from "./errors.js";

const MAX_BRANCHES = 30;
const MAX_LABELS = 30;
const MAX_ASSIGNEES = 10;

/**
 * @typedef {object} Inputs
 * @property {string} token
 * @property {number | null} pullRequest
 * @property {string[]} branches
 * @property {RegExp[]} regexes
 * @property {boolean} ignoreConflicts
 * @property {string} mergeConflictStyle
 * @property {string[]} labels
 * @property {string} labelConflicts
 * @property {string[]} assignees
 * @property {string} title
 * @property {string} body
 * @property {boolean} comment
 * @property {string[]} commands
 */

/** @param {string} value */
const words = (value) => value.split(/\s+/).filter(Boolean);
/** @param {string} value */
const lines = (value) =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

/**
 * @template T
 * @param {string} name
 * @param {T[]} values
 * @param {number} max
 */
function atMost(name, values, max) {
  if (values.length > max) {
    throw new BackportError(`\`${name}\` takes at most ${max} values, not ${values.length}.`);
  }
  return values;
}

/** @param {string} source */
function compile(source) {
  try {
    // The workflow's author writes it, not whoever the action runs for.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    return new RegExp(`^(?:${source})`);
  } catch (error) {
    throw new BackportError(`\`regexes\`: ${/** @type {Error} */ (error).message}`);
  }
}

/** @param {string[]} branches */
export function checkBranchCount(branches) {
  return atMost("branches", branches, MAX_BRANCHES);
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {Inputs}
 */
export function readInputs(env) {
  /** @param {string} name */
  const input = (name) => env[`INPUT_${name.toUpperCase()}`] ?? "";

  const token = input("token").trim();
  if (!token) {
    throw new BackportError("`token` is empty.");
  }
  const pullRequest = input("pull_request").trim();
  if (pullRequest && !/^[1-9][0-9]*$/.test(pullRequest)) {
    throw new BackportError("`pull_request` is not a pull request number.");
  }
  const ignoreConflicts = input("ignore_conflicts").trim().toLowerCase() || "true";
  if (!["true", "false"].includes(ignoreConflicts)) {
    throw new BackportError("`ignore_conflicts` is `true` or `false`.");
  }
  const mergeConflictStyle = input("merge_conflict_style").trim() || "merge";
  if (!["merge", "diff3"].includes(mergeConflictStyle)) {
    throw new BackportError("`merge_conflict_style` is `merge` or `diff3`.");
  }
  const reportModes = input("report_mode")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (reportModes.some((mode) => !["check", "comment"].includes(mode))) {
    throw new BackportError("`report_mode` takes `check` and `comment`.");
  }

  return {
    token,
    pullRequest: pullRequest ? Number(pullRequest) : null,
    branches: checkBranchCount([...new Set(words(input("branches")))]),
    regexes: atMost("regexes", lines(input("regexes")), MAX_BRANCHES).map(compile),
    ignoreConflicts: ignoreConflicts === "true",
    mergeConflictStyle,
    labels: atMost("labels", lines(input("labels")), MAX_LABELS),
    labelConflicts: input("label_conflicts").trim(),
    assignees: atMost("assignees", lines(input("assignees")), MAX_ASSIGNEES),
    title: input("title"),
    body: input("body"),
    comment: reportModes.includes("comment"),
    commands: lines(input("command")),
  };
}
