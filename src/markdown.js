/** @param {string} text */
function longestBacktickRun(text) {
  return Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
}

/**
 * Show untrusted text as is: no link, mention or markup survives in it.
 *
 * @param {string} text
 */
export function codeSpan(text) {
  const line = text.replace(/\s+/g, " ");
  const fence = "`".repeat(longestBacktickRun(line) + 1);
  const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${fence}${pad}${line}${pad}${fence}`;
}

/** @param {string} text */
export function codeBlock(text) {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}\n${text.trimEnd()}\n${fence}\n`;
}

const ELLIPSIS = "\n(…)\n";

/**
 * Cut `text` to `maxBytes`, at the end of a line, and close the code block the
 * cut leaves open.
 *
 * @param {string} text
 * @param {number} maxBytes
 */
export function truncate(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) {
    return text;
  }
  // Room for the ellipsis and a closing fence, whatever its length.
  const room = maxBytes - Buffer.byteLength(ELLIPSIS) - longestBacktickRun(text) - 1;
  if (room <= 0) {
    return "";
  }
  let kept = Buffer.from(text)
    .subarray(0, room)
    .toString("utf8")
    .replace(/\uFFFD+$/, "");
  const lastLine = kept.lastIndexOf("\n");
  if (lastLine > 0) {
    kept = kept.slice(0, lastLine);
  }
  /** @type {string | null} */
  let open = null;
  for (const line of kept.split("\n")) {
    const fence = /^`{3,}/.exec(line)?.[0];
    if (fence && open === null) {
      open = fence;
    } else if (fence && open !== null && fence.length >= open.length) {
      open = null;
    }
  }
  return `${kept}${open === null ? "" : `\n${open}`}${ELLIPSIS}`;
}
