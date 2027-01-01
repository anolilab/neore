import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { settingsArePlain, withoutConfigHooks } from "./git-env";

const listing = (...names: string[]): string => names.map((name) => `${name}\0`).join("");

describe(withoutConfigHooks, () => {
    it("switches every named hook off once, by its whole name, and nothing else", async () => {
        const env = await withoutConfigHooks({ PATH: "/usr/bin" }, async () =>
            listing("user.name", "hook.x.event", "hook.x.command", "hook.x.command", "hook.a=b.C d.command", "hook.unused.event", "alias.hook.command"));

        expect(env).toEqual({
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: "hook.x.enabled",
            GIT_CONFIG_KEY_1: "hook.a=b.C d.enabled",
            GIT_CONFIG_VALUE_0: "false",
            GIT_CONFIG_VALUE_1: "false",
            PATH: "/usr/bin",
        });
    });

    it("keeps the settings the environment holds already", async () => {
        const held = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.eol", GIT_CONFIG_VALUE_0: "lf" };

        await expect(withoutConfigHooks(held, async () => listing("core.eol"))).resolves.toEqual(held);
        await expect(withoutConfigHooks(held, async () => listing("core.eol", "hook.x.command"))).resolves.toEqual({
            ...held,
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_1: "hook.x.enabled",
            GIT_CONFIG_VALUE_1: "false",
        });
    });

    it("throws when git could not list its settings, so no step runs with hooks nobody knows of", async () => {
        const list = vi.fn<() => Promise<string>>().mockRejectedValue(new Error("no list"));

        await expect(withoutConfigHooks({}, list)).rejects.toThrow("no list");
    });
});

describe(settingsArePlain, () => {
    const table = JSON.parse(readFileSync(new URL("../../../../packages/device-core/tests/common/git_settings.json", import.meta.url), "utf8")) as {
        settings: { commit: boolean; key: string; value: string }[];
    };

    it.each(table.settings)("takes $key = $value as the table the core reads too says", ({ commit, key, value }) => {
        expect(settingsArePlain(`${key}\n${value}\0`)).toBe(commit);
    });
});
