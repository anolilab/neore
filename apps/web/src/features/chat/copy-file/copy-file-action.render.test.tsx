// @vitest-environment jsdom

/**
 * "Copy file" on a message's files and images: offered only in a desktop shell that has the `copy-file` capability and only
 * for a file the shell would fetch, and the person hears whether it worked.
 */
/* eslint-disable unicorn/prefer-https, sonarjs/no-clear-text-protocols -- which plain-http URLs get no action is what is tested */
import { FileActionContext } from "@neore/chat-ui/chat/file-action-context";
import MessageContentUI from "@neore/chat-ui/chat/message-content";
import type { ChatMessage } from "@neore/chat-ui/types";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FC } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { showError, showSuccess } from "@/lib/toast";

import { useCopyFileAction } from "./copy-file-action";

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ other, value }: { other: string; value: number }) => other.replace("#", () => String(value)),
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string; message?: string }) => descriptor.message ?? descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn(), showSuccess: vi.fn() };
});

const BACKEND = "https://files.example";
const ZIP_URL = `${BACKEND}/agent-files/abc/archive?sig=1`;
const COPY_BUTTON = /^Copy file/u;
const ARCHIVE_LINK = /archive\.zip/u;

const message = (...parts: Record<string, unknown>[]): ChatMessage => ({ id: "m1", parts, role: "user", status: "success" }) as unknown as ChatMessage;

const zip = (filename: string, url: string): Record<string, unknown> => {
    return { filename, mediaType: "application/zip", type: "file", url };
};

const archive = message(zip("archive.zip", ZIP_URL));

const Chat: FC<{ shown: ChatMessage }> = ({ shown }) => {
    const action = useCopyFileAction();

    return (
        <FileActionContext value={action}>
            <MessageContentUI message={shown} />
        </FileActionContext>
    );
};

const installShell = (capabilities: string[], copyFile: (request: unknown) => Promise<unknown>): void => {
    Object.assign(globalThis, {
        neoreNative: { capabilities, copyFile, notify: vi.fn(), onCompose: vi.fn(), takePendingCompose: vi.fn() },
    });
};

beforeEach(() => {
    vi.stubEnv("VITE_LUNORA_URL", BACKEND);
});

afterEach(() => {
    delete (globalThis as { neoreNative?: unknown }).neoreNative;
    vi.unstubAllEnvs();
    vi.clearAllMocks();
});

describe("Copy file", () => {
    it("is not offered in a browser, nor in a shell without the capability", async () => {
        const { unmount } = render(<Chat shown={archive} />);

        await screen.findByRole("link", { name: ARCHIVE_LINK });
        expect(screen.queryByRole("button", { name: COPY_BUTTON })).toBeNull();
        unmount();

        installShell(["notifications"], vi.fn());
        render(<Chat shown={archive} />);

        await screen.findByRole("link", { name: ARCHIVE_LINK });
        expect(screen.queryByRole("button", { name: COPY_BUTTON })).toBeNull();
    });

    it("hands the shell the file's URL and name, and says it was copied", async () => {
        const copyFile = vi.fn(async () => "copied");

        installShell(["copy-file"], copyFile);
        render(<Chat shown={archive} />);
        fireEvent.click(await screen.findByRole("button", { name: "Copy file archive.zip" }));

        await waitFor(() => expect(showSuccess).toHaveBeenCalledWith("File copied"));
        expect(copyFile).toHaveBeenCalledWith({ name: "archive.zip", url: ZIP_URL });
        expect(showError).not.toHaveBeenCalled();
    });

    it("is not offered for a backend that serves plain http off this machine", async () => {
        vi.stubEnv("VITE_LUNORA_URL", "http://files.internal");
        installShell(["copy-file"], vi.fn());
        render(<Chat shown={message(zip("intranet.zip", "http://files.internal/a"), zip("archive.zip", `${globalThis.location.origin}/a`))} />);

        await screen.findByRole("button", { name: "Copy file archive.zip" });
        expect(screen.getAllByRole("button", { name: COPY_BUTTON })).toHaveLength(1);
    });

    it.each([
        ["failed", "Could not copy the file."],
        ["too-large", "This file is too large to copy."],
        ["something newer", "Could not copy the file."],
    ])("says why when the shell answers %s", async (result, text) => {
        installShell(
            ["copy-file"],
            vi.fn(async () => result),
        );
        render(<Chat shown={archive} />);
        fireEvent.click(await screen.findByRole("button", { name: "Copy file archive.zip" }));

        await waitFor(() => expect(showError).toHaveBeenCalledWith(text));
        expect(showSuccess).not.toHaveBeenCalled();
    });

    it("stays quiet when a newer copy replaced this one", async () => {
        const copyFile = vi.fn(async () => "superseded");

        installShell(["copy-file"], copyFile);
        render(<Chat shown={archive} />);

        const button = await screen.findByRole("button", { name: "Copy file archive.zip" });

        fireEvent.click(button);

        await waitFor(() => expect(button).not.toHaveProperty("disabled", true));
        expect(showError).not.toHaveBeenCalled();
        expect(showSuccess).not.toHaveBeenCalled();
    });

    it("is offered on an image of the message", async () => {
        installShell(["copy-file"], vi.fn());
        render(<Chat shown={message({ filename: "chart.png", mediaType: "image/png", type: "file", url: `${BACKEND}/chart?sig=1` })} />);

        expect(await screen.findByRole("button", { name: "Copy file chart.png" })).toBeTruthy();
    });

    it.each([
        ["on another origin", "https://elsewhere.example/archive.zip"],
        ["in a data URL", "data:application/zip;base64,UEsDBA=="],
        ["at a URL with a login in it", "https://someone@files.example/archive.zip"],
        ["on the backend's host over plain http", "http://files.example/archive.zip"],
    ])("is not offered for a file %s", async (_name, url) => {
        installShell(["copy-file"], vi.fn());
        // A file the shell would fetch beside it: once its button is up, the other one has had the same chance.
        render(<Chat shown={message(zip("elsewhere.zip", url), zip("archive.zip", ZIP_URL))} />);

        await screen.findByRole("button", { name: "Copy file archive.zip" });
        expect(screen.getAllByRole("button", { name: COPY_BUTTON })).toHaveLength(1);
    });
});
