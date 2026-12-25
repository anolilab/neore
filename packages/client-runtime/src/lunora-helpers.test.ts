import { describe, expect, it, vi } from "vitest";

const action = vi.fn(async (_reference: unknown, args: unknown) => ({ echoed: args }));

vi.mock("react", () => ({ useMemo: (factory: () => unknown) => factory() }));
vi.mock("@lunora/react", () => ({ lunoraQueryOptions: vi.fn(), useAuthState: vi.fn(), useLunora: () => ({ action }) }));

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
        const mutationFn = options.mutationFn as unknown as (args: unknown) => Promise<unknown>;

        await expect(mutationFn({ title: "a" })).resolves.toEqual({ echoed: { title: "a" } });
    });
});
