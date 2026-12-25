/**
 * The relay of shared port previews: it brings the owner's other devices to the one server on their computer they chose to share there, for an
 * hour at most. The computer connects out to it, so nothing listens on the computer. It runs on a domain of its own, because every page it
 * serves is code nobody reviewed.
 *
 * It has no binding to the backend, keeps nothing of what passes and writes no log: a log line would hold what the person looks at.
 */
import { isPlainWord, isShareId, isViewer, readTicket } from "@neore/preview-wire/tickets";
import { WorkerEntrypoint } from "cloudflare:workers";

import type { RelayConfig, RelayEnv } from "./env";
import { bearerOf, configOf, shareStub } from "./env";
import { VIEWER_COOKIE, viewerCookies } from "./headers";
import { noGrant, notFound } from "./pages";
import { START } from "./share";

export { PreviewShare } from "./share";

/** Where the app posts its form to. */
const ENTER = "/__neore/enter";
/** A ticket and its name. */
const MAX_FORM_BYTES = 4096;

const TUNNEL_PATH = /^\/t\/([^/]+)$/u;

/** The share a computer's connection is for, from `/t/<share>`. */
const tunnelShare = (url: URL): string | undefined => {
    const [, share] = TUNNEL_PATH.exec(url.pathname) ?? [];

    return isShareId(share) ? share : undefined;
};

/** The ticket in the form the app posts. Nothing larger is read. */
const formTicket = async (request: Request): Promise<string> => {
    const type = request.headers.get("content-type") ?? "";

    if (!type.startsWith("application/x-www-form-urlencoded") || Number(request.headers.get("content-length") ?? MAX_FORM_BYTES + 1) > MAX_FORM_BYTES) {
        return "";
    }

    return new URLSearchParams(await request.text()).get("ticket") ?? "";
};

/**
 * The owner's browser enters: the app posts a form with the ticket, into its frame or a new tab. Only the app's own page can: a ticket in a link
 * would be good for whoever opens it first, and would stand in an address.
 */
const enter = async (request: Request, env: RelayEnv, config: RelayConfig, share: string): Promise<Response> => {
    if (request.method !== "POST" || request.headers.get("origin") !== config.site) {
        return noGrant(config.site);
    }

    const text = await formTicket(request);
    const ticket = await readTicket(config.ticketKey, text, { kind: "viewer", share }, Date.now());
    const viewer = ticket === undefined ? undefined : await shareStub(env, share).enter(ticket);

    if (viewer === undefined) {
        return noGrant(config.site);
    }

    return new Response(null, {
        headers: {
            "cache-control": "no-store",
            location: START,
            "referrer-policy": "no-referrer",
            "set-cookie": `${VIEWER_COOKIE}=${viewer}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned`,
        },
        status: 303,
    });
};

export default {
    async fetch(request: Request, env: RelayEnv): Promise<Response> {
        const config = configOf(env);
        const url = new URL(request.url);

        // The zone sends plain requests to https; should it ever not, no ticket and no page goes over the open network.
        if (config === undefined || url.protocol !== "https:" || !url.hostname.endsWith(`.${config.domain}`)) {
            return notFound();
        }

        const label = url.hostname.slice(0, -config.domain.length - 1);

        // Checked here as well as in the object: a stranger's request must not even wake one.
        if (label === "tunnel") {
            const share = tunnelShare(url);
            const ticket = share === undefined ? undefined : await readTicket(config.ticketKey, bearerOf(request), { kind: "tunnel", share }, Date.now());

            return share === undefined || ticket === undefined ? new Response(null, { status: 401 }) : await shareStub(env, share).fetch(request);
        }

        if (!isShareId(label)) {
            return notFound();
        }

        if (url.pathname === ENTER) {
            return await enter(request, env, config, label);
        }

        for (const cookie of viewerCookies(request)) {
            if (await isViewer(config.ticketKey, label, cookie)) {
                return await shareStub(env, label).fetch(request);
            }
        }

        return noGrant(config.site);
    },
} satisfies ExportedHandler<RelayEnv>;

interface OpenOrder {
    device: string;
    owner: string;
    share: string;
    until: number;
}

const readOrder = (value: unknown): OpenOrder | undefined => {
    const { device, owner, share, until } = (value ?? {}) as { device?: unknown; owner?: unknown; share?: unknown; until?: unknown };

    return typeof until === "number" && until > Date.now() && isPlainWord(device) && isPlainWord(owner) && isShareId(share)
        ? { device, owner, share, until }
        : undefined;
};

/**
 * The backend's way in, bound as `SERVICE_PREVIEW_RELAY`: `POST /open` begins a share, `POST /close` ends one. A named entrypoint is reached
 * through a service binding only; no route leads to it, and the handler above knows neither path.
 */
export class RelayControl extends WorkerEntrypoint<RelayEnv> {
    public override async fetch(request: Request): Promise<Response> {
        const { pathname } = new URL(request.url);
        const body: unknown = request.method === "POST" ? await request.json().catch(() => null) : null;

        if (configOf(this.env) === undefined) {
            return Response.json({ error: "off" }, { status: 503 });
        }

        if (pathname === "/open") {
            const order = readOrder(body);

            if (order === undefined) {
                return Response.json({ error: "malformed" }, { status: 400 });
            }

            const isOpen = await shareStub(this.env, order.share).open(order);

            // A share is opened once: another one gets another name.
            return isOpen ? Response.json({ open: true }) : Response.json({ error: "exists" }, { status: 409 });
        }

        const share = (body as { share?: unknown } | null)?.share;

        if (pathname !== "/close" || !isShareId(share)) {
            return Response.json({ error: "malformed" }, { status: 400 });
        }

        await shareStub(this.env, share).close();

        return Response.json({ closed: true });
    }
}
