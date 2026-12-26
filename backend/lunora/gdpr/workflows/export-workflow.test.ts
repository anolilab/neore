/**
 * The data export workflow's failure path.
 *
 * Same recording fake as `deletion-workflow.test.ts`: `step.do` runs inline and
 * `run` records each internal call. A throw in `generateExportFile` must end the
 * request as `failed` with a user-facing message (so the user can re-request and
 * `requestDataExport` stops seeing it as `processing`), tell the user, and not
 * rethrow, which would make the runtime retry the whole handler.
 */
import { LunoraError } from "lunorash/server";
import { beforeEach, describe, expect, it } from "vitest";

import { BROWSER_EXPORT_PAGES } from "../../browser/export-pages";
import { RECORD_SECTIONS } from "../records-export";
import { UsageExportError, usageObjectKey } from "../usage-export-steps";
import { GRANT_REVISIONS_EXPORT_PAGES } from "../../agent/export-pages";
import { TASK_SUGGESTIONS_EXPORT_PAGES } from "../../tasks/export-pages";
import { dataExportWorkflowConfig, exportFailureMessage } from "./export-workflow";

const REVOCATION_PAGE_256 = /event-webhook-revocations-256\.json$/u;
const EXPORT_INSTANCE_ID = /^export-request-1-[0-9a-f]{12}$/u;
const PARAMS = { requestId: "request-1", userEmail: "user@example.com", userId: "user-1" };
/** The usage object of the run `request-1`: its key is derived from the request, so another run's object does not match. */
const RUN_USAGE_KEY = usageObjectKey("request-1:instance-1");

interface Call {
    args: Record<string, unknown>;
    dedupId?: string;
    ref: string;
}

let calls: Call[];
let generate: () => unknown;
let stepNames: string[];
const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

/** What each call returns: the file step's result, and an empty usage history that settles in one page and one recount. */
/** Per-test replacements for a call's result, or for what the call does instead. */
let stubs: Partial<Record<string, () => unknown>> = {};

const resultOf = (ref: string, args: Record<string, unknown> = {}): unknown => {
    const stub = stubs[ref];

    if (stub) {
        return stub();
    }

    switch (ref) {
        case "gdpr_steps:generateExportFile": {
            return generate();
        }
        case "gdpr_steps:prepareUsageForExport": {
            return "gdpr-exports/usage-test.json";
        }
        case "public_api_gdpr:appendRevocationsExportFile": {
            // Each step takes up to 40 pages (`REVOCATION_PAGES_PER_STEP`); the last one names the file.
            const nextPage = Math.min(Number(args["pages"]), Number(args["fromPage"]) + 40);

            return { ...(nextPage >= Number(args["pages"]) && { key: "gdpr-exports/user-1/removed.json" }), nextPage, state: args["state"] };
        }
        case "usage_activity:verifyUsageTitles": {
            return { bytes: 0, done: true, next: 0, titles: 0 };
        }
        case "usage_gdpr:clearUsageExportPieces": {
            return { hasMore: false };
        }
        case "usage_gdpr:countUsageRowsPage": {
            return { backfill: "", closed: { cost: 0, replies: 0, rows: 0, tokens: 0 }, cursor: null };
        }
        case "usage_gdpr:persistUsageRowsPage": {
            return {
                backfill: "",
                bytes: 0,
                closed: { cost: 0, replies: 0, rows: 0, tokens: 0 },
                cutoff: "2026-01-01",
                nextCursor: null,
                projectIds: [],
                rowCount: 0,
            };
        }
        default: {
            return [];
        }
    }
};

const execute = async (params: Record<string, unknown> = PARAMS): Promise<void> => {
    const context = {
        event: { instanceId: "instance-1" },
        params,
        run: async (reference: unknown, args: Record<string, unknown>, options?: { dedupId?: string }) => {
            const ref = refOf(reference);

            calls.push({ args, dedupId: options?.dedupId, ref });

            return resultOf(ref, args);
        },
        step: {
            do: async (name: string, callback: () => Promise<unknown>) => {
                stepNames.push(name);

                return await callback();
            },
        },
    };

    await dataExportWorkflowConfig.handler(context as never);
};

const progressWith = (status: string): Call[] => calls.filter((call) => call.ref === "gdpr_functions:updateRequestProgress" && call.args["status"] === status);
const ran = (ref: string): Call[] => calls.filter((call) => call.ref === ref);

beforeEach(() => {
    calls = [];
    generate = () => "storage-1";
    stepNames = [];
    stubs = {};
});

describe("data export workflow: coding-agent history", () => {
    it("leaves the coding-agent history to the export step, so no step result or call argument carries it", async () => {
        await execute();

        expect(ran("acp_gdpr:collectAcpSessionsForExport")).toHaveLength(0);
        expect(stepNames.filter((name) => name.startsWith("collect-acp-sessions"))).toEqual([]);
        expect(ran("gdpr_steps:generateExportFile")[0]?.args).not.toHaveProperty("acpSessions");
    });
});

describe("data export workflow: removed callback hosts", () => {
    const ref = "public_api_gdpr:storeEventWebhookRevocationsExportPage";

    it("stores every page of the removed hosts, a step each, and hands the export file their count, not the rows", async () => {
        let page = 0;

        stubs[ref] = () => {
            page += 1;

            return page < 3 ? { next: `c${String(page)}` } : {};
        };

        await execute();

        const stores = ran(ref);

        expect(stepNames.filter((name) => name.startsWith("collect-event-webhook-revocations-"))).toEqual([
            "collect-event-webhook-revocations-0",
            "collect-event-webhook-revocations-1",
            "collect-event-webhook-revocations-2",
        ]);
        expect(stores.map((call) => call.args["cursor"])).toEqual([undefined, "c1", "c2"]);
        expect(new Set(stores.map((call) => call.dedupId)).size).toBe(3);
        expect(stores.map((call) => String(call.args["key"]).split("/").pop())).toEqual([
            "event-webhook-revocations-0.json",
            "event-webhook-revocations-1.json",
            "event-webhook-revocations-2.json",
        ]);

        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;

        expect(ran("public_api_gdpr:appendRevocationsExportFile")[0]?.args).toMatchObject({ fromPage: 0, pages: 3 });
        expect(generated).not.toHaveProperty("eventWebhookRevocationPages");
        expect(generated?.["eventWebhooks"]).not.toHaveProperty("revocations");
        expect(generated?.["eventWebhooks"]).not.toHaveProperty("revocationsTruncated");
    });

    it("stores more pages than any fixed count, one step each, and the export still completes", async () => {
        const pages = 130;
        let page = 0;

        stubs[ref] = () => {
            page += 1;

            return page < pages ? { next: `c${String(page)}` } : {};
        };

        await execute();

        expect(ran(ref)).toHaveLength(pages);
        expect(new Set(ran(ref).map((call) => call.dedupId)).size).toBe(pages);
        expect(progressWith("failed")).toHaveLength(0);
        expect(ran("public_api_gdpr:appendRevocationsExportFile").map((call) => call.args["fromPage"])).toStrictEqual([0, 40, 80, 120]);
    });
});

describe("data export workflow: removed callback hosts, successor run", () => {
    const ref = "public_api_gdpr:storeEventWebhookRevocationsExportPage";

    it("hands the rest of the pages to a successor run at the step budget, without failing or generating anything", async () => {
        stubs[ref] = () => {
            return { next: "more" };
        };

        await execute();

        expect(ran(ref)).toHaveLength(256);
        expect(progressWith("failed")).toHaveLength(0);
        expect(ran("gdpr_steps:generateExportFile")).toHaveLength(0);
        // The run's record is opened before the first page is stored, so the sweep can find the pages; nothing else of the export was begun.
        expect(ran("usage_gdpr:openUsageExportRun")).toHaveLength(1);
        expect(stepNames.indexOf("open-export-run")).toBeLessThan(stepNames.indexOf("collect-event-webhook-revocations-0"));
        expect(stepNames).toContain("continue-export-in-new-run");

        const successor = ran("gdpr_workflow_actions:startExportWorkflow");

        expect(successor).toHaveLength(1);
        expect(successor[0]?.args).toMatchObject({ requestId: PARAMS.requestId, resume: { cursor: "more", nextPage: 256 }, userId: PARAMS.userId });
        expect(String(successor[0]?.args["instanceId"])).toMatch(EXPORT_INSTANCE_ID);
    });

    it("goes on in the successor from the next page, repeats none, and assembles the file from every page", async () => {
        stubs[ref] = () => {
            return {};
        };

        await execute({ ...PARAMS, resume: { cursor: "c256", nextPage: 256 } });

        const stores = ran(ref);

        expect(stores).toHaveLength(1);
        expect(stores[0]?.args["cursor"]).toBe("c256");
        expect(String(stores[0]?.args["key"])).toMatch(REVOCATION_PAGE_256);
        // The file is assembled once, from the pages of both runs: 256 stored before, one now.
        expect(ran("public_api_gdpr:appendRevocationsExportFile")[0]?.args).toMatchObject({ pages: 257 });
        expect(progressWith("failed")).toHaveLength(0);
        expect(progressWith("completed")).toHaveLength(1);
    });
});

describe("data export workflow: a failed assembly step", () => {
    it("aborts the upload the step opened, deletes nothing it did not write, and fails the export", async () => {
        stubs["public_api_gdpr:appendRevocationsExportFile"] = () => {
            return { failed: true, nextPage: 0, state: { parts: [], uploadId: "upload-9", written: 0 } };
        };

        await execute();

        expect(ran("public_api_gdpr:abortRevocationsExportUpload")[0]?.args).toMatchObject({ uploadId: "upload-9" });
        expect(progressWith("failed")).toHaveLength(1);
        expect(ran("gdpr_steps:generateExportFile")).toHaveLength(0);
    });
});

describe("data export workflow: a duplicate run of a completed request", () => {
    it("never deletes the final removed-hosts file by key when its assembly step is refused with CONFLICT", async () => {
        stubs["public_api_gdpr:appendRevocationsExportFile"] = () => {
            throw new LunoraError("CONFLICT", "The export has stopped");
        };
        // A completed request refuses the failed write, as `updateRequestProgress` does.
        stubs["gdpr_functions:updateRequestProgress"] = () => false;

        await execute();

        const deleted = ran("public_api_gdpr:deleteRevocationsExportFile");

        // The delete goes through the guard, which keeps the file of a completed request; the planned key is never deleted directly.
        expect(deleted).toHaveLength(1);
        expect(deleted[0]?.args).toStrictEqual({ requestId: "request-1", userId: "user-1" });
        expect(ran("gdpr_steps:deleteUsageJson").every((call) => call.args["key"] === RUN_USAGE_KEY)).toBe(true);
        expect(ran("gdpr_steps:generateExportFile")).toHaveLength(0);
    });
});

describe("data export workflow: failure", () => {
    it("marks the request failed with a generic message and notifies the user when generation throws", async () => {
        generate = () => {
            throw new Error("R2 exploded: secret internals");
        };

        await expect(execute()).resolves.toBeUndefined();

        const failed = progressWith("failed");

        expect(failed).toHaveLength(1);
        expect(failed[0]?.args).toMatchObject({ errorMessage: "Failed to generate export file", requestId: PARAMS.requestId });
        expect(progressWith("completed")).toHaveLength(0);

        const notices = ran("notifications_functions:createNotification");

        expect(notices).toHaveLength(1);
        expect(notices[0]?.args).toMatchObject({ outcome: "failure", type: "data_export", userId: PARAMS.userId });
        expect(ran("gdpr_steps:sendExportReadyEmail")).toHaveLength(0);
    });

    it.each(["gdpr_steps:collectProfile", "run_webhooks_gdpr:collectRunWebhookForExport", "gdpr_steps:collectActivityForExport"])(
        "marks the request failed and notifies the user when the collect step %s fails for good",
        async (ref) => {
            stubs[ref] = () => {
                throw new Error("collect failed: secret internals");
            };

            await expect(execute()).resolves.toBeUndefined();

            expect(progressWith("failed")).toHaveLength(1);
            expect(progressWith("failed")[0]?.args).toMatchObject({ errorMessage: "Failed to generate export file" });
            expect(progressWith("completed")).toHaveLength(0);
            expect(ran("gdpr_steps:generateExportFile")).toHaveLength(0);
            expect(ran("notifications_functions:createNotification")[0]?.args).toMatchObject({ outcome: "failure" });
            expect(ran("browser_gdpr:deleteBrowserExportPages")).toHaveLength(1);
        },
    );

    it("fails the request when generation returns no storage id", async () => {
        generate = () => undefined;

        await execute();

        expect(progressWith("failed")).toHaveLength(1);
        expect(progressWith("completed")).toHaveLength(0);
    });

    it("completes, notifies success and sends the ready e-mail when generation succeeds", async () => {
        await execute();

        expect(progressWith("failed")).toHaveLength(0);
        expect(progressWith("completed")).toHaveLength(1);
        expect(progressWith("completed")[0]?.args).toMatchObject({ storageId: "storage-1" });
        expect(ran("notifications_functions:createNotification")[0]?.args).toMatchObject({ outcome: "success" });
        expect(ran("gdpr_steps:sendExportReadyEmail")).toHaveLength(1);
    });
});

describe("data export workflow: watched repositories", () => {
    it("collects them under an id of its own, so a replay cannot answer it with another call's cached result", async () => {
        await execute();

        const [collect, ...rest] = ran("source_control_gdpr:collectWatchedRepositoriesForExport");

        expect(rest).toEqual([]);
        expect(collect?.dedupId).toContain(PARAMS.requestId);
    });
});

describe("data export workflow: grant revisions", () => {
    const pagesWithCursors = (count: number): (() => unknown) => {
        let page = 0;

        return () => {
            page += 1;

            return page < count ? { next: `cursor-${String(page)}` } : {};
        };
    };

    it("stores the learned procedures under the run's prefix, and hands the export file only that they are there", async () => {
        stubs["skills_gdpr:storeLearnedSkillsExport"] = () => {
            return { stored: true };
        };

        await execute();

        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;
        const prefix = generated?.["browserPrefix"] as string;

        // No step result or dispatch body carries a procedure: the workflow never reads them itself.
        expect(ran("skills_gdpr:collectLearnedSkillsForExport")).toStrictEqual([]);
        expect(ran("skills_gdpr:storeLearnedSkillsExport").map((call) => call.args["key"])).toStrictEqual([`${prefix}learned-skills.json`]);
        expect(generated).toMatchObject({ learnedSkillsStored: true });
        expect(generated).not.toHaveProperty("learnedSkills");
    });

    it("stores the issue links under the run's prefix, and hands the export file only that they are there", async () => {
        stubs["source_control_gdpr:storeIssueLinksExport"] = () => {
            return { stored: true };
        };

        await execute();

        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;

        expect(ran("source_control_gdpr:storeIssueLinksExport").map((call) => call.args["key"])).toStrictEqual([
            `${generated?.["browserPrefix"] as string}thread-issue-links.json`,
        ]);
        expect(generated).toMatchObject({ threadIssueLinksStored: true });
    });

    it("stores each of the person's own small tables under the run's prefix, a step each, and hands the export file only the names of the sections that are there", async () => {
        let call = 0;

        stubs["gdpr_records_section:storeRecordsExportSection"] = () => {
            call += 1;

            return { stored: call === 2 };
        };

        await execute();

        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;
        const prefix = generated?.["browserPrefix"] as string;
        const stores = ran("gdpr_records_section:storeRecordsExportSection");

        expect(stores.map((store) => store.args["section"])).toStrictEqual([...RECORD_SECTIONS]);
        expect(stores.map((store) => store.args["key"])).toStrictEqual(RECORD_SECTIONS.map((section) => `${prefix}records-${section}.json`));
        expect(new Set(stores.map((store) => store.dedupId)).size).toBe(RECORD_SECTIONS.length);
        expect(stepNames).toEqual(expect.arrayContaining(RECORD_SECTIONS.map((section) => `store-records-${section}`)));
        expect(generated).toMatchObject({ recordSections: [RECORD_SECTIONS[1]] });
        expect(generated).not.toHaveProperty("records");
    });

    it("stores the team notes under the run's prefix, and hands the export file only that they are there", async () => {
        stubs["project_notes_export:storeProjectNotesExport"] = () => {
            return { stored: true };
        };

        await execute();

        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;
        const prefix = generated?.["browserPrefix"] as string;

        // No step result or dispatch body carries a note: the workflow never reads them itself.
        expect(ran("project_notes_export:listProjectNotesForExport")).toStrictEqual([]);
        expect(ran("project_notes_export:storeProjectNotesExport").map((call) => call.args["key"])).toStrictEqual([`${prefix}project-notes.json`]);
        expect(generated).toMatchObject({ projectNotesStored: true });
        expect(generated).not.toHaveProperty("projectNotes");
    });

    it("stores every page a step at a time under the run's prefix, and hands the export file only how many there are", async () => {
        stubs["agent_gdpr:storeGrantRevisionsExportPage"] = pagesWithCursors(3);

        await execute();

        const stores = ran("agent_gdpr:storeGrantRevisionsExportPage");
        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;
        const prefix = generated?.["browserPrefix"] as string;

        // No step result or dispatch body carries a revision: the workflow never reads them itself.
        expect(ran("agent_gdpr:collectGrantRevisionsForExport")).toStrictEqual([]);
        expect(stores.map((call) => call.args["cursor"])).toStrictEqual([undefined, "cursor-1", "cursor-2"]);
        expect(stores.map((call) => call.args["key"])).toStrictEqual([0, 1, 2].map((page) => `${prefix}grant-revisions-${String(page)}.json`));
        expect(stepNames).toEqual(expect.arrayContaining(["collect-grant-revisions-0", "collect-grant-revisions-1", "collect-grant-revisions-2"]));
        expect(generated).toMatchObject({ grantRevisionPages: 3 });
        expect(generated).not.toHaveProperty("grantRevisions");
        // Every page was stored before the file was written, and the export completed with all of them.
        expect(progressWith("completed")).toHaveLength(1);
        // The pages sit under the run's prefix, so its cleanup deletes them with the browser pages.
        expect(ran("browser_gdpr:deleteBrowserExportPages").map((call) => call.args["prefix"])).toStrictEqual([prefix]);
    });

    it("fails the export, never completes it, when the revisions run past the page cap", async () => {
        // A history that never ends: every page names a next one.
        stubs["agent_gdpr:storeGrantRevisionsExportPage"] = () => {
            return { next: "more" };
        };

        await execute();

        expect(ran("agent_gdpr:storeGrantRevisionsExportPage")).toHaveLength(GRANT_REVISIONS_EXPORT_PAGES);
        expect(ran("gdpr_steps:generateExportFile")).toStrictEqual([]);
        expect(progressWith("completed")).toStrictEqual([]);
        expect(progressWith("failed").map((call) => call.args["errorMessage"])).toStrictEqual([
            "Your sharing history is too large to export in one file; contact support",
        ]);
        expect(stepNames.length).toBeLessThan(1024);
    });
});

describe("data export workflow: task suggestions", () => {
    it("stores every page a step at a time under the run's prefix, and hands the export file only how many there are", async () => {
        let page = 0;

        stubs["tasks_gdpr:storeTaskSuggestionsExportPage"] = () => {
            page += 1;

            return page < 3 ? { bytes: 100, next: `cursor-${String(page)}` } : { bytes: 100 };
        };

        await execute();

        const stores = ran("tasks_gdpr:storeTaskSuggestionsExportPage");
        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;
        const prefix = generated?.["browserPrefix"] as string;

        // No step result or dispatch body carries a suggestion: the workflow never reads them itself.
        expect(ran("tasks_gdpr:collectTaskSuggestionsForExport")).toStrictEqual([]);
        expect(stores.map((call) => call.args["cursor"])).toStrictEqual([undefined, "cursor-1", "cursor-2"]);
        expect(stores.map((call) => call.args["key"])).toStrictEqual([0, 1, 2].map((index) => `${prefix}task-suggestions-${String(index)}.json`));
        expect(stepNames).toEqual(expect.arrayContaining(["collect-task-suggestions-0", "collect-task-suggestions-1", "collect-task-suggestions-2"]));
        expect(generated).toMatchObject({ taskSuggestionPages: 3, taskSuggestionsCut: false });
        expect(generated?.["tasks"]).not.toHaveProperty("taskSuggestions");
        expect(progressWith("completed")).toHaveLength(1);
        // The pages sit under the run's prefix, so its cleanup deletes them with the browser pages.
        expect(ran("browser_gdpr:deleteBrowserExportPages").map((call) => call.args["prefix"])).toStrictEqual([prefix]);
        // The run's record is opened first, so a run killed before its cleanup leaves pages the sweep finds.
        expect(stepNames.indexOf("open-export-run")).toBeLessThan(stepNames.indexOf("collect-task-suggestions-0"));
    });

    it("still completes, with the history marked cut, when it runs past the page cap", async () => {
        stubs["tasks_gdpr:storeTaskSuggestionsExportPage"] = () => {
            return { next: "more" };
        };

        await execute();

        expect(ran("tasks_gdpr:storeTaskSuggestionsExportPage")).toHaveLength(TASK_SUGGESTIONS_EXPORT_PAGES);
        expect(ran("gdpr_steps:generateExportFile")[0]?.args).toMatchObject({ taskSuggestionPages: TASK_SUGGESTIONS_EXPORT_PAGES, taskSuggestionsCut: true });
        expect(progressWith("completed")).toHaveLength(1);
        expect(stepNames.length).toBeLessThan(1024);
    });
});

describe("data export workflow: replay", () => {
    it("gives every call made inside a step an id, and a replayed step does not run its effect again", async () => {
        const effects: string[] = [];
        const cache = new Map<string, unknown>();
        const unkeyed: string[] = [];

        const ids: string[] = [];
        const replay = async (instanceId = "instance-1"): Promise<void> => {
            let inStep = false;
            const context = {
                event: { instanceId },
                params: PARAMS,
                run: async (reference: unknown, _args: Record<string, unknown>, options?: { dedupId?: string }) => {
                    const ref = refOf(reference);

                    if (options?.dedupId === undefined) {
                        if (inStep) {
                            unkeyed.push(ref);
                        }

                        return [];
                    }

                    ids.push(options.dedupId);

                    if (!cache.has(options.dedupId)) {
                        effects.push(`${ref}#${options.dedupId}`);
                        cache.set(options.dedupId, resultOf(ref, _args));
                    }

                    return cache.get(options.dedupId);
                },
                step: {
                    do: async (_name: string, callback: () => Promise<unknown>) => {
                        inStep = true;

                        try {
                            return await callback();
                        } finally {
                            inStep = false;
                        }
                    },
                },
            };

            await dataExportWorkflowConfig.handler(context as never);
        };

        await replay();

        expect(unkeyed).toEqual([]);
        expect(effects.filter((effect) => effect.includes("sendExportReadyEmail"))).toHaveLength(1);
        // Two steps sharing an id would answer the second from the first's cache: its effect would never run.
        expect(new Set(ids).size).toBe(ids.length);
        expect(effects).toHaveLength(ids.length);

        const first = effects.length;

        await replay();

        expect(effects).toHaveLength(first);

        // A fresh instance for the same request collects again.
        await replay("instance-2");

        expect(effects).toHaveLength(first * 2);
    });
});

describe("data export workflow: usage pieces and progress", () => {
    it("says the usage kept changing, and asks for the export again", () => {
        expect(exportFailureMessage(new UsageExportError("changed"))).toBe("Your usage kept changing while the export was written; request the export again");
    });

    it("never moves the progress back", async () => {
        await execute();

        const values = calls
            .filter((call) => call.ref === "gdpr_functions:updateRequestProgress")
            .map((call) => call.args["progress"])
            .filter((value): value is number => typeof value === "number");

        expect(values.length).toBeGreaterThan(1);
        expect(values).toEqual(values.toSorted((a, b) => a - b));
    });
});

describe("data export workflow: cancellation", () => {
    it("does not complete an export cancelled while its file was made: nothing is announced, and the usage is cleared", async () => {
        // Every progress write is refused, as it is once the request has been cancelled.
        stubs["gdpr_functions:updateRequestProgress"] = () => false;

        await execute();

        // The completion is attempted once and refused, so nothing after it runs.
        expect(progressWith("completed")).toHaveLength(1);
        expect(ran("notifications_functions:createNotification")).toHaveLength(0);
        expect(ran("gdpr_steps:sendExportReadyEmail")).toHaveLength(0);
        expect(ran("usage_gdpr:clearUsageExportPieces").length).toBeGreaterThan(0);
    });
});

describe("data export workflow: the usage object", () => {
    it("reports an oversized usage as too large, from the usage action's value", async () => {
        stubs["gdpr_steps:prepareUsageForExport"] = () => null;

        await execute();

        expect(progressWith("failed")[0]?.args["errorMessage"]).toBe("Your usage history is too large to export in one file; contact support");
    });

    it("deletes the usage object before it clears the pieces, once the file is stored", async () => {
        await execute();

        const deleted = calls.findIndex((call) => call.ref === "gdpr_steps:deleteUsageJson");
        const cleared = calls.findIndex((call) => call.ref === "usage_gdpr:clearUsageExportPieces");

        expect(deleted).toBeGreaterThan(-1);
        expect(cleared).toBeGreaterThan(deleted);
        // The run's own object: its key is derived from the request, so another run's object does not match.
        expect(calls[deleted]?.args).toEqual({ key: RUN_USAGE_KEY });
    });

    it("keeps the pieces when the usage object cannot be deleted, so the run can be retried", async () => {
        stubs["gdpr_steps:deleteUsageJson"] = () => {
            throw new Error("storage unavailable");
        };

        await expect(execute()).rejects.toThrow("storage unavailable");
        expect(calls.some((call) => call.ref === "usage_gdpr:clearUsageExportPieces")).toBe(false);
    });

    it("deletes the usage object and clears the pieces when the export fails", async () => {
        generate = () => {
            throw new LunoraError("PAYLOAD_TOO_LARGE", "too big");
        };

        await execute();

        const deleted = calls.findIndex((call) => call.ref === "gdpr_steps:deleteUsageJson");
        const cleared = calls.findIndex((call) => call.ref === "usage_gdpr:clearUsageExportPieces");

        expect(deleted).toBeGreaterThan(-1);
        expect(cleared).toBeGreaterThan(deleted);
        expect(String(progressWith("failed")[0]?.args["errorMessage"])).toContain("32 MB");
    });

    it("tells the ready notice before the cleanup, so cleanup never holds the notice back", async () => {
        await execute();

        const notified = calls.findIndex((call) => call.ref === "notifications_functions:createNotification" && call.args["outcome"] === "success");
        const cleared = calls.findIndex((call) => call.ref === "usage_gdpr:clearUsageExportPieces");

        expect(notified).toBeGreaterThan(-1);
        expect(cleared).toBeGreaterThan(notified);
    });

    it("records the stored file before it clears anything, so a failed cleanup never leaves a file without its record", async () => {
        stubs["usage_gdpr:clearUsageExportPieces"] = () => {
            throw new Error("clear failed");
        };

        await expect(execute()).rejects.toThrow("clear failed");

        const recorded = calls.findIndex((call) => call.ref === "gdpr_functions:updateRequestProgress" && call.args["status"] === "completed");
        const cleared = calls.findIndex((call) => call.ref === "usage_gdpr:clearUsageExportPieces");

        expect(recorded).toBeGreaterThan(-1);
        expect(cleared).toBeGreaterThan(recorded);
        expect(calls[recorded]?.args["storageId"]).toBe("storage-1");
    });
});

describe("data export workflow: browser data", () => {
    /** Lunora's dispatch body limit (`@lunora/runtime`: a `/_lunora/` POST over 1 MiB is refused with 413). */
    const DISPATCH_BODY_BYTES = 1024 * 1024;
    // Three pages of about 600 KiB each: every page fits, their sum does not fit one dispatch body.
    const bigPage = (index: number): { actions: { target: string }[]; extensions: never[]; humanChecks: never[]; sessions: { id: string }[] } => {
        return { actions: [{ target: "x".repeat(600 * 1024) }], extensions: [], humanChecks: [], sessions: [{ id: `s${String(index)}` }] };
    };
    const pageCount = 3;
    const pagesWithCursors = (): (() => unknown) => {
        let page = 0;

        return () => {
            page += 1;

            return { ...bigPage(page), ...(page < pageCount && { next: { page: String(page), phase: "actions" } }) };
        };
    };

    it("stores a history past 1 MiB a page per step and hands the export file only where the pages are", async () => {
        // The page query is stubbed too, so a workflow that passes the pages themselves to the export file is caught as well.
        stubs["browser_gdpr:collectBrowserForExport"] = pagesWithCursors();
        stubs["browser_gdpr:storeBrowserExportPage"] = pagesWithCursors();

        await execute();

        const stores = ran("browser_gdpr:storeBrowserExportPage");
        const generated = ran("gdpr_steps:generateExportFile")[0]?.args;
        const prefix = generated?.["browserPrefix"] as string;

        expect(calls.every((call) => JSON.stringify(call.args).length < DISPATCH_BODY_BYTES)).toBe(true);
        expect(stores.map((call) => call.args["cursor"])).toEqual([undefined, { page: "1", phase: "actions" }, { page: "2", phase: "actions" }]);
        expect(stores.map((call) => call.args["key"])).toEqual([`${prefix}0.json`, `${prefix}1.json`, `${prefix}2.json`]);
        expect(stepNames).toEqual(expect.arrayContaining(["collect-browser-0", "collect-browser-1", "collect-browser-2"]));
        expect(generated).toMatchObject({ browserPages: pageCount });
        expect(generated).not.toHaveProperty("browser");
        // The stored pages are deleted once the export is done.
        expect(ran("browser_gdpr:deleteBrowserExportPages").map((call) => call.args["prefix"])).toEqual([prefix]);
    });

    it("stops a history past its page limit within the workflow's steps, and the export file says it was cut", async () => {
        // A history that never ends: every page names a next one.
        stubs["browser_gdpr:storeBrowserExportPage"] = () => {
            return { next: { phase: "actions" } };
        };

        await execute();

        expect(ran("browser_gdpr:storeBrowserExportPage")).toHaveLength(BROWSER_EXPORT_PAGES);
        // The whole run within 1,024 steps, the lowest workflow step limit (a Free plan's), with room to spare.
        expect(stepNames.length).toBeLessThan(512);
        expect(ran("gdpr_steps:generateExportFile")[0]?.args).toMatchObject({ browserCut: true, browserPages: BROWSER_EXPORT_PAGES });
        expect(progressWith("completed")).toHaveLength(1);
    });

    it("deletes the stored pages when the export fails", async () => {
        stubs["browser_gdpr:storeBrowserExportPage"] = pagesWithCursors();
        generate = () => {
            throw new Error("boom");
        };

        await execute();

        expect(progressWith("failed")).toHaveLength(1);
        const firstKey = String(ran("browser_gdpr:storeBrowserExportPage")[0]?.args["key"]);

        expect(ran("browser_gdpr:deleteBrowserExportPages").map((call) => call.args["prefix"])).toEqual([firstKey.slice(0, -"0.json".length)]);
    });

    it("ends the export ready with its file when the page cleanup fails for good, and leaves the pages to the sweep", async () => {
        stubs["browser_gdpr:deleteBrowserExportPages"] = () => {
            throw new Error("storage unavailable");
        };

        await execute();

        expect(progressWith("completed").map((call) => call.args["storageId"])).toEqual(["storage-1"]);
        expect(progressWith("failed")).toHaveLength(0);
        expect(ran("notifications_functions:createNotification").map((call) => call.args["outcome"])).toEqual(["success"]);
        expect(ran("gdpr_steps:sendExportReadyEmail")).toHaveLength(1);
        // The run's record stays, with its pieces, so the sweep finds the pages through it; the usage object goes all the same.
        expect(ran("usage_gdpr:clearUsageExportPieces")).toHaveLength(0);
        expect(ran("gdpr_steps:deleteUsageJson")).toHaveLength(1);
    });

    it("still marks a failed export failed and tells the user when the page cleanup fails for good", async () => {
        stubs["browser_gdpr:deleteBrowserExportPages"] = () => {
            throw new Error("storage unavailable");
        };
        generate = () => {
            throw new Error("boom");
        };

        await execute();

        expect(progressWith("failed")).toHaveLength(1);
        expect(ran("notifications_functions:createNotification").map((call) => call.args["outcome"])).toEqual(["failure"]);
        expect(ran("usage_gdpr:clearUsageExportPieces")).toHaveLength(0);
    });

    it.each([
        { exported: true, name: "the ready notice after the file is stored" },
        { exported: false, name: "the failure notice after the file failed" },
    ])("deletes the stored pages when $name fails for good", async ({ exported }) => {
        stubs["notifications_functions:createNotification"] = () => {
            throw new Error("notification step failed permanently");
        };

        if (!exported) {
            generate = () => {
                throw new Error("boom");
            };
        }

        await expect(execute()).rejects.toThrow("notification step failed permanently");

        expect(ran("browser_gdpr:deleteBrowserExportPages")).toHaveLength(1);
    });
});
