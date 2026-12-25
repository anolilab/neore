/** A render's callback address is the customer's and can hold their secret: no log line may have any part of it. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { fireWebhook as fireMusicWebhook } from "../routes/v1/music-render.js";
import { fireWebhook as fireVideoWebhook } from "../routes/v1/video-render.js";

const PAYLOAD = { generation_id: "gen", model: "m", polling_url: "https://gateway.test/v1/jobs/job-1" };
const SECRETS = ["customer.example", "path-secret", "query-secret", "login-secret"];
const CALLBACK = "https://user:login-secret@customer.example/hooks/path-secret?token=query-secret";

describe.each([
    ["video", fireVideoWebhook],
    ["music", fireMusicWebhook],
])("the %s callback's log lines", (kind, fireWebhook) => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    const logged = async (url: string, answer: () => Promise<Response>): Promise<string> => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        vi.stubGlobal("fetch", vi.fn(answer));
        await fireWebhook(url, "job-1", "completed", PAYLOAD);

        expect(warn).toHaveBeenCalledTimes(1);

        return warn.mock.calls[0]!.map((part) => (part instanceof Error ? `${part.message} ${part.stack ?? ""}` : String(part))).join(" ");
    };

    it.each([
        ["a refused address", CALLBACK.replace("https:", "http:"), async () => new Response(null)],
        ["an error status", CALLBACK, async () => new Response(null, { status: 500 })],
        [
            "a failed delivery",
            CALLBACK,
            async () => {
                throw new TypeError(`Fetch API cannot load: ${CALLBACK}`);
            },
        ],
    ])("name the job and nothing of the address for %s", async (_case, url, answer) => {
        const line = await logged(url, answer);

        expect(line).toContain(`[${kind}] callback of job job-1`);

        for (const secret of SECRETS) {
            expect(line).not.toContain(secret);
        }
    });
});
