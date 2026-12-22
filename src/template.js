export const TITLE_VARIABLES = ["title", "number", "author", "base", "destination_branch"];
export const BODY_VARIABLES = [
  ...TITLE_VARIABLES,
  "body",
  "cherry_pick_error",
  "cherry_picked_commits",
];

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * Replace each `{{ name }}` listed in `names`. There is no expression to
 * evaluate, and a value is never expanded again: titles and bodies are written
 * by anyone. Any other text stays as it is.
 *
 * @param {string} template
 * @param {string[]} names
 * @param {Record<string, string>} values
 */
export function render(template, names, values) {
  return template.replace(PLACEHOLDER, (placeholder, name) =>
    names.includes(name) ? values[name] : placeholder,
  );
}
