import { describe, expect, it } from "vitest";

import { helpText, parseChatCommand, statusNotice, statusText } from "./chat-commands";

describe("parseChatCommand", () => {
    it.each([
        ["telegram", "/help", "help"],
        ["telegram", "  /STATUS  ", "status"],
        ["telegram", "/help@my_bot", "help"],
        ["whatsapp", "/status", "status"],
        ["slack", "/help", "help"],
        ["slack", "help", "help"],
        ["slack", "<@U0BOT> /status", "status"],
        ["slack", "<@U0BOT|bot> status", "status"],
        ["teams", "Status", "status"],
        ["discord", "help", "help"],
        ["discord", "/help", "help"],
    ] as const)("reads %s %j as %s", (platform, text, command) => {
        expect(parseChatCommand(text, platform)).toBe(command);
    });

    it.each([
        // Without a slash the word is only a word where the platform keeps the slash for itself.
        ["telegram", "help"],
        ["telegram", "status"],
        ["line", "stop"],
        ["wechat", "new"],
        // `/new` and `/stop` are not answered by any command yet, so they are ordinary text on every platform.
        ["telegram", "/new"],
        ["telegram", "/stop@my_bot"],
        ["slack", "new"],
        ["slack", "/stop"],
        // Only a message that is exactly the command counts.
        ["telegram", "/help me"],
        ["telegram", "/new hello"],
        ["slack", "status report on X"],
        ["slack", "please help"],
        ["slack", "/helpful"],
        // The `@bot` suffix is Telegram's slash form; a bare word has none.
        ["slack", "help@bot"],
        ["discord", "status@bot"],
        // An unknown `/word` is ordinary text for the model.
        ["telegram", "/foo"],
        ["telegram", "//help"],
        ["slack", "/"],
        ["telegram", ""],
        ["telegram", undefined],
    ] as const)("leaves %s %j to the model", (platform, text) => {
        expect(parseChatCommand(text, platform)).toBeUndefined();
    });
});

describe("answers", () => {
    it("names the optional slash only to Slack and Teams, whose users may not be able to type one", () => {
        for (const platform of ["slack", "teams"] as const) {
            expect(helpText(platform)).toContain("the slash is optional");
        }

        for (const platform of ["discord", "telegram"] as const) {
            expect(helpText(platform)).not.toContain("optional");
        }
    });

    it("says where /status is answered, by what the platform says of the chat", () => {
        expect(statusNotice({}, "telegram")).toBe("Send /status in your direct chat with this bot: how it replies to you is not shown here.");
        expect(statusNotice({}, "slack")).toContain("Send status in your direct chat");
        expect(statusNotice({ direct: true }, "telegram")).toContain("paired in a different chat");
        expect(statusNotice({ directUnknown: true }, "discord")).toContain("On Discord");
    });

    it("lists the commands that exist", () => {
        expect(
            helpText("telegram")
                .split("\n")
                .map((line) => line.split(":", 1)[0]),
        ).toStrictEqual(["/help", "/status", "/memory"]);
    });

    it("shows nothing of the connection but its tool setting, and a model line that follows it", () => {
        const off = statusText(null);
        const on = statusText({ enabled: true, groups: ["webSearch"] });

        expect(off).toContain("Tools: off");
        expect(on).toContain("Tools: on (web search)");
        expect(off.split("\n", 2)[1]).not.toBe(on.split("\n", 2)[1]);
    });
});
