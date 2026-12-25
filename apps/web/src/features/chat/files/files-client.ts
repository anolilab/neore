/**
 * Asking this computer for the files of an open coding thread: a ticket from the backend, then the desktop shell over its own local channel
 * (`requestHostFiles`). Nothing here goes through a query or mutation cache, a URL, storage or analytics: the ticket is held in memory
 * and lapses on its own, and a path, a name or a byte only passes through to the caller.
 *
 * The only backend call is `issueTicket`, whose argument is the thread's id and whose answer is ids and times. Every failure ends as a
 * {@link FilesBlocked} carrying a fixed state, so no message of the shell or the backend is shown, logged or reported.
 */
import type { Id } from "@neore/backend/dataModel";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import type { NativeHostFilesReply } from "@/lib/native/bridge";
import { requestHostFiles, supportsHostFiles } from "@/lib/native/device-bridge";

import type { FilesBlock, FileView, ListAnswer, SaveAnswer, SearchAnswer, TicketRefusal } from "./files-model";
import { blockOfError, blockOfTicketReason, readList, readSave, readSearch, readView } from "./files-model";

/** A ticket is refreshed a minute before it lapses (it lives five), so a read never starts with one about to expire. */
export const TICKET_REFRESH_MARGIN_MS = 60_000;

export type IssueAnswer = { expiresAt: number; issued: true; payload: string; signature: string } | { issued: false; reason: TicketRefusal };

export type IssueTicket = (threadId: string) => Promise<IssueAnswer>;

export class FilesBlocked extends Error {
    public readonly block: FilesBlock;

    public constructor(block: FilesBlock) {
        super(block);
        this.name = "FilesBlocked";
        this.block = block;
    }
}

interface Held {
    expiresAt: number;
    payload: string;
    signature: string;
}

const held = new Map<string, Held>();
const issuing = new Map<string, Promise<Held>>();

/** Forgets every ticket held, so a test or a story starts with none. */
export const forgetFilesTickets = (): void => {
    held.clear();
    issuing.clear();
};

const issueOnce = async (threadId: string, issue: IssueTicket): Promise<Held> => {
    let answer: IssueAnswer;

    try {
        answer = await issue(threadId);
    } catch {
        // A backend that does not know the procedure yet, or refuses it, is a refusal; the error is not read.
        throw new FilesBlocked("refused");
    }

    if (!answer.issued) {
        throw new FilesBlocked(blockOfTicketReason(answer.reason));
    }

    const ticket = { expiresAt: answer.expiresAt, payload: answer.payload, signature: answer.signature };

    held.set(threadId, ticket);

    return ticket;
};

const ticketFor = async (threadId: string, issue: IssueTicket): Promise<Held> => {
    const current = held.get(threadId);

    if (current !== undefined && current.expiresAt - Date.now() > TICKET_REFRESH_MARGIN_MS) {
        return current;
    }

    // Requests that arrive together share one ticket request.
    let pending = issuing.get(threadId);

    if (pending === undefined) {
        pending = issueOnce(threadId, issue).finally(() => {
            issuing.delete(threadId);
        });
        issuing.set(threadId, pending);
    }

    return await pending;
};

interface FilesQuestion {
    after?: string;
    limit?: number;
    op: "list" | "read" | "save" | "search";
    query?: string;
    rel?: string;
}

const ask = async (threadId: string, issue: IssueTicket, question: FilesQuestion): Promise<NativeHostFilesReply> => {
    if (!supportsHostFiles()) {
        throw new FilesBlocked("not_desktop");
    }

    const ticket = await ticketFor(threadId, issue);
    let reply: NativeHostFilesReply | undefined;

    try {
        reply = await requestHostFiles({ ...question, ticket: { payload: ticket.payload, signature: ticket.signature } });
    } catch (error) {
        const block = blockOfError(error);

        // A ticket belongs to one open session: once the computer turns it down for any reason but the person's no or the rate, the next
        // request asks for a new one, so a session that has started again is not held back by the old ticket.
        if (block !== "declined" && block !== "rate_limited") {
            held.delete(threadId);
        }

        throw new FilesBlocked(block);
    }

    if (reply === undefined) {
        throw new FilesBlocked("not_desktop");
    }

    return reply;
};

export type Attempt<T> = { block: FilesBlock; value?: undefined } | { block?: undefined; value: T };

/** Runs one request and never throws: the answer, or the state the folder is in. Keeps `try`/`catch` out of the components. */
export const attempt = async <T>(run: () => Promise<T>): Promise<Attempt<T>> => {
    try {
        return { value: await run() };
    } catch (error) {
        return { block: error instanceof FilesBlocked ? error.block : "refused" };
    }
};

export interface FilesClient {
    list: (rel: string, after?: string) => Promise<ListAnswer>;
    read: (rel: string) => Promise<FileView>;
    /** Every byte of a file, for a copy the person saves; the view's own read stops at a cap and leaves a binary file's bytes out. */
    save: (rel: string) => Promise<SaveAnswer>;
    search: (query: string) => Promise<SearchAnswer>;
}

export const createFilesClient = (threadId: string, issue: IssueTicket): FilesClient => {
    return {
        list: async (rel, after) => {
            const reply = await ask(threadId, issue, { ...(after !== undefined && { after }), op: "list", rel });

            return readList(reply.meta);
        },
        read: async (rel) => {
            const reply = await ask(threadId, issue, { op: "read", rel });

            return readView(reply.meta, reply.bytes);
        },
        save: async (rel) => {
            const reply = await ask(threadId, issue, { op: "save", rel });

            return readSave(reply.meta, reply.bytes);
        },
        search: async (query) => {
            const reply = await ask(threadId, issue, { op: "search", query });

            return readSearch(reply.meta);
        },
    };
};

/** The client of one thread, issuing its tickets through the backend. Shared by the tab and the viewer: both read the same ticket. */
export const useFilesClient = (threadId: string): FilesClient => {
    const crpc = useCRPC();
    const { mutateAsync } = useMutation(crpc.acp.files.issueTicket.mutationOptions());
    const issue = useCallback<IssueTicket>(async (id) => await mutateAsync({ threadId: id as Id<"threads"> }), [mutateAsync]);

    return useMemo(() => createFilesClient(threadId, issue), [issue, threadId]);
};
