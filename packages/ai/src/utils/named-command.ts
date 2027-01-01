/**
 * Whether a message to a coding agent names something the agent runs or loads because it is named: a slash command or a skill. Such a thing can allow tools in advance,
 * and to the agent its name in a message is the person's own word, so a message nobody typed (an API key's) may name none. Shared by the backend, which refuses it
 * early, and the computer, which judges what the agent would get.
 *
 * Measured with Claude Code 2.1.355 by way of claude-agent-acp 0.120.1: a command counts at the very start of the first text, and nowhere else (not behind a space or a line
 * break, not in the middle, no `!` and no `#`). codex-acp 2.18.0 takes white space off first (`parseCommand`). Both are covered by one rule, on the safe side: the first
 * character that is no white space. Codex 0.180.0 loads a skill named with a dollar sign anywhere in the text, and a skill, an app or a plugin by its link (`codex-rs/skills/src/mentions.rs`).
 */

const COMMAND = /^\s*\//u;
/** A name as Codex reads it. */
const DOLLAR_NAME = /\$([\w:-]+)/gu;
const LETTER = /[a-z]/iu;
const SHELL_NAME = /^(?:\w+|.+)/u;
/** A link that names a skill or an app. Codex goes by where it leads (`[$1](/x/SKILL.md)`), so its name can be anything, a number too. */
const DOLLAR_LINK = /\[\$[\w:-]+\]\s*\(/u;
const DOLLAR_LINKS = new RegExp(DOLLAR_LINK, "gu");
const PLUGIN_LINK = /\[@[\w:-]+\]\s*\(\s*plugin:/iu;
const PLUGIN_LINKS = new RegExp(PLUGIN_LINK, "giu");
/** The variables Codex itself takes for no skill (`is_common_env_var`). */
const VARIABLES = new Set(["HOME", "LANG", "PATH", "PWD", "SHELL", "TEMP", "TERM", "TMP", "TMPDIR", "USER", "XDG_CONFIG_HOME"]);

export const beginsWithCommand = (text: string): boolean => COMMAND.test(text);

/** An amount of money (`$5`) is no name: one has a letter in it. */
const isSkillName = (name: string): boolean => LETTER.test(name) && !VARIABLES.has(name.toUpperCase());

export const namesCodexSkill = (text: string): boolean =>
    PLUGIN_LINK.test(text) || DOLLAR_LINK.test(text) || Array.from(text.matchAll(DOLLAR_NAME), ([, name = ""]) => name).some((name) => isSkillName(name));

/** `name` in braces. They close where a shell ends the name, so `$DIR-old` still means the same there (`${DIR-old}` is another thing). */
const inBraces = (name: string): string => name.replace(SHELL_NAME, (own) => `\${${own}}`);

/** `text` in which no name calls a skill or a plugin of Codex's: a name has to stand right behind its sign, so `$deploy` is written `${deploy}`. */
export const withoutCodexNames = (text: string): string =>
    text
        .replaceAll(DOLLAR_LINKS, (link) => link.replaceAll(DOLLAR_NAME, (_whole: string, name: string) => inBraces(name)))
        .replaceAll(DOLLAR_NAME, (whole: string, name: string) => (isSkillName(name) ? inBraces(name) : whole))
        .replaceAll(PLUGIN_LINKS, (link) => link.replace("@", "@ "));
