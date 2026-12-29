/** Checks each minute whether Neore works, for the public status page. Why it is built like this: `AGENTS.md`. */
import type { StatusEnv } from "./checks";
import { readStatus, tick } from "./tick";

const PAGE_ORIGIN = "https://status.neore.ai";

export default {
    async fetch(request, env): Promise<Response> {
        if (request.method !== "GET" || new URL(request.url).pathname !== "/status.json") {
            return new Response("Not found", { status: 404 });
        }

        const headers = { "access-control-allow-origin": PAGE_ORIGIN };

        try {
            return Response.json(await readStatus(env.DB, Date.now()), { headers: { ...headers, "cache-control": "public, max-age=30" } });
        } catch (error) {
            // eslint-disable-next-line no-console -- Workers Logs is where this is read.
            console.error("status.json failed", error);

            // The page then says that it cannot check, which is true.
            return Response.json({}, { headers: { ...headers, "cache-control": "no-store" }, status: 503 });
        }
    },

    async scheduled({ scheduledTime }, env): Promise<void> {
        await tick(env, scheduledTime, {
            fetch: async (url, init) => await fetch(url, init),
            wait: async (ms) => {
                await new Promise((resolve) => {
                    setTimeout(resolve, ms);
                });
            },
        });
    },
} satisfies ExportedHandler<StatusEnv>;
