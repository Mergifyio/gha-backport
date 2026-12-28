import { BackportError, RetryableError } from "./errors.js";

/** @typedef {import("./github.js").GitHub} GitHub */

const MAX_REPLAYED_COMMITS = 50;
const CHERRY_PICK_BY_HAND = "Cherry-pick the pull request's commits onto the branch yourself.";

/**
 * @typedef {object} Commit
 * @property {string} sha
 * @property {string[]} parents
 * @property {string} message
 * @property {string} author what a rebase merge keeps of the commit it replays
 * @property {string} committer what every commit of one rebase merge shares
 */

/** @param {any} commit */
function toCommit(commit) {
  /** @param {any} person */
  const stamp = (person) => JSON.stringify([person?.name, person?.email, person?.date]);
  return /** @type {Commit} */ ({
    sha: commit.sha,
    parents: commit.parents.map((/** @type {any} */ parent) => parent.sha),
    message: commit.commit.message.trim(),
    author: stamp(commit.commit.author),
    committer: stamp(commit.commit.committer),
  });
}

/**
 * Parents first, otherwise in the order given.
 *
 * @param {Commit[]} commits
 */
function sortByAncestry(commits) {
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  /** @type {Set<Commit>} */
  const sorted = new Set();
  /** @type {Set<Commit>} */
  const visited = new Set();
  const stack = [...commits].reverse();
  while (stack.length > 0) {
    const commit = /** @type {Commit} */ (stack.at(-1));
    const parents = commit.parents
      .map((sha) => bySha.get(sha))
      .filter((parent) => parent !== undefined && !visited.has(parent));
    visited.add(commit);
    if (parents.length > 0) {
      stack.push(.../** @type {Commit[]} */ (parents).reverse());
    } else {
      stack.pop();
      sorted.add(commit);
    }
  }
  return [...sorted];
}

/**
 * The commits a merge commit brought in, without the merges of the base branch
 * into the pull request.
 *
 * @param {GitHub} github
 * @param {any} pull
 * @param {Commit} merge
 */
async function commitsOfMergeCommit(github, pull, merge) {
  const listed = await github.listPullCommits(pull.number);
  if (listed.length < pull.commits) {
    throw new BackportError(
      `GitHub lists only ${listed.length} of the ${pull.commits} commits of the pull request. ${CHERRY_PICK_BY_HAND}`,
    );
  }
  const commits = [];
  for (const commit of sortByAncestry(listed.map(toCommit))) {
    // Its message proves nothing: whoever wrote the pull request wrote it too.
    const mergesBase =
      commit.parents.length === 2 && (await github.isAncestor(commit.parents[1], merge.parents[0]));
    if (!mergesBase) {
      commits.push(commit);
    }
  }
  return commits;
}

/**
 * The commits a squash or a rebase merge wrote on the base branch: from the
 * last one, back to the first one GitHub does not link to the pull request.
 *
 * @param {GitHub} github
 * @param {any} pull
 * @param {Commit} last
 */
async function commitsWrittenOnBase(github, pull, last) {
  /** @type {Commit[] | undefined} */
  let pullCommits;
  const commits = [last];
  while (commits.length <= MAX_REPLAYED_COMMITS) {
    if (commits[0].parents.length !== 1) {
      throw new BackportError(
        `Commit ${commits[0].sha}, which the merge of the pull request wrote, does not have one parent. ${CHERRY_PICK_BY_HAND}`,
      );
    }
    const parentSha = commits[0].parents[0];
    const linked = await github.listPullsOfCommit(parentSha);
    if (
      linked.some(
        (other) =>
          other.number === pull.number && other.base.repo?.full_name === pull.base.repo.full_name,
      )
    ) {
      commits.unshift(toCommit(await github.getCommit(parentSha)));
      continue;
    }
    if (linked.length > 0 || commits.length >= pull.commits) {
      return commits;
    }

    // GitHub links the parent to nothing. It may be a direct push, or a commit
    // of this pull request GitHub did not link, or not yet.
    const parent = toCommit(await github.getCommit(parentSha));
    pullCommits ??= (await github.listPullCommits(pull.number)).map(toCommit);
    const sameMessage = pullCommits.filter((commit) => commit.message === parent.message);
    if (
      parent.committer === last.committer &&
      sameMessage.some((commit) => commit.author === parent.author)
    ) {
      commits.unshift(parent);
      continue;
    }
    // A rebase keeps the messages, so a last commit with one of its own is a squash.
    const squashed =
      commits.length === 1 &&
      pullCommits.length >= pull.commits &&
      !pullCommits.some((commit) => commit.message === last.message);
    if (sameMessage.length > 0 && !squashed) {
      throw new RetryableError(
        `GitHub does not link commit ${parentSha} to the pull request, although it has the message of one of its commits. ${CHERRY_PICK_BY_HAND}`,
      );
    }
    return commits;
  }
  throw new BackportError(
    `The merge of the pull request wrote more than ${MAX_REPLAYED_COMMITS} commits. ${CHERRY_PICK_BY_HAND}`,
  );
}

/**
 * The commits to cherry-pick, oldest first, for each way GitHub merges a pull
 * request.
 *
 * @param {GitHub} github
 * @param {any} pull
 * @returns {Promise<Commit[]>}
 */
export async function commitsToCherryPick(github, pull) {
  const merge = toCommit(await github.getCommit(pull.merge_commit_sha));
  if (merge.parents.length > 2) {
    throw new BackportError(
      `The pull request was merged by a commit with more than 2 parents. ${CHERRY_PICK_BY_HAND}`,
    );
  }
  const commits =
    merge.parents.length === 2
      ? await commitsOfMergeCommit(github, pull, merge)
      : await commitsWrittenOnBase(github, pull, merge);
  const nested = commits.find((commit) => commit.parents.length > 1);
  if (nested) {
    throw new BackportError(
      `The pull request contains a merge commit (${nested.sha.slice(0, 7)}), which cannot be backported. ${CHERRY_PICK_BY_HAND}`,
    );
  }
  return commits;
}
