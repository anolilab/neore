import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadGroup } from "../types";
import { useComputers } from "./use-computers";

const { listDevices } = vi.hoisted(() => {
    return { listDevices: vi.fn() };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                devices: {
                    functions: {
                        listDevices: {
                            queryOptions: () => {
                                return { queryFn: listDevices, queryKey: ["devices"] };
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray) => strings.join("");

    return {
        useLingui: () => {
            return { t };
        },
    };
});

const groupsOn = (...ids: (string | undefined)[]): ThreadGroup[] => [
    {
        threads: ids.map((hostDeviceId, index) => {
            return { children: [], hostDeviceId, threadId: `t${String(index)}` };
        }),
        title: "Today",
    } as unknown as ThreadGroup,
];

const show = (groups: ThreadGroup[]) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

    return renderHook(({ list }) => useComputers(list), { initialProps: { list: groups }, wrapper });
};

const LAPTOP = { _id: "laptop", name: "MacBook Pro" };

describe("useComputers", () => {
    beforeEach(() => {
        listDevices.mockReset().mockResolvedValue([LAPTOP, { _id: "nova", name: "nova", transport: "ssh" }]);
    });

    it("asks nothing while no listed chat runs on a computer", () => {
        const { result } = show(groupsOn(undefined));

        expect(result.current.size).toBe(0);
        expect(listDevices).not.toHaveBeenCalled();
    });

    it("names the computers of the listed chats, tells a server apart, and says when one was removed", async () => {
        const { result } = show(groupsOn("laptop", "nova", "gone"));

        // Not known yet: no name, so none shows and goes.
        expect(result.current.size).toBe(0);
        await waitFor(() => expect(result.current.size).toBe(3));
        expect(result.current.get("laptop")).toStrictEqual({ isServer: false, name: "MacBook Pro" });
        expect(result.current.get("nova")).toStrictEqual({ isServer: true, name: "nova" });
        expect(result.current.get("gone")).toStrictEqual({ isServer: false, name: "Device removed" });
    });

    it("asks again for a computer it has not named before, and does not call it removed meanwhile", async () => {
        const { rerender, result } = show(groupsOn("laptop"));

        await waitFor(() => expect(result.current.has("laptop")).toBe(true));
        listDevices.mockResolvedValue([LAPTOP, { _id: "new", name: "Studio" }]);
        rerender({ list: groupsOn("laptop", "new") });

        expect(result.current.get("laptop")?.name).toBe("MacBook Pro");
        expect(result.current.has("new")).toBe(false);
        await waitFor(() => expect(result.current.get("new")?.name).toBe("Studio"));
    });

    it("says only that the chat runs on a computer when the names could not be read", async () => {
        listDevices.mockRejectedValue(new Error("offline"));
        const { result } = show(groupsOn("laptop"));

        await waitFor(() => expect(result.current.get("laptop")?.name).toBe("Runs on your computer"));
    });
});
