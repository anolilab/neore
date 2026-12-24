import { describe, expect, it } from "vitest";

import { helpText, newCommandReply, parseChatCommand, statusNotice, statusText } from "./chat-commands";

describe("parseChatCommand", () => {
    it.each([
        ["telegram", "/help", "help"],
        ["telegram", "  /STATUS  ", "status"],
        ["telegram", "/help@my_bot", "help"],
        ["telegram", "/NEW@my_bot", "new"],
        ["slack", "new", "new"],
        ["telegram", "/stop", "stop"],
        ["telegram", "/Stop@my_bot", "stop"],
        ["slack", "stop", "stop"],
        ["slack", "/stop", "stop"],
        ["slack", "<@U0BOT> stop", "stop"],
        ["discord", "stop", "stop"],
        ["discord", "new", "new"],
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
        ["telegram", "stop"],
        ["telegram", "/stop now"],
        ["slack", "stop it"],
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

    it.each([
        ["reset", "telegram", "Started a new conversation."],
        ["nothing", "telegram", "Nothing to clear."],
        ["nothing", "slack", "Nothing to clear here. On Slack each thread is its own conversation: send new inside a thread to restart it."],
        ["failed", "telegram", "Couldn't do that right now. Please try again in a moment."],
        ["busy", "telegram", "/new works once the last message has been answered. Wait for the reply, or send a message and try again."],
        ["summarising", "telegram", "Your chat is being condensed. Try /new again in a moment."],
        ["unavailable", "telegram", "/new is not available in this chat."],
        ["repeat", "telegram", undefined],
        ["silent", "telegram", undefined],
    ] as const)("answers a /new that came out %s on %s with %j", (outcome, platform, reply) => {
        expect(newCommandReply(outcome, platform)).toBe(reply);
    });

    it("lists the commands that exist", () => {
        expect(
            helpText("telegram")
                .split("\n")
                .map((line) => line.split(":", 1)[0]),
        ).toStrictEqual(["/help", "/new", "/stop", "/status", "/memory"]);
    });

    it("shows nothing of the connection but its tool setting, and a model line that follows it", () => {
        const off = statusText(null);
        const on = statusText({ enabled: true, groups: ["webSearch"] });

        expect(off).toContain("Tools: off");
        expect(on).toContain("Tools: on (web search)");
        expect(off.split("\n", 2)[1]).not.toBe(on.split("\n", 2)[1]);
    });
});
