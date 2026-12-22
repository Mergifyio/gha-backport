/** A backport that cannot be done, for a reason its reader can act on. */
export class BackportError extends Error {
  /**
   * @param {string} message
   * @param {{ conflicting?: boolean }} [options]
   */
  constructor(message, { conflicting = false } = {}) {
    super(message);
    this.conflicting = conflicting;
  }
}

/** GitHub's answer is likely to change in a moment. */
export class RetryableError extends Error {}
