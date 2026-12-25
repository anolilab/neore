/**
 * Sharing an open preview with the person's own other devices: who says yes (the person, in a question of this computer's), what the backend is told, and
 * the connection to the relay while it lasts. A share hangs on its preview: the preview's own guard looks at the server every few seconds, and when it ends,
 * for whatever reason, the share ends with it.
 *
 * The relay's domain is this build's (`NEORE_PREVIEW_DOMAIN`), never an answer's: whatever the backend says, this computer connects to that domain or not at
 * all. Without it nothing here is offered.
 */
import { randomBytes } from "node:crypto";

import { SHARE_MS } from "@neore/preview-wire/limits";
import { isShareId } from "@neore/preview-wire/tickets";
import type { WebSocket } from "ws";

import { isRecord } from "../signed-post";
import type { Tunnel, TunnelTarget } from "./tunnel";
import { ENDED, openTunnel, REPLACED } from "./tunnel";

/** How often the backend is asked whether the share may go on: a stop from another device is heard within this time. */
export const BEAT_MS = 15_000;
/** Beats without an answer after which the share ends: nobody could stop it any more. */
export const MAX_MISSES = 4;

/** Fixed words, as the row and the status line of the window say them. */
export const SHARE_REASON = {
    declined: "you did not allow it",
    ended: "its time was over, or it was stopped on another device",
    locked: "the chat is locked",
    lost: "the connection was lost",
    not_allowed: "this computer may not be used in the chat's project",
    off: "it is not set up on the server",
    previewEnded: "the preview was closed",
    requested: "you stopped it",
    too_many: "two previews are shared already; stop one first",
    unavailable: "the server did not answer; try again",
    unknown_session: "the chat is not known to the server yet; try again after its first message",
    unpaired: "this computer was removed from the account",
} as const;

export type ShareMark =
    /** `connected` is false while the connection to the relay is made or made again. */
    { connected: boolean; state: "shared"; until: number } | { reason: string; state: "unshared" };

export type ShareOutcome = { reason: string; shared: false } | { shared: true };

export interface ShareSubject {
    /** The title of the preview's window says whether others see the page. */
    onShared: (isShared: boolean) => void;
    stillServes: () => Promise<boolean>;
    target: TunnelTarget;
}

export interface ShareDependencies {
    /** Asks the person, in a question the system draws. */
    confirm: (port: number) => Promise<boolean>;
    connect: (url: URL, ticket: string) => WebSocket;
    /** The relay's domain from this build. */
    domain: string;
    log: (message: string) => void;
    now: () => number;
    onChange: () => void;
    /** Posts a signed question about a share (`POST /hosts/preview`). Rejects when there was no answer. */
    post: (claims: Record<string, unknown>) => Promise<{ body: unknown; status: number }>;
    repeat: (run: () => void, ms: number) => () => void;
}

interface Share {
    /** When the connection was made; undefined while there is none. */
    connectedAt?: number;
    misses: number;
    name: string;
    previewId: string;
    stopBeating: () => void;
    subject: ShareSubject;
    tunnel?: Tunnel;
    until: number;
}

interface Begun {
    name: string;
    ticket: string;
    until: number;
}

/** What a ticket looks like. It goes into a header, so nothing else is taken for one. */
const TICKET = /^[\w-]+\.[\w-]+$/u;
const MAX_TICKET = 2048;

const textOf = (body: unknown, key: string): string => {
    const value = isRecord(body) ? body[key] : undefined;

    return typeof value === "string" ? value : "";
};

const ticketOf = (body: unknown): string | undefined => {
    const ticket = textOf(body, "ticket");

    return ticket.length <= MAX_TICKET && TICKET.test(ticket) ? ticket : undefined;
};

export class ShareController {
    private readonly ended = new Map<string, string>();

    private readonly shares = new Map<string, Share>();

    private readonly starting = new Set<string>();

    /** Counts the ends of everything: a share that was only beginning then comes to nothing. */
    private generation = 0;

    public constructor(private readonly dependencies: ShareDependencies) {}

    /** Shares the preview, once the person has said yes. `isOpen` says whether the preview is still there after the waits. */
    public async start(sessionId: string, subject: ShareSubject, isOpen: () => boolean): Promise<ShareOutcome> {
        if (this.shares.has(sessionId)) {
            return { shared: true };
        }

        if (this.starting.has(sessionId)) {
            return { reason: "it is being shared already", shared: false };
        }

        this.starting.add(sessionId);
        this.ended.delete(sessionId);

        const previewId = randomBytes(16).toString("hex");
        const { generation } = this;

        try {
            if (!(await this.dependencies.confirm(subject.target.port))) {
                return { reason: SHARE_REASON.declined, shared: false };
            }

            if (!isOpen()) {
                return { reason: SHARE_REASON.previewEnded, shared: false };
            }

            const begun = await this.begin(sessionId, previewId, subject.target.port);

            if (typeof begun === "string") {
                return { reason: begun, shared: false };
            }

            // Closed while the server answered: it is told that nothing came of it.
            if (generation !== this.generation || !isOpen()) {
                this.tellStopped(sessionId, previewId);

                return { reason: SHARE_REASON.previewEnded, shared: false };
            }

            const share: Share = { misses: 0, name: begun.name, previewId, stopBeating: () => {}, subject, until: begun.until };

            this.shares.set(sessionId, share);
            share.stopBeating = this.dependencies.repeat(() => {
                this.beat(sessionId, share);
            }, BEAT_MS);
            this.connect(sessionId, share, begun.ticket);
            subject.onShared(true);
            this.dependencies.log(`[preview] share session=${sessionId} port=${String(subject.target.port)}`);
            this.dependencies.onChange();

            return { shared: true };
        } finally {
            this.starting.delete(sessionId);
        }
    }

    /** Ends the session's share, if there is one. The page is gone for every other device at once: the connection is closed first. */
    public stop(sessionId: string, reason: string = SHARE_REASON.requested): void {
        const share = this.shares.get(sessionId);

        if (share !== undefined) {
            this.end(sessionId, share, reason);
            this.tellStopped(sessionId, share.previewId);
        }
    }

    public stopAll(reason: string): void {
        this.generation += 1;

        for (const sessionId of this.shares.keys()) {
            this.stop(sessionId, reason);
        }
    }

    public forget(sessionId: string): void {
        this.stop(sessionId, SHARE_REASON.previewEnded);
        this.ended.delete(sessionId);
    }

    public mark(sessionId: string): ShareMark | undefined {
        const share = this.shares.get(sessionId);

        if (share !== undefined) {
            return { connected: share.connectedAt !== undefined, state: "shared", until: share.until };
        }

        const reason = this.ended.get(sessionId);

        return reason === undefined ? undefined : { reason, state: "unshared" };
    }

    /** What the backend answered to the request for a share, or why there is none. */
    private async begin(sessionId: string, previewId: string, port: number): Promise<Begun | string> {
        try {
            const { body, status } = await this.dependencies.post({ op: "share", port, previewId, sessionId });

            if (status !== 200) {
                const error = textOf(body, "error");

                return Object.hasOwn(SHARE_REASON, error) ? SHARE_REASON[error as keyof typeof SHARE_REASON] : SHARE_REASON.unavailable;
            }

            // Only the share's name is taken from the answer, and only if it is one: the host is this build's.
            const name = URL.parse(textOf(body, "origin"))?.hostname.split(".", 1)[0];
            const ticket = ticketOf(body);
            const until = isRecord(body) ? body.until : undefined;

            if (ticket === undefined || typeof until !== "number" || !isShareId(name)) {
                this.tellStopped(sessionId, previewId);

                return SHARE_REASON.unavailable;
            }

            // The computer's own hour, whatever it is told.
            return { name, ticket, until: Math.min(until, this.dependencies.now() + SHARE_MS) };
        } catch {
            // It may have been begun without the answer reaching here.
            this.tellStopped(sessionId, previewId);

            return SHARE_REASON.unavailable;
        }
    }

    private connect(sessionId: string, share: Share, ticket: string): void {
        const { domain, log } = this.dependencies;
        const url = new URL(`wss://tunnel.${domain}/t/${share.name}`);
        const open = (): WebSocket => {
            const socket = this.dependencies.connect(url, ticket);

            socket.on("open", () => {
                // eslint-disable-next-line no-param-reassign -- the share is the controller's own record
                share.connectedAt = this.dependencies.now();
                this.dependencies.onChange();
            });

            return socket;
        };

        try {
            // eslint-disable-next-line no-param-reassign -- as above
            share.tunnel = openTunnel(open, {
                log,
                onOver: (code) => this.disconnected(sessionId, share, code),
                origin: `https://${share.name}.${domain}`,
                stillServes: share.subject.stillServes,
                target: share.subject.target,
            });
        } catch {
            // Not even begun: the next beat asks for another ticket.
            log("[preview] the connection to the relay could not be made");
        }
    }

    /**
     * The connection is over. The share is too when the relay says so. Otherwise a beat brings the ticket for another one: at once for a connection that had
     * lasted, and with the next beat for one that had not, or a relay that takes nobody would be asked without a pause.
     */
    private disconnected(sessionId: string, share: Share, code: number): void {
        if (this.shares.get(sessionId) !== share) {
            return;
        }

        const hadLasted = share.connectedAt !== undefined && this.dependencies.now() - share.connectedAt >= BEAT_MS;

        Object.assign(share, { connectedAt: undefined, tunnel: undefined });

        if (code === ENDED) {
            this.end(sessionId, share, SHARE_REASON.ended);
            this.tellStopped(sessionId, share.previewId);
        } else if (hadLasted && code !== REPLACED) {
            this.beat(sessionId, share);
        }

        this.dependencies.onChange();
    }

    /** Asks whether the share may go on, and for a ticket to connect again when the connection was lost. */
    private async beat(sessionId: string, share: Share): Promise<void> {
        const isCurrent = (): boolean => this.shares.get(sessionId) === share;

        if (!isCurrent()) {
            return;
        }

        if (this.dependencies.now() >= share.until) {
            this.end(sessionId, share, SHARE_REASON.ended);
            this.tellStopped(sessionId, share.previewId);

            return;
        }

        const { previewId } = share;
        const isLost = share.tunnel === undefined;
        let answer: { body: unknown; status: number } | undefined;

        try {
            // An id of its own for each connection: the backend takes it once, so a request somebody recorded connects nobody.
            answer = await this.dependencies.post({ op: isLost ? "connect" : "beat", previewId, sessionId, ...isLost && { connectId: randomBytes(16).toString("hex") } });
        } catch {
            // No answer: counted below.
        }

        if (!isCurrent()) {
            return;
        }

        const goesOn = answer?.status === 200 && isRecord(answer.body) ? answer.body.continue : undefined;

        // 401: this computer was removed from the account, and the share with it.
        if (goesOn === false || answer?.status === 401) {
            this.end(sessionId, share, SHARE_REASON.ended);
        } else {
            this.heard(sessionId, share, goesOn === true ? { ticket: ticketOf(answer?.body) } : undefined);
        }
    }

    /** A beat was answered with a yes, and with a ticket when it asked for one; or it was not answered. */
    private heard(sessionId: string, share: Share, yes: { ticket: string | undefined } | undefined): void {
        const misses = yes === undefined ? share.misses + 1 : 0;

        Object.assign(share, { misses });

        if (misses >= MAX_MISSES) {
            this.end(sessionId, share, SHARE_REASON.lost);
            this.tellStopped(sessionId, share.previewId);
        } else if (yes?.ticket !== undefined && share.tunnel === undefined) {
            // Without a ticket the connection was lost while this beat was on its way: the next one asks for one.
            this.connect(sessionId, share, yes.ticket);
        }
    }

    private end(sessionId: string, share: Share, reason: string): void {
        this.shares.delete(sessionId);
        share.stopBeating();
        share.tunnel?.close();
        share.subject.onShared(false);

        // What the person did themselves needs no explanation.
        if (reason !== SHARE_REASON.requested && reason !== SHARE_REASON.previewEnded) {
            this.ended.set(sessionId, reason);
        }

        this.dependencies.log(`[preview] unshare session=${sessionId} reason=${reason}`);
        this.dependencies.onChange();
    }

    /** Best effort: a share whose stop does not arrive ends at the relay once the computer is gone, and at its hour at the latest. */
    private async tellStopped(sessionId: string, previewId: string): Promise<void> {
        try {
            await this.dependencies.post({ op: "stop", previewId, sessionId });
        } catch {
            this.dependencies.log(`[preview] the server was not told that a share ended session=${sessionId}`);
        }
    }
}
