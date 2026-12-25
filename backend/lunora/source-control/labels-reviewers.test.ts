import { describe, expect, it, vi } from "vitest";

import { createAzureDriver } from "./drivers/azure";
import { githubDriver } from "./drivers/github";
import { notAppliedOf, problemWith, sendInParts } from "./labels-reviewers";
import { HostApiError } from "./origin-fetch";
import type { LabelsAndReviewersChange } from "./types";

const azure = createAzureDriver({ basePath: "/acme", origin: "https://dev.azure.com" });
const change = (over: Partial<LabelsAndReviewersChange> = {}): LabelsAndReviewersChange => {
    return { addLabels: [], addReviewers: [], removeLabels: [], removeReviewers: [], ...over };
};
const refused = new HostApiError("no", 422, false, { detail: "They cannot review" });

describe(problemWith, () => {
    it.each([
        ["nothing", githubDriver, change(), "Nothing to change"],
        ["a label without a name", githubDriver, change({ addLabels: [" "] }), "A label needs a name"],
        ["too many labels", githubDriver, change({ addLabels: Array.from({ length: 21 }, String) }), "Change at most 20 labels at a time"],
        ["too many reviewers", githubDriver, change({ addReviewers: Array.from({ length: 16 }, String) }), "Change at most 15 reviewers at a time"],
        ["a login the host cannot have", githubDriver, change({ addReviewers: ["ada@acme.test"] }), '"ada@acme.test" is not a valid login'],
        ["an account name of another host", azure, change({ addReviewers: ["ada@acme.test"] }), null],
        ["a group that is a reviewer already", azure, change({ removeReviewers: ["[Shop] Team"] }), null],
        ["a host without them", { ...githubDriver, changeLabelsAndReviewers: undefined }, change({ addLabels: ["bug"] }), "This host does not offer that"],
    ])("says what is wrong with %s", (_name, driver, asked, problem) => {
        expect(problemWith(driver, asked)).toBe(problem);
    });
});

it("names what the host's own state does not show, whatever the case of the names", () => {
    const asked = change({ addLabels: ["Bug", "ui"], addReviewers: ["ada"], removeLabels: ["old"], removeReviewers: ["Grace"] });

    expect(notAppliedOf(asked, { labels: ["bug", "OLD"], reviewers: ["grace", "Ada"] })).toEqual(["ui", "old", "Grace"]);
});

describe(sendInParts, () => {
    it("is refused as a whole when the first part is, and sends nothing after it", async () => {
        const second = vi.fn(async () => undefined);

        await expect(
            sendInParts([
                async () => {
                    throw refused;
                },
                second,
            ]),
        ).rejects.toBe(refused);
        expect(second).not.toHaveBeenCalled();
    });

    it("keeps what was written when a later part is refused, says why, and goes on", async () => {
        const last = vi.fn(async () => undefined);

        await expect(
            sendInParts([
                async () => undefined,
                async () => {
                    throw refused;
                },
                last,
            ]),
        ).resolves.toBe("They cannot review");
        expect(last).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["an answer is lost", new HostApiError("gone", 0, false, { unconfirmed: true })],
        ["the host limits requests", new HostApiError("slow down", 429, true)],
        ["the host does not answer", new HostApiError("bad gateway", 502)],
    ])("is unconfirmed, never unchanged, when %s after a part was written", async (_name, failure) => {
        const fail = async () => {
            throw failure;
        };

        await expect(sendInParts([async () => undefined, fail])).rejects.toMatchObject({ unconfirmed: true });
        await expect(sendInParts([fail])).rejects.toBe(failure);
    });
});
