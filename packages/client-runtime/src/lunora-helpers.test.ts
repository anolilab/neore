import { describe, expect, it, vi } from "vitest";

const action = vi.fn(async (_reference: unknown, args: unknown) => {
    return { echoed: args };
});

// eslint-disable-next-line no-restricted-syntax -- the hook under test only needs `useMemo` to run its factory, and `react` has no renderer here
vi.mock("react", () => {
    return { useMemo: (factory: () => unknown) => factory() };
});
// eslint-disable-next-line no-restricted-syntax -- the hook under test only needs `useLunora().action`; the real client needs a running backend
vi.mock("@lunora/react", () => {
    return {
        lunoraQueryOptions: vi.fn(),
        useAuthState: vi.fn(),
        useLunora: () => {
            return { action };
        },
    };
});

const { useLunoraActionOptions } = await import("./lunora-helpers");

describe("useLunoraActionOptions", () => {
    const reference = { __lunoraRef: "chat_functions:updateThread" };

    it("never leaves a paused offline mutation to run after the reconnect", () => {
        // TanStack's default ("online") parks a call made offline and runs it later: a rename or a compaction the person
        // saw fail would then happen on its own.
        expect(useLunoraActionOptions(reference as never).networkMode).toBe("always");
    });

    it("calls the action and keys the mutation by the function", async () => {
        const options = useLunoraActionOptions(reference as never);

        expect(options.mutationKey).toEqual(["lunora", "chat_functions:updateThread"]);
        const mutationFunction = options.mutationFn as unknown as (args: unknown) => Promise<unknown>;

        await expect(mutationFunction({ title: "a" })).resolves.toEqual({ echoed: { title: "a" } });
    });
});
