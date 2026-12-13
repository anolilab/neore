// @vitest-environment jsdom

/**
 * Renders `useSkills` in a probe inside the real auth and offline contexts, with a client that answers from the test.
 * What is measured is what a switch does once its write is done: it holds its new position while the list is read
 * again, and is released when that read fails.
 */
import { TransportError } from "@lunora/client";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthValue } from "@/auth/auth-state";
import { AuthContext } from "@/auth/auth-state";
import { drainMicrotasks } from "@/lib/drain-microtasks";
import type { OfflineValue } from "@/offline/offline-context";
import { OfflineContext } from "@/offline/offline-context";

import type { SkillsState } from "./use-skills";
import { useSkills } from "./use-skills";

const harness = vi.hoisted(() => {
    return {
        action: vi.fn(async (..._args: unknown[]): Promise<unknown> => []),
        mutation: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
        subscribe: vi.fn((..._args: unknown[]) => () => undefined),
    };
});

// `getClient` builds the app's one client from its config; the hook is given a client that answers from the test.
// eslint-disable-next-line no-restricted-syntax -- `getClient` reads the app's config and builds the real client, which a test must not
vi.mock(import("@/lib/lunora"), () => {
    const client = { action: harness.action, mutation: harness.mutation, subscribe: harness.subscribe };

    return { getClient: () => client } as never;
});

const reportRead = vi.fn();

const auth: AuthValue = {
    hasToken: true,
    isConfirming: false,
    retryToken: async () => undefined,
    signIn: async () => undefined,
    signOut: async () => undefined,
    status: "signed-in",
    tokenSerial: 0,
    user: { id: "u1" } as AuthValue["user"],
};

const offline: OfflineValue = { cache: undefined, isChecking: false, isOffline: false, refreshTick: 0, reportRead };

const skill = (isOn: boolean) => {
    return { _id: "s1", description: "About s1", enabled: isOn, name: "Skill s1", slug: "s1" };
};

describe("useSkills", () => {
    let container: HTMLDivElement;
    let root: Root;
    // What the probe last rendered: the hook's state, for the test to press a switch and read the rest.
    const latest: { current: SkillsState | undefined } = { current: undefined };

    const shown = (): SkillsState => {
        if (latest.current === undefined) {
            throw new Error("The probe has not rendered");
        }

        return latest.current;
    };

    const Probe = () => {
        const state = useSkills();

        useEffect(() => {
            latest.current = state;
        });

        return createElement("p", null, state.rows?.map((row) => `${row.id}:${row.isEnabled}`).join(","));
    };

    beforeEach(() => {
        harness.action.mockReset();
        harness.mutation.mockReset();
        harness.subscribe.mockClear();
        harness.mutation.mockResolvedValue(undefined);
        reportRead.mockReset();
        container = document.createElement("div");
        root = createRoot(container);
        // React reads this to know the test drives updates through `act`.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
    });

    const mount = async () => {
        const probe = createElement(Probe);
        const withOffline = createElement(OfflineContext, { value: offline }, probe);

        await act(async () => {
            root.render(createElement(AuthContext, { value: auth }, withOffline));
        });
        // The first frame of the live query is what starts the first read.
        const frame = harness.subscribe.mock.calls[0]?.[2] as ((skills: unknown[]) => void) | undefined;

        await act(async () => {
            frame?.([]);
            await drainMicrotasks();
        });
    };

    const flip = async (isEnabled: boolean) => {
        await act(async () => {
            shown().toggle(shown().rows?.[0] as never, isEnabled);
            await drainMicrotasks();
        });
    };

    it("holds a flipped switch while the list is read again, and shows the server's answer once it arrives", async () => {
        const read = Promise.withResolvers<unknown[]>();

        harness.action.mockResolvedValueOnce([skill(false)]).mockImplementationOnce(async () => await read.promise);
        await mount();
        expect(container.textContent).toBe("s1:false");

        await flip(true);

        // The write is done and the second read is still out: the switch shows its new position and stays held.
        expect(harness.mutation).toHaveBeenCalledTimes(1);
        expect(container.textContent).toBe("s1:true");
        expect(shown().pendingIds.size).toBe(1);

        await act(async () => {
            read.resolve([skill(true)]);
            await drainMicrotasks();
        });

        expect(container.textContent).toBe("s1:true");
        expect(shown().pendingIds.size).toBe(0);
    });

    it("releases the switch when the list read after the write fails, and reports the read as failed", async () => {
        harness.action.mockResolvedValueOnce([skill(false)]).mockRejectedValueOnce(new TransportError("no envelope"));
        await mount();

        await flip(true);

        expect(shown().pendingIds.size).toBe(0);
        expect(container.textContent).toBe("s1:false");
        expect(reportRead).toHaveBeenCalledWith("failed");
        expect(shown().actionError).toBeUndefined();
    });

    it("releases the switch and shows the refusal when the write is refused", async () => {
        harness.action.mockResolvedValueOnce([skill(false)]);
        harness.mutation.mockRejectedValueOnce(new Error("Skill not found"));
        await mount();

        await flip(true);

        expect(shown().pendingIds.size).toBe(0);
        expect(shown().actionError).toBe("Skill not found");
        expect(container.textContent).toBe("s1:false");
    });

    it("clears an earlier refusal when the next switch starts, and a success does not bring it back", async () => {
        harness.action.mockResolvedValue([skill(false)]);
        harness.mutation.mockRejectedValueOnce(new Error("Skill not found"));
        await mount();
        await flip(true);
        expect(shown().actionError).toBe("Skill not found");

        await flip(true);

        expect(shown().actionError).toBeUndefined();
    });

    it("keeps the switch held until its own write is done, even when a list that already agrees arrives first", async () => {
        const write = Promise.withResolvers<undefined>();

        harness.action.mockResolvedValueOnce([skill(false)]).mockResolvedValue([skill(true)]);
        harness.mutation.mockImplementationOnce(async () => await write.promise);
        await mount();
        await flip(true);
        expect(shown().pendingIds.size).toBe(1);

        // A frame from elsewhere reads a list that already shows the requested position.
        const frame = harness.subscribe.mock.calls[0]?.[2] as ((skills: unknown[]) => void) | undefined;

        await act(async () => {
            frame?.([]);
            await drainMicrotasks();
        });
        expect(shown().pendingIds.size).toBe(1);

        await act(async () => {
            shown().toggle(shown().rows?.[0] as never, false);
            await drainMicrotasks();
        });
        expect(harness.mutation).toHaveBeenCalledTimes(1);

        await act(async () => {
            write.resolve(undefined);
            await drainMicrotasks();
        });
        expect(shown().pendingIds.size).toBe(0);
    });

    it("starts one write when two flips reach the switch before the screen re-renders", async () => {
        harness.action.mockResolvedValue([skill(false)]);
        await mount();

        const { rows, toggle } = shown();

        await act(async () => {
            toggle(rows?.[0] as never, true);
            toggle(rows?.[0] as never, true);
            await drainMicrotasks();
        });

        expect(harness.mutation).toHaveBeenCalledTimes(1);
    });

    it("does not read the list for another account when the previous account's write finishes late", async () => {
        const write = Promise.withResolvers<undefined>();
        const nextAccount: AuthValue = { ...auth, user: { id: "u2" } as AuthValue["user"] };

        harness.action.mockResolvedValue([skill(false)]);
        harness.mutation.mockImplementationOnce(async () => await write.promise);
        await mount();
        await flip(true);

        await act(async () => {
            const withOffline = createElement(OfflineContext, { value: offline }, createElement(Probe));

            root.render(createElement(AuthContext, { value: nextAccount }, withOffline));
            await drainMicrotasks();
        });

        const reads = harness.action.mock.calls.length;

        await act(async () => {
            write.resolve(undefined);
            await drainMicrotasks();
        });

        expect(harness.action.mock.calls).toHaveLength(reads);
    });

    it("shows another account none of the previous one's refusal, and ignores that write's late answer", async () => {
        const write = Promise.withResolvers<undefined>();
        const nextAccount: AuthValue = { ...auth, user: { id: "u2" } as AuthValue["user"] };

        harness.action.mockResolvedValue([skill(false)]);
        harness.mutation.mockImplementationOnce(async () => await write.promise);
        await mount();
        await flip(true);
        expect(shown().pendingIds.size).toBe(1);

        await act(async () => {
            const withOffline = createElement(OfflineContext, { value: offline }, createElement(Probe));

            root.render(createElement(AuthContext, { value: nextAccount }, withOffline));
            await drainMicrotasks();
        });
        expect(shown().pendingIds.size).toBe(0);

        await act(async () => {
            write.reject(new Error("Skill not found"));
            await drainMicrotasks();
        });
        expect(shown().actionError).toBeUndefined();
        expect(shown().pendingIds.size).toBe(0);
    });
});
