/**
 * The backend's calls to the gateway's binding-only `/internal/keys*` routes (host gateway tokens, and the gateway's side of account
 * erasure). An action only: a binding is reachable from nothing else (`lib/services.ts`).
 */
import { fetchWithDeadline } from "./fetch-timeout";
import { gatewayFetch, SERVICE_ORIGIN } from "./services";

export const postToGateway = async (ctx: Parameters<typeof gatewayFetch>[0], path: string, body: unknown): Promise<Response> =>
    await fetchWithDeadline(`${SERVICE_ORIGIN.llmGateway}${path}`, {
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        via: gatewayFetch(ctx),
    });

/** Gives the response's connection back without reading it: for an answer whose body nobody uses (`lib/fetch-timeout.ts`: every early return consumes or cancels it). */
export const discardBody = async (response: Response): Promise<void> => {
    await response.body?.cancel().catch(() => undefined);
};
