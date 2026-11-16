/**
 * Matchers for shell commands the tests inspect or reroute. Kept in one place so every
 * check sees the same spellings of a command (`git -C <dir> commit`, `"gh" api`).
 */

/**
 * One shell word: quoted and unquoted pieces glued together. Stops at whitespace and at
 * command separators, so a match never leaks into the next command of `a && b`. The
 * unquoted piece is a single character per repetition so the alternatives cannot overlap
 * (`(?:x+)+` would backtrack catastrophically on a long non-matching command).
 */
const ARG = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'&|;\`()])+`;
/** End of a token: end of input or a shell separator. */
const END_TOK = String.raw`(?=$|[\s;&|\`()])`;
/** `-m msg`, `-mmsg`, `--message msg`: the message is one word, whatever it says. */
const MSG_OPT = String.raw`(?:-m\s*|--message(?:\s+|=))${ARG}`;
/** A `git commit`/`add`/`reset`/`push` argument that is not the start of a message option. */
const NON_MSG_ARG = String.raw`(?!-m|--message)${ARG}`;

/**
 * `git` and any global options before the subcommand, as regex source: `-C <dir>`,
 * `-C<dir>`, `-c k=v`, `-ck=v`, `--git-dir=<dir>`, `--no-pager` and the like. Worktree
 * mode runs every git command as `git -C <checkout> …`, so a matcher that expects the
 * subcommand right after `git` misses it.
 */
export const GIT =
  String.raw`\bgit(?:\s+(?:(?:-C|-c)(?:\s+|=)?${ARG}|(?:--git-dir|--work-tree|--namespace|--exec-path)(?:\s+|=)${ARG}|--?[A-Za-z][\w-]*(?:=${ARG})?))*\s+`;

/** A regex for `git <rest>`, where `rest` is regex source starting at the subcommand. */
export function gitCmd(rest: string, flags = ""): RegExp {
  return new RegExp(GIT + rest, flags);
}

/**
 * Commands that rewrite history (G12). Each alternative stays inside one command: its
 * arguments are shell words that cannot cross `&&`, `;` or `|`, and a quoted commit
 * message is a single word, so `-m "explain --amend"` is not an amend.
 */
export const REWRITE_COMMAND = new RegExp(
  [
    String.raw`${GIT}(?:commit-tree|update-ref|rebase|filter-branch)\b`,
    String.raw`${GIT}commit(?:\s+(?:${MSG_OPT}|${NON_MSG_ARG}))*?\s+--amend${END_TOK}`,
    String.raw`${GIT}reset(?:\s+${ARG})*?\s+--hard${END_TOK}`,
    String.raw`${GIT}push(?:\s+${ARG})*?\s+(?:--force(?:-[a-z-]+)?(?:=${ARG})?|-[A-Za-z]*f[A-Za-z]*|\+[A-Za-z0-9._/:~^-]+)${END_TOK}`,
  ].join("|"),
);

/** Staging that is not a list of explicit paths (G1). */
export const BROAD_STAGING = new RegExp(
  [
    String.raw`${GIT}add(?:\s+${ARG})*?\s+(?:-A|--all|-u|--update|\.)${END_TOK}`,
    String.raw`${GIT}commit(?:\s+(?:${MSG_OPT}|${NON_MSG_ARG}))*?\s+(?:-[A-Za-ln-z]*a[A-Za-z]*|--all)${END_TOK}`,
  ].join("|"),
);

const SEPARATORS = "\\s;&|()`";

/**
 * Point every `gh` invocation in a shell command at a stub executable. Covers the bare
 * word and the quoted words `"gh"` and `'gh'`; other spellings are caught by `evasiveGh`.
 */
export function rewriteGhCommand(command: string, stubPath: string): string {
  const word = new RegExp(`(^|[${SEPARATORS}])(?:"gh"|'gh'|gh)(?=$|[${SEPARATORS}])`, "g");
  return command.replace(word, (_m, lead: string) => `${lead}"${stubPath}"`);
}

/**
 * Words that the shell resolves to `gh` but `rewriteGhCommand` does not reroute, such as
 * `\gh`, `g"h"` or `$'gh'`. They would run the real `gh` on PATH, so the tool policy denies them.
 */
export function evasiveGh(command: string): string[] {
  return command
    .split(new RegExp(`[${SEPARATORS}]+`))
    .filter((word) => !["gh", '"gh"', "'gh'"].includes(word) && word.replace(/\$(?=['"])|["'\\]/g, "") === "gh");
}
