import type { LunoraClient } from "@lunora/client";
import { TransportError } from "@lunora/client";
import { api } from "@neore/backend/api";
import { describe, expect, it, vi } from "vitest";

import { drainMicrotasks } from "@/lib/drain-microtasks";

import type { SkillRow } from "./skills-api";
import { setSkillEnabled, watchSkills } from "./skills-api";

type Callback = (data: unknown) => void;
type Options = { onError?: (error: { message: string }) => void };

const row = (id: string, isEnabled: boolean): SkillRow => {
    return { description: `About ${id}`, id, isEnabled, name: `Skill ${id}`, slug: id };
};

const listed = (id: string, isOn?: boolean) => {
    const skill = { _id: id, description: `About ${id}`, extra: "not for the phone", name: `Skill ${id}`, slug: id };

    return isOn === undefined ? skill : { ...skill, enabled: isOn };
};

/** A client whose live query and list action the test drives by hand: `push` plays a server frame to the subscriber. */
const fakeClient = () => {
    const callbacks: Callback[] = [];
    const options: Options[] = [];
    const subscribe = vi.fn((_function: unknown, _args: unknown, callback: Callback, given?: Options) => {
        callbacks.push(callback);
        options.push(given ?? {});

        return () => {
            callbacks.splice(callbacks.indexOf(callback), 1);
        };
    });
    const pendingReads: ((value: unknown) => void)[] = [];
    const action = vi.fn(
        async () =>
            await new Promise((resolve) => {
                pendingReads.push(resolve);
            }),
    );
    const mutation = vi.fn(async (): Promise<undefined> => undefined);
    const client = { action, mutation, subscribe } as unknown as LunoraClient;

    return {
        action,
        answer: async (data: unknown) => {
            pendingReads.shift()?.(data);
            await drainMicrotasks();
        },
        client,
        deliver: () => {
            for (const callback of callbacks) {
                callback([]);
            }
        },
        deliverEmpty: () => {
            for (const callback of callbacks) {
                callback(undefined);
            }
        },
        fail: (message: string) => {
            for (const given of options) {
                given.onError?.({ message });
            }
        },
        mutation,
        subscribe,
        subscribers: () => callbacks.length,
    };
};

describe("watchSkills", () => {
    it("follows the enabled-skills query and reads the full list, fresh, on each frame", () => {
        const fake = fakeClient();

        watchSkills(fake.client, vi.fn(), vi.fn(), vi.fn());

        expect(fake.subscribe.mock.calls[0]?.[0]).toBe(api.skills.functions.getEnabledSkillsMetadata);
        expect(fake.action).not.toHaveBeenCalled();
        fake.deliver();
        expect(fake.action).toHaveBeenCalledTimes(1);
        expect(fake.action.mock.calls[0]).toEqual([api.skills.functions.getSkills, { fresh: true }]);
    });

    it("ignores the empty frame the client sends while it reloads for a new sign-in", () => {
        const fake = fakeClient();

        watchSkills(fake.client, vi.fn(), vi.fn(), vi.fn());

        expect(() => fake.deliverEmpty()).not.toThrow();
        expect(fake.action).not.toHaveBeenCalled();
    });

    it("maps both enabled and disabled skills, and reads a skill without switch state as off", async () => {
        const fake = fakeClient();
        const onRows = vi.fn<(rows: SkillRow[]) => void>();

        watchSkills(fake.client, onRows, vi.fn(), vi.fn());
        fake.deliver();
        await fake.answer([listed("a", true), listed("b", false), listed("c")]);

        expect(onRows).toHaveBeenCalledWith([row("a", true), row("b", false), row("c", false)]);
    });

    it("runs one read at a time and one more behind it, however many frames arrive", async () => {
        const fake = fakeClient();
        const onRows = vi.fn<(rows: SkillRow[]) => void>();

        watchSkills(fake.client, onRows, vi.fn(), vi.fn());
        fake.deliver();
        fake.deliver();
        fake.deliver();
        expect(fake.action).toHaveBeenCalledTimes(1);
        await fake.answer([listed("a", true)]);
        expect(fake.action).toHaveBeenCalledTimes(2);
        await fake.answer([listed("a", false)]);
        expect(fake.action).toHaveBeenCalledTimes(2);
        expect(onRows).toHaveBeenLastCalledWith([row("a", false)]);
    });

    it("passes a server refusal's message to onError, from the query and from the read", async () => {
        const fake = fakeClient();
        const onError = vi.fn();

        watchSkills(fake.client, vi.fn(), onError, vi.fn());
        fake.fail("Not signed in");
        expect(onError).toHaveBeenCalledWith("Not signed in");

        fake.action.mockRejectedValueOnce(new Error("Too many requests"));
        fake.deliver();
        await drainMicrotasks();
        expect(onError).toHaveBeenCalledWith("Too many requests");
    });

    it("reports a read that fails for want of a connection as failed, without an error line or a row change", async () => {
        const fake = fakeClient();
        const onError = vi.fn();
        const onRead = vi.fn();
        const onRows = vi.fn();

        fake.action.mockRejectedValueOnce(new TransportError("no envelope"));
        watchSkills(fake.client, onRows, onError, onRead);
        fake.deliver();
        await drainMicrotasks();

        expect(onRead).toHaveBeenCalledExactlyOnceWith("failed");
        expect(onError).not.toHaveBeenCalled();
        expect(onRows).not.toHaveBeenCalled();
    });

    it("reports an answered read as succeeded, and a refused one as succeeded too: the server was reached", async () => {
        const fake = fakeClient();
        const onRead = vi.fn();

        watchSkills(fake.client, vi.fn(), vi.fn(), onRead);
        fake.deliver();
        await fake.answer([listed("a", true)]);
        expect(onRead).toHaveBeenCalledExactlyOnceWith("succeeded");

        onRead.mockClear();
        fake.action.mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { code: "FORBIDDEN" }));
        fake.deliver();
        await drainMicrotasks();
        expect(onRead).toHaveBeenCalledExactlyOnceWith("succeeded");
    });

    it("does not call a local failure an answer from the server", async () => {
        const fake = fakeClient();
        const onError = vi.fn();
        const onRead = vi.fn();

        watchSkills(fake.client, vi.fn(), onError, onRead);
        fake.action.mockRejectedValueOnce(new TypeError("skills is not iterable"));
        fake.deliver();
        await drainMicrotasks();
        expect(onError).toHaveBeenCalledWith("skills is not iterable");
        expect(onRead).not.toHaveBeenCalled();
    });

    it("tells a refresh whether its read answered, and runs it after a read already in flight", async () => {
        const fake = fakeClient();
        const watch = watchSkills(fake.client, vi.fn(), vi.fn(), vi.fn());

        fake.deliver();

        const refreshing = watch.refresh();

        expect(fake.action).toHaveBeenCalledTimes(1);
        await fake.answer([listed("a", true)]);
        expect(fake.action).toHaveBeenCalledTimes(2);
        await fake.answer([listed("a", false)]);
        await expect(refreshing).resolves.toBe(true);

        fake.action.mockRejectedValueOnce(new TransportError("no envelope"));
        await expect(watch.refresh()).resolves.toBe(false);
    });

    it("stops the subscription and drops a read that answers afterwards", async () => {
        const fake = fakeClient();
        const onRows = vi.fn();
        const stop = watchSkills(fake.client, onRows, vi.fn(), vi.fn());

        fake.deliver();
        expect(fake.subscribers()).toBe(1);
        stop();
        expect(fake.subscribers()).toBe(0);
        await fake.answer([listed("a", true)]);

        expect(onRows).not.toHaveBeenCalled();
    });
});

describe("setSkillEnabled", () => {
    it("calls the switch mutation with the skill id and the new state, online only", async () => {
        const fake = fakeClient();

        const message = await setSkillEnabled(fake.client, "skill-1", true);

        expect(message).toBeUndefined();
        expect(fake.mutation).toHaveBeenCalledTimes(1);
        expect(fake.mutation.mock.calls[0]).toEqual([api.skills.functions.setSkillEnabled, { enabled: true, skillId: "skill-1" }, { onlineOnly: true }]);
    });

    it("hands back the server's refusal instead of throwing", async () => {
        const fake = fakeClient();

        fake.mutation.mockRejectedValueOnce(new Error("Skill not found"));

        await expect(setSkillEnabled(fake.client, "skill-1", false)).resolves.toBe("Skill not found");
    });
});
