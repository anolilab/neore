import { describe, expect, it, vi } from "vitest";

import type { FileTools } from "./open-file";
import { openChatFile } from "./open-file";

const FILE = { mediaType: "application/pdf", name: "report.pdf", url: "https://api.neore.test/k?sig=x" };

const DOWNLOADED = { kind: "file", uri: "file:///cache/1/report.pdf" } as const;

const isShown = () => true;
const nothing = async (): Promise<void> => {};

/** The phone's file calls, each noted in the order it ran. */
const phone = (over: Partial<FileTools> = {}) => {
    const calls: string[] = [];
    const note = <A extends unknown[], R>(name: string, run: (...args: A) => Promise<R>) => {
        const noted = async (...args: A): Promise<R> => {
            calls.push(name);

            return await run(...args);
        };

        return vi.fn(noted);
    };

    return {
        calls,
        tools: {
            canShare: note("canShare", over.canShare ?? (async () => true)),
            clear: note("clear", over.clear ?? nothing),
            download: note("download", over.download ?? (async () => DOWNLOADED)),
            share: note("share", over.share ?? nothing),
        },
    };
};

describe(openChatFile, () => {
    it("takes the file handed out before away, downloads this one and gives it to the phone's sheet", async () => {
        const { calls, tools } = phone();

        await expect(openChatFile(tools, FILE, isShown)).resolves.toBe("opened");
        expect(calls).toStrictEqual(["canShare", "clear", "download", "share"]);
        expect(tools.share).toHaveBeenCalledWith("file:///cache/1/report.pdf", { mimeType: "application/pdf", title: "report.pdf" });
    });

    it.each([
        ["refused", "expired"],
        ["failed", "failed"],
    ] as const)("shares nothing when the download was %s, and answers %s", async (kind, outcome) => {
        const { tools } = phone({
            download: async () => {
                return { kind };
            },
        });

        await expect(openChatFile(tools, FILE, isShown)).resolves.toBe(outcome);
        expect(tools.share).not.toHaveBeenCalled();
    });

    it("downloads nothing on a phone that cannot hand files over", async () => {
        const { calls, tools } = phone({ canShare: async () => false });

        await expect(openChatFile(tools, FILE, isShown)).resolves.toBe("unsupported");
        expect(calls).toStrictEqual(["canShare"]);
    });

    it("answers a sheet that could not open as a failure, never a rejection", async () => {
        const { tools } = phone({
            share: async () => {
                throw new Error("busy");
            },
        });

        await expect(openChatFile(tools, FILE, isShown)).resolves.toBe("failed");
    });

    it("opens no sheet over another screen when the chat was left meanwhile, and keeps nothing", async () => {
        const { calls, tools } = phone();

        await expect(openChatFile(tools, FILE, () => false)).resolves.toBe("left");
        expect(calls).toStrictEqual(["canShare", "clear", "download", "clear"]);
    });
});
