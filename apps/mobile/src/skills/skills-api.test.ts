import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import { describe, expect, it, vi } from "vitest";

import type { SkillRow } from "./skills-api";
import { skillRowKey, watchEnabledSkills } from "./skills-api";

type Callback = (data: unknown) => void;
type Options = { onError?: (error: { message: string }) => void };

/** A client whose live query the test drives by hand: `push` plays a server frame to the subscriber. */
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
    const client = { subscribe } as unknown as LunoraClient;

    return {
        client,
        deliver: (data: unknown) => {
            for (const callback of callbacks) {
                callback(data);
            }
        },
        fail: (message: string) => {
            for (const given of options) {
                given.onError?.({ message });
            }
        },
        subscribe,
        subscribers: () => callbacks.length,
    };
};

describe("watchEnabledSkills", () => {
    it("subscribes to the enabled-skills query the chat pipeline uses, with no arguments", () => {
        const fake = fakeClient();

        watchEnabledSkills(fake.client, vi.fn(), vi.fn());

        expect(fake.subscribe).toHaveBeenCalledTimes(1);
        expect(fake.subscribe.mock.calls[0]?.[0]).toBe(api.skills.functions.getEnabledSkillsMetadata);
        expect(fake.subscribe.mock.calls[0]?.[1]).toEqual({});
    });

    it("keeps only name, slug and description of each skill, and follows later frames", () => {
        const fake = fakeClient();
        const onRows = vi.fn<(rows: SkillRow[]) => void>();

        watchEnabledSkills(fake.client, onRows, vi.fn());
        fake.deliver([{ description: "Summarise a page", extra: "not for the phone", name: "Summarise", slug: "summarise" }]);
        fake.deliver([]);

        expect(onRows).toHaveBeenNthCalledWith(1, [{ description: "Summarise a page", name: "Summarise", slug: "summarise" }]);
        expect(onRows).toHaveBeenNthCalledWith(2, []);
    });

    it("ignores the empty frame the client sends while it reloads for a new sign-in", () => {
        const fake = fakeClient();
        const onRows = vi.fn<(rows: SkillRow[]) => void>();

        watchEnabledSkills(fake.client, onRows, vi.fn());

        expect(() => fake.deliver(undefined)).not.toThrow();
        expect(onRows).not.toHaveBeenCalled();
    });

    it("gives two enabled skills that share a slug different row keys", () => {
        const first: SkillRow = { description: "Mine", name: "Summarise", slug: "summarise" };
        const second: SkillRow = { description: "Shared", name: "Summarise", slug: "summarise" };

        expect(skillRowKey(first, 0)).not.toBe(skillRowKey(second, 1));
    });

    it("passes a server refusal's message to onError", () => {
        const fake = fakeClient();
        const onError = vi.fn();

        watchEnabledSkills(fake.client, vi.fn(), onError);
        fake.fail("Not signed in");

        expect(onError).toHaveBeenCalledWith("Not signed in");
    });

    it("stops the subscription when unsubscribed", () => {
        const fake = fakeClient();
        const stop = watchEnabledSkills(fake.client, vi.fn(), vi.fn());

        expect(fake.subscribers()).toBe(1);
        stop();
        expect(fake.subscribers()).toBe(0);
    });
});
