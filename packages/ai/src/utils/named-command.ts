/**
 * Whether a message to a coding agent names something the agent runs or loads because it is named: a slash command or a skill. Such a thing can allow tools in advance,
 * and to the agent its name in a message is the person's own word, so a message nobody typed (an API key's) may name none. Shared by the backend, which refuses it
 * early, and the computer, which judges what the agent would get.
 *
 * Measured with Claude Code 2.1.355 by way of claude-agent-acp 0.120.1: a command counts at the very start of the first text, and nowhere else (not behind a space or a line
 * break, not in the middle, no `!` and no `#`). codex-acp 2.18.0 takes white space off first (`parseCommand`). Both are covered by one rule, on the safe side: the first
 * character that is no white space. Codex 0.180.0 loads a skill named with a dollar sign anywhere in the text, and a plugin by its link (`codex-rs/skills/src/mentions.rs`).
 */

const COMMAND = /^\s*\//u;
/** A name as Codex reads it. */
const DOLLAR_NAME = /\$([\w:-]+)/gu;
const LETTER = /[a-z]/iu;
const PLUGIN_LINK = /\[@[\w:-]+\]\s*\(\s*plugin:/iu;
/** The variables Codex itself takes for no skill (`is_common_env_var`). */
const VARIABLES = new Set(["HOME", "LANG", "PATH", "PWD", "SHELL", "TEMP", "TERM", "TMP", "TMPDIR", "USER", "XDG_CONFIG_HOME"]);

export const beginsWithCommand = (text: string): boolean => COMMAND.test(text);

/** An amount of money (`$5`) is no name: one has a letter in it. */
export const namesCodexSkill = (text: string): boolean =>
    PLUGIN_LINK.test(text) ||
    Array.from(text.matchAll(DOLLAR_NAME), ([, name = ""]) => name).some((name) => LETTER.test(name) && !VARIABLES.has(name.toUpperCase()));
