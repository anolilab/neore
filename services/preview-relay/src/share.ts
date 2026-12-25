/**
 * One share: the meeting point of a computer and its owner's other devices, one object per share id. It holds who may look, whether the
 * computer is connected and when all of it ends. What it stores is the keys of `Stored` and nothing that was ever on a page.
 */
import type { OpenHead } from "@neore/preview-wire/frames";
import { isMethod, isTarget, RESET, sendableHeaders } from "@neore/preview-wire/frames";
import { IDLE_MS, MAX_REQUEST_BYTES, MAX_REQUESTS_PER_MINUTE, MAX_SHARE_BYTES, MAX_VIEWER_SOCKETS, MAX_VIEWERS, SHARE_MS } from "@neore/preview-wire/limits";
import type { Ticket } from "@neore/preview-wire/tickets";
import { mintViewer, readTicket } from "@neore/preview-wire/tickets";
import { DurableObject } from "cloudflare:workers";

import type { RelayConfig, RelayEnv } from "./env";
import { bearerOf, configOf } from "./env";
import { answerHeaders, isOwnRequest, isServiceWorker, requestHeaders, viewerCookies } from "./headers";
import { badRequest, noAnswer, noGrant, noServiceWorker, notConnected, notFound, notice, refused, tooLarge, tooMany } from "./pages";
import { Places } from "./places";
import { headerValue, Tunnel } from "./tunnel";

/** The relay's own addresses on a share's host. Never sent to the computer. */
const OWN_PATHS = "/__neore/";
/** Answers a viewer that is let in, and counts as a look. */
const HERE = "/__neore/here";

export const START = "/__neore/start";

/** The close codes a computer reads: over for good, or replaced by a newer connection of its own. */
export const CLOSED = { ended: 4001, replaced: 4003 } as const;

export interface ShareRecord {
    device: string;
    /** The hash of the owner's id: the relay has no use for the id itself. */
    owner: string;
    share: string;
    until: number;
}

interface Grant {
    /** Of the viewer's cookie, SHA-256. */
    hash: string;
    usedAt: number;
}

/** Everything that is ever written. */
interface Stored {
    grants: Grant[];
    nonces: Record<string, number>;
    share: ShareRecord;
    /** How much has passed and when it was last looked at, so a restart of the object starts neither again. */
    usage: { bytes: number; seenAt: number };
}

/** How often the usage is written while the share is in use. */
const USAGE_MS = 60_000;

const hashOf = async (value: string): Promise<string> =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export class PreviewShare extends DurableObject<RelayEnv> {
    private readonly config: RelayConfig | undefined;

    private grants: Grant[] = [];

    private lastSeen = Date.now();

    private readonly minute = { count: 0, from: 0 };

    private nonces: Record<string, number> = {};

    private readonly places = new Places();

    /** The sockets of viewers, over every connection the computer had. */
    private readonly sockets = { count: 0 };

    private share: ShareRecord | undefined;

    private tunnel: Tunnel | undefined;

    private bytes = 0;

    private usageStoredAt = 0;

    public constructor(state: DurableObjectState, env: RelayEnv) {
        super(state, env);
        this.config = configOf(env);
        state.blockConcurrencyWhile(async () => {
            const stored = await state.storage.get<unknown>(["grants", "nonces", "share", "usage"] satisfies (keyof Stored)[]);

            this.grants = (stored.get("grants") as Stored["grants"] | undefined) ?? [];
            this.nonces = (stored.get("nonces") as Stored["nonces"] | undefined) ?? {};
            this.share = stored.get("share") as ShareRecord | undefined;

            const usage = stored.get("usage") as Stored["usage"] | undefined;

            this.bytes = usage?.bytes ?? 0;
            this.lastSeen = usage?.seenAt ?? Date.now();
        });
    }

    /** Begins the share, once. Only the backend can call this (`RelayControl`). */
    public async open(record: ShareRecord): Promise<boolean> {
        if (this.share !== undefined) {
            return false;
        }

        const share = { ...record, until: Math.min(record.until, Date.now() + SHARE_MS) };

        this.share = share;
        this.bytes = 0;
        this.see();
        await this.store("share", share);
        await this.schedule();

        return true;
    }

    /** Turns a viewer's ticket into what their browser keeps. Undefined for a ticket that was used, or is not the owner's. */
    public async enter(ticket: Ticket): Promise<string | undefined> {
        const { config, share } = this;

        if (config === undefined || share === undefined || Date.now() >= share.until || ticket.subject !== share.owner || !(await this.redeem(ticket, share))) {
            return undefined;
        }

        const viewer = await mintViewer(config.ticketKey, share.share);
        const hash = await hashOf(viewer);

        // It ended meanwhile: nothing is written any more.
        if (this.share !== share) {
            return undefined;
        }

        const newest = this.grants.toSorted((one, other) => other.usedAt - one.usedAt).slice(0, MAX_VIEWERS - 1);

        this.grants = [{ hash, usedAt: Date.now() }, ...newest];
        this.see();
        await this.store("grants", this.grants);

        return viewer;
    }

    /** Ends the share now: the computer, every viewer and all that was stored. */
    public async close(): Promise<void> {
        this.share = undefined;
        this.grants = [];
        this.nonces = {};
        this.usageStoredAt = 0;
        this.tunnel?.end(CLOSED.ended, "ended");
        this.tunnel = undefined;
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
    }

    public override async alarm(): Promise<void> {
        const now = Date.now();
        const isWatched = this.places.taken > 0 || this.sockets.count > 0;

        if (isWatched) {
            this.see();
        }

        if (this.share === undefined || now >= this.share.until || now >= this.lastSeen + IDLE_MS) {
            await this.close();
        } else {
            await this.schedule();
        }
    }

    public override async fetch(request: Request): Promise<Response> {
        const { config, share } = this;

        if (config === undefined) {
            return notFound();
        }

        const url = new URL(request.url);

        if (url.hostname === `tunnel.${config.domain}`) {
            return await this.acceptTunnel(request, config);
        }

        if (share === undefined || Date.now() >= share.until || url.hostname !== `${share.share}.${config.domain}`) {
            return noGrant(config.site);
        }

        if (!(await this.useGrant(request))) {
            return noGrant(config.site);
        }

        if (!isOwnRequest(request, url.origin)) {
            return refused(config.site);
        }

        if (isServiceWorker(request)) {
            return noServiceWorker(config.site);
        }

        // A desktop app that shows the page straight from the other computer says that somebody looks at it, or the share would end as idle.
        if (url.pathname === HERE) {
            this.see();

            return new Response(null, { headers: { "cache-control": "no-store" }, status: 204 });
        }

        if (url.pathname.startsWith(OWN_PATHS)) {
            return url.pathname === START ? notice(config.site) : notFound();
        }

        return await this.forward(request, url, config);
    }

    /** The computer connects, with a ticket the backend gave it. A new connection of the same computer replaces a dead one. */
    private async acceptTunnel(request: Request, config: RelayConfig): Promise<Response> {
        const { share } = this;
        const refusal = new Response(null, { status: 401 });

        if (share === undefined || Date.now() >= share.until || request.headers.get("upgrade") !== "websocket") {
            return refusal;
        }

        const ticket = await readTicket(config.ticketKey, bearerOf(request), { kind: "tunnel", share: share.share }, Date.now());

        // Again after it was used: the share may have ended while the ticket was read.
        if (ticket === undefined || ticket.subject !== share.device || !(await this.redeem(ticket, share)) || this.share !== share) {
            return refusal;
        }

        const pair = new WebSocketPair();
        const [theirs, ours] = [pair[0], pair[1]];

        ours.accept();
        ours.binaryType = "arraybuffer";
        this.tunnel?.end(CLOSED.replaced, "replaced");

        const tunnel: Tunnel = new Tunnel(
            ours,
            this.sockets,
            (bytes) => this.count(bytes),
            () => {
                if (this.tunnel === tunnel) {
                    this.tunnel = undefined;
                }
            },
        );

        this.tunnel = tunnel;

        return new Response(null, { status: 101, webSocket: theirs });
    }

    private async useGrant(request: Request): Promise<boolean> {
        const hashes = await Promise.all(viewerCookies(request).map(async (cookie) => await hashOf(cookie)));
        const grant = this.grants.find(({ hash }) => hashes.includes(hash));

        if (grant !== undefined) {
            grant.usedAt = Date.now();
        }

        return grant !== undefined;
    }

    private async forward(request: Request, url: URL, config: RelayConfig): Promise<Response> {
        const path = url.pathname + url.search;
        const isSocket = request.headers.get("upgrade")?.toLowerCase() === "websocket";
        const { method } = request;

        if (!isTarget(path) || !isMethod(method)) {
            return badRequest(config.site);
        }

        if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) {
            return tooLarge(config.site);
        }

        const now = Date.now();

        this.see();

        if (now >= this.minute.from + 60_000) {
            this.minute.from = now;
            this.minute.count = 0;
        }

        this.minute.count += 1;

        if (this.minute.count > MAX_REQUESTS_PER_MINUTE || (isSocket && this.sockets.count >= MAX_VIEWER_SOCKETS)) {
            return tooMany(config.site);
        }

        const body = isSocket ? null : (request.body as ReadableStream<Uint8Array> | null);
        const open: OpenHead = {
            body: body !== null,
            headers: sendableHeaders(requestHeaders(request)),
            kind: isSocket ? "ws" : "http",
            method,
            path,
        };

        if (isSocket) {
            return await this.bridge(open, url.host, request.signal, config);
        }

        const leave = await this.places.take();

        if (leave === undefined) {
            return tooMany(config.site);
        }

        // Gone while in line: the computer is not asked for nobody.
        if (this.tunnel === undefined || request.signal.aborted) {
            leave();

            return notConnected(config.site);
        }

        const answer = await this.tunnel.request(open, body, request.signal, leave);

        if ("refused" in answer) {
            return answer.refused === RESET.tooLarge ? tooLarge(config.site) : noAnswer(config.site);
        }

        return new Response(answer.body, {
            // Compressed bytes go on as they came.
            encodeBody: "manual",
            headers: answerHeaders(answer.headers, url.host, config.site),
            status: answer.status,
        });
    }

    private async bridge(open: OpenHead, host: string, signal: AbortSignal, config: RelayConfig): Promise<Response> {
        const bridge = await this.tunnel?.connect(open, signal, () => this.see());

        if (bridge === undefined) {
            return notConnected(config.site);
        }

        if ("refused" in bridge || bridge.socket === undefined) {
            return noAnswer(config.site);
        }

        const headers = answerHeaders([], host, config.site);
        const protocol = headerValue(bridge.headers, "sec-websocket-protocol");

        if (protocol !== undefined) {
            headers.set("sec-websocket-protocol", protocol);
        }

        return new Response(null, { headers, status: 101, webSocket: bridge.socket });
    }

    /** Whether a ticket that was read is used for the first and only time. No wait between the look and the note. */
    private async redeem(ticket: Ticket, share: ShareRecord): Promise<boolean> {
        if (this.share !== share || this.nonces[ticket.nonce] !== undefined) {
            return false;
        }

        const now = Date.now();

        this.nonces = { ...Object.fromEntries(Object.entries(this.nonces).filter(([, expiresAt]) => expiresAt > now)), [ticket.nonce]: ticket.expiresAt };
        await this.store("nonces", this.nonces);

        return true;
    }

    /** Somebody looks at it now. */
    private see(): void {
        const now = Date.now();

        this.lastSeen = now;

        if (now >= this.usageStoredAt + USAGE_MS && this.share !== undefined) {
            this.usageStoredAt = now;
            // Not waited for: the runtime holds what is sent out until it is stored.
            this.ctx.waitUntil(this.store("usage", { bytes: this.bytes, seenAt: now }));
        }
    }

    private count(bytes: number): boolean {
        this.bytes += bytes;

        return this.bytes <= MAX_SHARE_BYTES;
    }

    /** The next look at whether the share is over. */
    private async schedule(): Promise<void> {
        if (this.share !== undefined) {
            await this.ctx.storage.setAlarm(Math.min(this.share.until, this.lastSeen + IDLE_MS));
        }
    }

    private async store<Key extends keyof Stored>(key: Key, value: Stored[Key]): Promise<void> {
        await this.ctx.storage.put(key, value);
    }
}
