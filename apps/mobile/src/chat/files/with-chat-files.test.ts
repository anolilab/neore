import { expect, it, vi } from "vitest";

import type { ScopedCache } from "@/offline/cache";

import { withChatFiles } from "./with-chat-files";

const { forgetChatFiles } = vi.hoisted(() => {
    return { forgetChatFiles: vi.fn<(threadIds: ReadonlyArray<string>) => void>() };
});

// eslint-disable-next-line no-restricted-syntax -- the phone's files are native modules
vi.mock(import("./file-tools"), () => ({ forgetChatFiles } as never));

it("drops a forgotten chat's files with its saved copy, whoever asks for it", async () => {
    const forgetThreads = vi.fn<ScopedCache["forgetThreads"]>(async () => {});

    await withChatFiles({ forgetThreads } as unknown as ScopedCache).forgetThreads(["t1"]);

    expect(forgetChatFiles).toHaveBeenCalledWith(["t1"]);
    expect(forgetThreads).toHaveBeenCalledWith(["t1"]);
});
