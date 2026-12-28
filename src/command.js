/** @param {string} text */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The branches a comment asks a backport to, or null when it asks for none.
 * A quoted line, or one in a code block, asks for nothing.
 *
 * @param {string} body
 * @param {string[]} commands
 * @returns {string[] | null}
 */
export function parseCommand(body, commands) {
  if (commands.length === 0) {
    return null;
  }
  const words = commands.map((command) =>
    command.trim().split(/\s+/).map(escapeRegExp).join("\\s+"),
  );
  // The words are escaped, and what is around them cannot backtrack.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const pattern = new RegExp(`^ {0,3}(?:${words.join("|")})(?:\\s+(.*))?$`, "i");

  /** @type {string[] | null} */
  let branches = null;
  /** @type {string | null} */
  let fence = null;
  for (const line of body.split(/\r\n|\r|\n/)) {
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    const marker = opening?.[1];
    const info = line.slice(opening?.[0].length ?? 0);
    if (fence !== null) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && /^[ \t]*$/.test(info)) {
        fence = null;
      }
      continue;
    }
    // Backticks with another one after them are inline code, not a block.
    if (marker && !(marker[0] === "`" && info.includes("`"))) {
      fence = marker;
      continue;
    }
    const match = pattern.exec(line);
    if (match) {
      branches = [...(branches ?? []), ...(match[1] ?? "").split(/\s+/).filter(Boolean)];
    }
  }
  return branches === null ? null : [...new Set(branches)];
}
