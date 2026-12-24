/**
 * The gateway's side of account erasure (gdpr/gateway-erasure.ts): one page per call, and an answer that is not a clean page is a failure the
 * workflow retries, never "done". That the workflow repeats it until the gateway says complete is `deletion-workflow.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { action, fakes, setup, state, teardown } from "../../test/gateway-token-fixtures";

vi.mock("../lib/services", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.servicesMock(await importOriginal());
});

const { eraseUserGatewayPage } = await import("./gateway-erasure");

const erase = async () => await action(async (ctx) => await ctx.runAction(eraseUserGatewayPage, { userId: state.owner }));

beforeEach(setup);

afterEach(teardown);

describe("eraseUserGatewayPage", () => {
    it("asks the gateway to erase a page for the user and says whether more is left", async () => {
        fakes.eraseAnswers.push(
            { body: { complete: false, deleted: { api_key_cache: 400, usage_log: 0 } } },
            { body: { complete: true, deleted: { usage_log: 12 } } },
        );

        expect(await erase()).toEqual({ hasMore: true });
        expect(await erase()).toEqual({ hasMore: false });
        expect(fakes.gatewayCalls).toEqual([
            { body: { userId: state.owner }, path: "/internal/keys/delete-user" },
            { body: { userId: state.owner }, path: "/internal/keys/delete-user" },
        ]);
    });

    it("fails, and gives the answer's body back, when the gateway does not answer 2xx", async () => {
        fakes.eraseAnswers.push({ body: { error: "boom" }, status: 500 });

        await expect(erase()).rejects.toThrow("could not erase");
        expect(fakes.cancelledBodies).toBe(1);
    });

    it("fails for an answer that is not `{ complete, deleted }`, rather than reading it as done", async () => {
        for (const body of [
            { deleted: {} },
            { complete: "yes", deleted: {} },
            { complete: true },
            { complete: true, deleted: 3 },
            { complete: true, deleted: [] },
            { complete: true, deleted: { usage_log: "3" } },
            { complete: true, deleted: { usage_log: -1 } },
            null,
        ]) {
            fakes.eraseAnswers.push({ body });

            await expect(erase()).rejects.toThrow("not `{ complete, deleted }`");
        }
    });
});
