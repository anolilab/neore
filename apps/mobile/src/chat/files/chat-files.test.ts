import { describe, expect, it } from "vitest";

import { filesOf, safeFileName } from "./chat-files";

const STORAGE = "https://api.neore.test";
const CUT_NAME = /^[a報📄]+\.pdf$/u;
const RLO = "\u{202E}";

const part = (over: Record<string, string> = {}) => {
    return { filename: "chart.png", mediaType: "image/png", type: "file", url: `${STORAGE}/agent-files/k?exp=1&sig=x`, ...over };
};

describe(filesOf, () => {
    it("shows a picture from our storage, and any other file as a card", () => {
        const files = filesOf([{ text: "Here", type: "text" }, part(), part({ filename: "report.pdf", mediaType: "application/pdf" })], STORAGE);

        expect(files.map(({ isImage, name }) => [name, isImage])).toStrictEqual([
            ["chart.png", true],
            ["report.pdf", false],
        ]);
    });

    it("never draws a picture that lies elsewhere by itself: fetching it would tell that place who reads the chat", () => {
        expect(filesOf([part({ url: "https://tracker.test/a.png" })], STORAGE)[0]?.isImage).toBe(false);
        expect(filesOf([part({ url: `${STORAGE}.evil.test/a.png` })], STORAGE)[0]?.isImage).toBe(false);
    });

    it.each(["blocked", "checking"])("holds back a picture the server says is %s", (nsfwStatus) => {
        expect(filesOf([part({ nsfwStatus })], STORAGE)[0]?.held).toBe(nsfwStatus);
        expect(filesOf([part({ nsfwStatus: "safe" })], STORAGE)[0]).not.toHaveProperty("held");
    });

    it("plays a recording only from our storage, and only in a person's own message", () => {
        const recording = part({ filename: "voice-note.wav", mediaType: "audio/wav" });
        const elsewhere = part({ mediaType: "audio/wav", url: "https://tracker.test/a.wav" });

        expect(filesOf([recording], STORAGE, "user")[0]).toMatchObject({ isImage: false, isVoiceNote: true });
        expect(filesOf([recording], STORAGE, "assistant")[0]).not.toHaveProperty("isVoiceNote");
        expect(filesOf([elsewhere], STORAGE, "user")[0]).not.toHaveProperty("isVoiceNote");
        // The iPhone's player knows the format by the extension.
        expect(safeFileName(undefined, "audio/wav")).toBe("file.wav");
    });

    it("leaves out a part with no address to get it from", () => {
        expect(filesOf([part({ url: "data:image/png;base64,AA" }), part({ url: "file:///etc/hosts" }), null], STORAGE)).toStrictEqual([]);
    });
});

describe(safeFileName, () => {
    it.each([
        ["../../etc/passwd", "text/plain", "_.._etc_passwd"],
        [".htaccess", "text/plain", "htaccess"],
        [`invoice${RLO}fdp.exe`, "application/octet-stream", "invoice_fdp.exe"],
        ["", "application/pdf", "file.pdf"],
        [undefined, "application/x-unknown", "file"],
    ])("makes %j of type %s a plain name", (name, mediaType, expected) => {
        expect(safeFileName(name, mediaType)).toBe(expected);
    });

    it.each(["a", "報", "📄"])("keeps the extension of a name of too many %s, within what a file system takes", (character) => {
        const name = safeFileName(`${character.repeat(300)}.pdf`, "application/pdf");

        expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(200);
        expect(name).toMatch(CUT_NAME);
    });
});
