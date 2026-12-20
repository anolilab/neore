/**
 * The rows of an MCP import, judged on the page before anything is sent. The computer already vetted each address; the page
 * does not trust that, and the backend does not trust the page: all three use the one address table
 * (`auth/lib/mcp-import-address.ts`). A row that is not a public `https` address without a possible key never enters a request.
 */
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { classifyImportUrl, cleanImportName, comparableUrl, importNameKey, isReservedImportName } from "@neore/backend/auth/mcp-import-address";

import type { NativeImportedMcpServer } from "@/lib/native/bridge";

/** The most servers one request holds (`MAX_IMPORT_SERVERS` in `backend/lunora/auth/mcp-import.ts`, which refuses a longer list whole). */
export const MAX_IMPORT_PER_REQUEST = 25;

/** What the backend answers for one entry, in the order sent. */
export type ImportResult = ReturnOf<typeof api.auth.mcp_import.importMcpServers>["results"][number];

export type ImportCode = NonNullable<ImportResult["code"]>;

/** What the page says of a row before anything is sent: the backend's refusals, minus a full list (which only the saved total knows), and the two other outcomes. */
export type RowVerdict = Exclude<ImportCode, "list_full"> | "already_added" | "over_limit" | "ready";

export interface ReviewedRow {
    name: string;
    protocol: "http" | "sse";
    /** The address to show: only for a row whose address is public, or private but plainly so. Never for one that may hold a key. */
    shownUrl: string | undefined;
    /** The normalised address a `ready` row is sent with. */
    url: string;
    verdict: RowVerdict;
}

export interface SentServer {
    name: string;
    protocol: "http" | "sse";
    url: string;
}

export interface ImportOutcome {
    code: ImportCode | undefined;
    name: string;
    status: ImportResult["status"];
}

/**
 * Judges the rows the computer sent, in the backend's own order (name, address, already added, name taken), against the
 * servers saved already and the rows above each one.
 */
export const reviewRows = (received: ReadonlyArray<NativeImportedMcpServer>, saved: ReadonlyArray<{ name: string; url: string }>): ReviewedRow[] => {
    const names = new Set(saved.map((server) => importNameKey(server.name)));
    const addresses = new Set(saved.map((server) => comparableUrl(server.url)));
    let ready = 0;

    return received.map((server): ReviewedRow => {
        const name = cleanImportName(server.name);
        const refuse = (verdict: RowVerdict): ReviewedRow => {
            // Only a private address is shown as sent: it is plainly so, and holds no key (the checks run in that order).
            return { name, protocol: server.protocol, shownUrl: verdict === "needs_computer" ? server.url : undefined, url: "", verdict };
        };

        if (name === "") {
            return refuse("invalid_name");
        }

        if (isReservedImportName(name)) {
            return refuse("reserved_name");
        }

        const address = classifyImportUrl(server.url);

        if (!address.ok) {
            return refuse(address.code);
        }

        const comparable = comparableUrl(address.url);

        if (addresses.has(comparable)) {
            return { name, protocol: server.protocol, shownUrl: address.url, url: address.url, verdict: "already_added" };
        }

        if (names.has(importNameKey(name))) {
            return { name, protocol: server.protocol, shownUrl: address.url, url: address.url, verdict: "name_taken" };
        }

        // Past one request's worth the rows wait: they are not added now, and the review says so rather than promising them.
        if (ready >= MAX_IMPORT_PER_REQUEST) {
            return { name, protocol: server.protocol, shownUrl: address.url, url: address.url, verdict: "over_limit" };
        }

        ready += 1;
        names.add(importNameKey(name));
        addresses.add(comparable);

        return { name, protocol: server.protocol, shownUrl: address.url, url: address.url, verdict: "ready" };
    });
};

/** The rows a request carries: ready ones only, each as exactly a name, a protocol and an address. */
export const rowsToSend = (rows: ReadonlyArray<ReviewedRow>): ReviewedRow[] => rows.filter((row) => row.verdict === "ready");

export const toRequestBody = (rows: ReadonlyArray<ReviewedRow>): SentServer[] =>
    rows.map(({ name, protocol, url }) => {
        return { name, protocol, url };
    });

/**
 * Pairs the backend's answers with the rows sent, by position (an answer names no server). `undefined` when the counts differ:
 * nothing is then said about any row.
 */
export const pairOutcomes = (sent: ReadonlyArray<ReviewedRow>, results: ReadonlyArray<ImportResult>): ImportOutcome[] | undefined => {
    if (results.length !== sent.length) {
        return undefined;
    }

    return sent.map((row, index) => {
        return { code: results[index]?.code, name: row.name, status: results[index]?.status ?? "refused" };
    });
};
