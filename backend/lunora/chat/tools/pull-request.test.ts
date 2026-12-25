/**
 * The pull request tools under the permission layer: the reads run unasked, reply, re-run and edit ask by default, and a
 * merge is never run without a person approving it — not with the tool set to Auto, not under a time-boxed allow, and
 * not in a run nobody is at.
 */
import type { ToolSet } from "ai";
import { describe, expect, it } from "vitest";

import type { ToolCtx } from "../../agent/client/create-tool";
import { wrapTools } from "../../agent/client/create-tool";
import { isGrantableKey } from "../lib/tool-permission-grants";
import { applyToolPermissions, isAlwaysAllowRefused, resolveToolPermission, toolPermissionKey } from "../lib/tool-permissions";
import {
    editPullRequestTool,
    mergePullRequestTool,
    readFailingChecksTool,
    readPullRequestTool,
    replyToReviewCommentTool,
    rerunFailedChecksTool,
    resolveReviewThreadTool,
} from "./pull-request";

const builtin = (name: string) => {
    return { key: toolPermissionKey("builtin", name), source: "builtin" as const };
};

const asks = async (tool: ToolSet[string]): Promise<boolean> => {
    const { needsApproval } = tool;

    if (typeof needsApproval !== "function") {
        return needsApproval === true;
    }

    return await (needsApproval as (this: unknown, input: unknown, options: unknown) => boolean | Promise<boolean>).call(
        tool,
        {},
        { messages: [], toolCallId: "call-1" },
    );
};

const SET: ToolSet = {
    editPullRequest: editPullRequestTool,
    mergePullRequest: mergePullRequestTool,
    readFailingChecks: readFailingChecksTool,
    readPullRequest: readPullRequestTool,
    replyToReviewComment: replyToReviewCommentTool,
    rerunFailedChecks: rerunFailedChecksTool,
    resolveReviewThread: resolveReviewThreadTool,
};

describe("pull request tool defaults", () => {
    it("runs the reads unasked and asks before a reply, a re-run or a merge", () => {
        expect(resolveToolPermission(builtin("readPullRequest"), undefined)).toBe("auto");
        expect(resolveToolPermission(builtin("readFailingChecks"), undefined)).toBe("auto");
        expect(resolveToolPermission(builtin("replyToReviewComment"), undefined)).toBe("ask");
        expect(resolveToolPermission(builtin("rerunFailedChecks"), undefined)).toBe("ask");
        expect(resolveToolPermission(builtin("resolveReviewThread"), undefined)).toBe("ask");
        expect(resolveToolPermission(builtin("editPullRequest"), undefined)).toBe("ask");
        expect(resolveToolPermission(builtin("changeLabelsAndReviewers"), undefined)).toBe("ask");
        expect(resolveToolPermission(builtin("mergePullRequest"), undefined)).toBe("ask");
    });

    it("lets the person allow a reply or a re-run without asking", async () => {
        const { tools } = applyToolPermissions(SET, () => undefined, { "builtin:replyToReviewComment": "auto", "builtin:rerunFailedChecks": "auto" });

        expect(await asks(tools.replyToReviewComment!)).toBe(false);
        expect(await asks(tools.rerunFailedChecks!)).toBe(false);
    });
});

describe("an edit of a pull request", () => {
    it('asks by default, and is not covered by an "always allow"', async () => {
        const { tools } = applyToolPermissions(SET, () => undefined, {});

        expect(await asks(tools.editPullRequest!)).toBe(true);
        expect(isAlwaysAllowRefused("builtin:editPullRequest")).toBe(true);
        expect(isGrantableKey("builtin:editPullRequest")).toBe(true);
    });

    it("is removed from a run nobody is at while it is on its default", () => {
        const { removed, tools } = applyToolPermissions(SET, () => undefined, {}, { headless: true });

        expect(removed).toContain("editPullRequest");
        expect(tools.editPullRequest).toBeUndefined();
    });
});

describe("a merge without approval", () => {
    it("still asks when the person set the merge tool to Auto", async () => {
        const { tools } = applyToolPermissions(SET, () => undefined, { "builtin:mergePullRequest": "auto" });

        expect(tools.mergePullRequest).toBeDefined();
        expect(await asks(tools.mergePullRequest!)).toBe(true);
    });

    it("cannot be covered by a time-boxed allow", () => {
        expect(isGrantableKey("builtin:mergePullRequest")).toBe(false);
        expect(isGrantableKey("builtin:rerunFailedChecks")).toBe(true);
    });

    it("is removed from a run nobody is at, even when set to Auto", () => {
        const { removed, tools } = applyToolPermissions(SET, () => undefined, { "builtin:mergePullRequest": "auto" }, { headless: true });

        expect(removed).toContain("mergePullRequest");
        expect(tools.mergePullRequest).toBeUndefined();
        expect(tools.readPullRequest).toBeDefined();
    });

    it("is refused by the tool itself in a run nobody is at", async () => {
        const context = { headless: true, threadId: "thread-1", userId: "user-1" } as unknown as ToolCtx;
        const merge = wrapTools(context, { mergePullRequest: mergePullRequestTool }).mergePullRequest!;
        const output = await (merge.execute as (this: unknown, input: unknown, options: unknown) => Promise<unknown>).call(
            merge,
            { headSha: "a".repeat(40) },
            { messages: [], toolCallId: "call-1" },
        );

        expect(output).toMatchObject({ status: "headless" });
    });
});

describe("the merge tool's input for a stack", () => {
    const accepts = (input: object) =>
        (mergePullRequestTool.inputSchema as unknown as { safeParse: (value: unknown) => { success: boolean } }).safeParse(input).success;
    const stack = {
        baseBranch: "main",
        baseSha: "0".repeat(40),
        pullRequests: [
            { headSha: "1".repeat(40), number: 6 },
            { headSha: "a".repeat(40), number: 7 },
        ],
        stackNumber: 9,
    };

    it("names every pull request that lands with its head, and the base, for the person to approve", () => {
        expect(accepts({ headSha: "a".repeat(40), stack })).toBe(true);
        expect(accepts({ headSha: "a".repeat(40), stack: { ...stack, pullRequests: [{ number: 6 }] } })).toBe(false);
        expect(accepts({ headSha: "a".repeat(40), stack: { ...stack, baseSha: undefined } })).toBe(false);
    });

    it("has no way to ask the host to bypass its rules, nor to pick another merge action", () => {
        expect(accepts({ bypass_rules: true, headSha: "a".repeat(40), stack })).toBe(false);
        expect(accepts({ bypassRules: true, headSha: "a".repeat(40), stack })).toBe(false);
        expect(accepts({ headSha: "a".repeat(40), merge_action: "direct_merge", stack })).toBe(false);
        expect(accepts({ headSha: "a".repeat(40), stack: { ...stack, bypassRules: true } })).toBe(false);
    });

    it("still asks a person, with a stack named too: the approval is hard-coded", async () => {
        const { tools } = applyToolPermissions(SET, () => undefined, { "builtin:mergePullRequest": "auto" });
        const merge = tools.mergePullRequest!;
        const { needsApproval } = merge;

        expect(
            typeof needsApproval === "function"
                ? await (needsApproval as (this: unknown, input: unknown, options: unknown) => Promise<boolean>).call(
                      merge,
                      { headSha: "a".repeat(40), stack },
                      { messages: [], toolCallId: "call-1" },
                  )
                : needsApproval,
        ).toBe(true);
    });
});

describe("the edit tool's input", () => {
    const accepts = (input: object) =>
        (editPullRequestTool.inputSchema as unknown as { safeParse: (value: unknown) => { success: boolean } }).safeParse(input).success;

    it("takes a descriptionRevision with a description, and none with a title alone", () => {
        expect(accepts({ body: "New", descriptionRevision: "a-1b" })).toBe(true);
        expect(accepts({ title: "New" })).toBe(true);
        expect(accepts({ descriptionRevision: "a-1b", title: "New" })).toBe(false);
    });
});
