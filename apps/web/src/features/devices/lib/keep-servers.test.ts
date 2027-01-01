import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => {
    return { getNativeShellServers: vi.fn(), keepNativeShellServers: vi.fn() };
});

vi.mock("@/lib/native/device-bridge", () => native);

const { keepServers } = await import("./keep-servers");

beforeEach(() => {
    native.getNativeShellServers.mockReset();
    native.keepNativeShellServers.mockReset();
});

describe("the servers agents left running on this computer", () => {
    it("go on as far as the backend says", async () => {
        const servers = [
            { id: "job-1", threadId: "t1" },
            { id: "job-2", threadId: "t2" },
        ];
        const check = vi.fn(async () => await { kept: ["job-2"] });

        native.getNativeShellServers.mockResolvedValue(servers);
        await keepServers(check, true);
        expect(check).toHaveBeenCalledWith(servers);
        expect(native.keepNativeShellServers).toHaveBeenCalledWith(["job-2"]);
    });

    it("cost no question while there are none, and none is kept without an answer", async () => {
        const check = vi.fn(async () => {
            throw new Error("offline");
        });

        native.getNativeShellServers.mockResolvedValue([]);
        await keepServers(check, true);
        expect(check).not.toHaveBeenCalled();
        native.getNativeShellServers.mockResolvedValue([{ id: "job-1", threadId: "t1" }]);
        await expect(keepServers(check, true)).rejects.toThrow("offline");
        expect(native.keepNativeShellServers).not.toHaveBeenCalled();
    });
});
