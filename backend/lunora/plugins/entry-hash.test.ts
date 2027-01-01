import { describe, expect, it } from "vitest";

import type { PlanEntry } from "../skills/bundle-plan";
import { entryHash, groupRowHash, incomingEntryHash, skillRowHash, triggerRowHash } from "./entry-hash";
import { diffUpdate } from "./logic";

const TRIGGER = { cronExpression: "0 9 * * *", model: "claude-haiku-5-5", name: "Daily", type: "schedule" };

/** A plan entry with a trigger create, as the planner produces it. */
const triggerEntry = (create: typeof TRIGGER): PlanEntry =>
    ({
        key: "trigger:0",
        kind: "trigger",
        plan: { create, kind: "trigger" },
        problems: [],
        requires: [],
        title: "Daily",
        warnings: [],
    }) as unknown as PlanEntry;

describe("a trigger's live hash", () => {
    it("hashes a planned trigger's prompts as creation stores them, without hidden characters", async () => {
        const planned = { ...TRIGGER, systemPrompt: "Be\u{200B} brief." };

        expect(await entryHash(triggerEntry(planned))).toBe(await triggerRowHash({ ...TRIGGER, systemPrompt: "Be brief." }));
    });

    it("matches the hash of its file entry when the row stores the same content", async () => {
        expect(await triggerRowHash(TRIGGER)).toBe(await entryHash(triggerEntry(TRIGGER)));
    });

    it("changes when the row's schedule is edited", async () => {
        expect(await triggerRowHash({ ...TRIGGER, cronExpression: "0 10 * * *" })).not.toBe(await entryHash(triggerEntry(TRIGGER)));
    });

    it("reads a row that only the person gave a precheck or a delivery target as edited, and leaves the file side unchanged", async () => {
        const fromFile = await entryHash(triggerEntry(TRIGGER));
        const checked = { ...TRIGGER, precheck: { sources: [{ kind: "page", url: "https://example.com" }] } };

        expect(await triggerRowHash(checked)).not.toBe(fromFile);
        expect(await triggerRowHash({ ...TRIGGER, deliverTo: "connection" })).not.toBe(fromFile);
        expect(await triggerRowHash({ ...TRIGGER, computerAgent: { agentKey: "claude" } })).not.toBe(fromFile);
        // Run state and the derived flag are not edits.
        expect(await triggerRowHash({ ...TRIGGER, checksFirst: undefined, precheckHolder: "run", precheckState: { rev: 1 } } as typeof TRIGGER)).toBe(fromFile);
        // The hash of a row without these fields is unchanged (computed by hand over the sorted JSON).
        expect(fromFile).toBe("ed8757fcabfbcd588eecdfa42db81782b73d24c54f07e1ea76626f7f3e26dd06");
    });

    it("hashes a webhook without a scheme as creation stores it, as timestamped", async () => {
        const hook = { model: "claude-haiku-5-5", name: "Hook", type: "webhook" as const };

        expect(await entryHash(triggerEntry(hook as never))).toBe(await triggerRowHash({ ...hook, webhookSignatureScheme: "timestamped" }));
    });

    it("hashes a padded or empty time zone as creation stores it, trimmed and none when empty", async () => {
        const padded = { ...TRIGGER, timezone: "  Europe/Berlin " };
        const empty = { ...TRIGGER, timezone: " ".repeat(3) };

        expect(await entryHash(triggerEntry(padded))).toBe(await triggerRowHash({ ...TRIGGER, timezone: "Europe/Berlin" }));
        expect(await entryHash(triggerEntry(empty))).toBe(await triggerRowHash({ ...TRIGGER, timezone: undefined }));
    });

    it("ignores the row's own fields, which are not content", async () => {
        expect(await triggerRowHash({ ...TRIGGER, enabled: true, triggerCount: 4, userId: "owner" } as typeof TRIGGER)).toBe(
            await entryHash(triggerEntry(TRIGGER)),
        );
    });
});

describe("a skill's live hash", () => {
    it("ignores the row's owner and flags", async () => {
        const fields = { description: "A", instructions: "B", name: "C", slug: "c" };

        expect(await skillRowHash({ ...fields, userId: "owner", visibility: "private" } as typeof fields)).toBe(await skillRowHash(fields));
    });
});

describe("a group's live hash", () => {
    const GROUP = { mode: "round-robin", model: "claude-haiku-5-5", participantKeys: ["skill:0", "skill:1"], title: "Panel" };
    const groupEntry = (create: typeof GROUP): PlanEntry =>
        ({ key: "group:0", kind: "group", plan: { create, kind: "group" }, problems: [], requires: [], title: "Panel", warnings: [] }) as unknown as PlanEntry;
    const keyOf = (skillId: string) => ({ A: "skill:0", B: "skill:1" } as Record<string, string | undefined>)[skillId];
    const row = (participants: string[], title = "Panel") => {
        return {
            mode: "round-robin",
            model: "claude-haiku-5-5",
            participants: participants.map((skillId) => {
                return { skillId };
            }),
            title,
        };
    };

    it("matches the file's group when every participant is the plugin's own skill", async () => {
        expect(await groupRowHash(row(["A", "B"]), keyOf)).toBe(await entryHash(groupEntry(GROUP)));
    });

    it("changes when a participant is swapped for a skill the plugin does not own", async () => {
        expect(await groupRowHash(row(["A", "Z"]), keyOf)).not.toBe(await entryHash(groupEntry(GROUP)));
    });

    it("reads an empty title as the default on both sides, so an unedited untitled group still matches", async () => {
        expect(await groupRowHash(row(["A", "B"], "Group chat"), keyOf)).toBe(await entryHash(groupEntry({ ...GROUP, title: "" })));
    });
});

describe("the hash an update compares for an entry that cannot be planned now", () => {
    const unplanned = (create: typeof TRIGGER): PlanEntry =>
        ({ ...triggerEntry(create), draft: { create, kind: "trigger" }, plan: undefined, problems: ["The model is gone."] }) as unknown as PlanEntry;

    it("equals the installed hash when the file's trigger is unchanged, so the update sees it as the same", async () => {
        const installed = await entryHash(triggerEntry(TRIGGER));
        const incoming = [{ contentHash: await incomingEntryHash(unplanned(TRIGGER)), entryKey: "trigger:0", kind: "trigger" as const }];

        expect(diffUpdate([{ contentHash: installed, currentHash: installed, entryKey: "trigger:0", kind: "trigger" }], incoming)).toStrictEqual([
            { action: "same", entryKey: "trigger:0" },
        ]);
    });

    it("differs when the file changed the trigger, so that step still needs a plan", async () => {
        const installed = await entryHash(triggerEntry(TRIGGER));

        expect(await incomingEntryHash(unplanned({ ...TRIGGER, cronExpression: "0 10 * * *" }))).not.toBe(installed);
    });

    it("leaves an entry with no draft hashed as nothing", async () => {
        const bare = { ...triggerEntry(TRIGGER), plan: undefined } as unknown as PlanEntry;

        expect(await incomingEntryHash(bare)).toBe(await entryHash(bare));
    });
});
