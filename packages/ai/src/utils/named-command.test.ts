import { describe, expect, it } from "vitest";

import { beginsWithCommand, namesCodexSkill } from "./named-command";

describe("a message that names a command", () => {
    it.each(["/w", "/w and more", " /w", "\n\n/w", "\u{FEFF}/w", "/ w", "/mcp:server:tool x", "/usr/bin is missing"])(
        "is one that begins with a slash: %j",
        (text) => {
            expect(beginsWithCommand(text)).toBe(true);
        },
    );

    it.each(["please /w", "read this\n/w", "a/b", "!ls", "#w", ""])("is not one with a slash elsewhere, or none: %j", (text) => {
        expect(beginsWithCommand(text)).toBe(false);
    });
});

describe("a message that names a skill of Codex", () => {
    it.each([
        "$deploy",
        "please use $deploy now",
        "a\n$deploy",
        "x$deploy",
        "$team:deploy",
        "$_x",
        "$FOO",
        "[$deploy](skill://x)",
        "[$a] (/x/SKILL.md)",
        "[@x](plugin://x@y)",
        "$PATHS",
    ])("is one with a name behind a dollar sign, or a plugin's link: %j", (text) => {
        expect(namesCodexSkill(text)).toBe(true);
    });

    it.each(["it costs $5 or $1.50", "a $ alone", "$HOME and $path", "$(date)", `\${FOO}`, "[@x](https://x.test)", "@x", "/deploy"])(
        "is not one with money, a common variable or another link: %j",
        (text) => {
            expect(namesCodexSkill(text)).toBe(false);
        },
    );
});
