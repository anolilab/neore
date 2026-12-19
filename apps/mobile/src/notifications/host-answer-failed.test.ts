/**
 * The words shown when a coding agent's permission answer could not be sent: one set for an Approve refused for its command, one for an
 * answer call that failed without a refusal (the outcome is unknown), one for every other failure, in each language the phone's own text ships in.
 */
import { describe, expect, it } from "vitest";

import { hostAnswerFailedText } from "./host-answer-failed";
import { HOST_ANSWER_UNKNOWN, HOST_COMMAND, HOST_REQUEST_GONE } from "./host-permission-answer";

const LOCALES = ["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh", "zh-Hant", "zh-TW"];

describe("hostAnswerFailedText", () => {
    it("says the answer was not sent, and points to the computer and the web, in English by default", () => {
        expect(hostAnswerFailedText(HOST_REQUEST_GONE, undefined)).toStrictEqual({
            body: "Open Neore on your computer or the web to answer.",
            title: "Your answer was not sent",
        });
        expect(hostAnswerFailedText("unknown", "sv-SE")).toStrictEqual(hostAnswerFailedText(HOST_REQUEST_GONE, "en"));
    });

    it("gives the server's locked-chat refusal the same not-sent text as any other failure", () => {
        expect(hostAnswerFailedText("FORBIDDEN", "en")).toStrictEqual(hostAnswerFailedText(HOST_REQUEST_GONE, "en"));
        expect(hostAnswerFailedText("FORBIDDEN", "de")).toStrictEqual(hostAnswerFailedText(HOST_REQUEST_GONE, "de"));
    });

    it("says the request runs a command for an Approve refused for it", () => {
        expect(hostAnswerFailedText(HOST_COMMAND, "en")).toStrictEqual({
            body: "Open Neore on your computer or the web to read it and answer.",
            title: "This request runs a command",
        });
    });

    it("does not claim an outcome when the answer call failed without a refusal", () => {
        expect(hostAnswerFailedText(HOST_ANSWER_UNKNOWN, "en")).toStrictEqual({
            body: "It may have been sent. Check on your computer or the web before you answer again.",
            title: "We could not confirm your answer",
        });
        expect(hostAnswerFailedText(HOST_ANSWER_UNKNOWN, "en")).not.toStrictEqual(hostAnswerFailedText(HOST_REQUEST_GONE, "en"));
    });

    it.each(["HOST_REQUEST_GONE", "HOST_UNREACHABLE", "HOST_BUSY", "HOST_OFFLINE", "HOST_OUTDATED", "HOST_REFUSED", "FORBIDDEN", "unknown"])(
        "keeps the not-sent text for %s, a refusal or a read that sent nothing",
        (code) => {
            expect(hostAnswerFailedText(code, "en")).toStrictEqual({ body: "Open Neore on your computer or the web to answer.", title: "Your answer was not sent" });
        },
    );

    it.each(LOCALES)("has all three texts in %s, apart from the English ones unless it is English", (locale) => {
        for (const code of [HOST_REQUEST_GONE, HOST_COMMAND, HOST_ANSWER_UNKNOWN]) {
            const text = hostAnswerFailedText(code, locale);

            expect(text.title.length).toBeGreaterThan(0);
            expect(text.body.length).toBeGreaterThan(0);

            if (!locale.startsWith("en")) {
                expect(text).not.toStrictEqual(hostAnswerFailedText(code, "en"));
            }
        }
    });

    it("words the Traditional Chinese regions apart from the Simplified text", () => {
        expect(hostAnswerFailedText(HOST_REQUEST_GONE, "zh-TW")).toStrictEqual(hostAnswerFailedText(HOST_REQUEST_GONE, "zh-Hant"));
        expect(hostAnswerFailedText(HOST_REQUEST_GONE, "zh-TW")).not.toStrictEqual(hostAnswerFailedText(HOST_REQUEST_GONE, "zh-CN"));
    });
});
