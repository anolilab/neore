/**
 * The note a reply carries when a connector the person signed in to could not be used for it. It rides on the reply row's
 * `providerMetadata.neore.connectorState`, written only by the run that dropped the connector (`chat/connector-state.ts`, an
 * internal mutation): a content part would reach model conversion on a fork. Read without the validators or the database
 * so the browser can read it too.
 *
 * Carries a connector's catalogue name and slug, or the name an own MCP server is saved under, and why it is unusable: never a token, an address
 * or a provider's error text.
 */
import { stripHiddenText } from "@neore/ai/utils";

import { withoutHostCheck } from "../acp/lib/reply-check-read";
import { withoutHostSteps } from "../acp/lib/reply-steps";

/** The PostHog flag the sign-in card (the note, the line to the model, the card above the composer) rolls out behind. The web reads it from the server (`devices/relay-flags.ts`), not from PostHog. */
export const CONNECTOR_SIGN_IN_FLAG = "connector-sign-in-card";

/** The `providerMetadata.neore` key the note is stored under. */
export const CONNECTOR_STATE_KEY = "connectorState";

/** Most connectors one reply names; the rest are left out, the person still sees the first few. */
export const MAX_CONNECTOR_STATES = 10;

/** `signed_out`: the provider refused the sign-in or it expired. `error`: the last attempt to use it failed for another reason. */
export type ConnectorStateKind = "error" | "signed_out";

export interface ConnectorStatePart {
    kind: ConnectorStateKind;
    name: string;
    /** The connector's catalogue slug; for one of the person's own servers (`source`), the name they saved it under. */
    slug: string;
    /** One of the person's own MCP servers. Absent: a catalogue connector. */
    source?: "server";
}

/** One name for a part among others: a server and a connector may share a word. */
export const connectorStateKey = ({ slug, source }: { slug: string; source?: "connector" | "server" }): string => `${source ?? "connector"}:${slug}`;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u{0}-\u{1F}\u{7F}-\u{9F}\u{2028}\u{2029}]/gu;
const MAX_NAME_LENGTH = 80;
/** The longest name an MCP server is saved under (`connectors/mcp-servers.ts`). */
const MAX_SERVER_NAME_LENGTH = 200;

/** A name as it is shown and told to the model: no control or invisible characters (a line break could forge a line of the prompt, a direction mark the text around it), at most 80. */
export const cleanConnectorName = (name: string): string =>
    stripHiddenText(name).text.replaceAll(CONTROL_CHARACTERS, " ").replaceAll(/\s+/gu, " ").trim().slice(0, MAX_NAME_LENGTH);

const isKind = (value: unknown): value is ConnectorStateKind => value === "error" || value === "signed_out";

const isPart = (value: unknown): value is ConnectorStatePart => {
    const part = value as Partial<ConnectorStatePart> | null;

    return (
        typeof part === "object" &&
        part !== null &&
        isKind(part.kind) &&
        typeof part.name === "string" &&
        part.name.length > 0 &&
        typeof part.slug === "string" &&
        part.slug.length > 0 &&
        (part.source === undefined || part.source === "server") &&
        part.slug.length <= (part.source === "server" ? MAX_SERVER_NAME_LENGTH : 64)
    );
};

/** The notes a row carries. The column is opaque JSON, so the shape is checked on the way out too. */
export const readConnectorStates = (providerMetadata: unknown): ConnectorStatePart[] => {
    const stored = (providerMetadata as { neore?: Record<string, unknown> } | null | undefined)?.neore?.[CONNECTOR_STATE_KEY];

    return Array.isArray(stored)
        ? stored
              .filter((part) => isPart(part))
              .slice(0, MAX_CONNECTOR_STATES)
              .map((part) => {
                  return { kind: part.kind, name: cleanConnectorName(part.name), slug: part.slug, ...(part.source && { source: part.source }) };
              })
        : [];
};

/** `providerMetadata` with `parts` stored under `neore`, whatever else it holds kept. */
export const withConnectorStates = (providerMetadata: unknown, parts: ReadonlyArray<ConnectorStatePart>): Record<string, unknown> => {
    const base = typeof providerMetadata === "object" && providerMetadata !== null ? (providerMetadata as Record<string, unknown>) : {};
    const neore = typeof base["neore"] === "object" && base["neore"] !== null ? (base["neore"] as Record<string, unknown>) : {};

    return {
        ...base,
        neore: {
            ...neore,
            [CONNECTOR_STATE_KEY]: parts.slice(0, MAX_CONNECTOR_STATES).map(({ kind, name, slug, source }) => {
                return { kind, name: cleanConnectorName(name), slug, ...(source && { source }) };
            }),
        },
    };
};

/** `providerMetadata` without the note: for the parts of a message (it has its own field) and for a reader who is not the person it is about. */
export const withoutConnectorStates = <T>(providerMetadata: T): T => {
    const neore = (providerMetadata as { neore?: Record<string, unknown> } | null | undefined)?.neore;

    if (typeof neore !== "object" || neore === null || !(CONNECTOR_STATE_KEY in neore)) {
        return providerMetadata;
    }

    const rest = Object.fromEntries(Object.entries(neore).filter(([key]) => key !== CONNECTOR_STATE_KEY));

    return { ...providerMetadata, neore: rest };
};

/**
 * Rows as `viewerId` reads them. Some notes of a reply are for the person it was written for: the connectors to sign in to, what a coding agent's
 * checks were (its commands, `acp/lib/reply-check.ts`) and how many steps its turn took (`acp/lib/reply-steps.ts`). Every other reader gets the row
 * without them; a row that carries none is returned as it is.
 */
export const rowsForViewer = <ROW extends { providerMetadata?: unknown; userId?: string }>(rows: ReadonlyArray<ROW>, viewerId: string | null): ROW[] =>
    rows.map((row) => {
        if (row.userId !== undefined && row.userId === viewerId) {
            return row;
        }

        const providerMetadata = withoutHostSteps(withoutHostCheck(withoutConnectorStates(row.providerMetadata)));

        return providerMetadata === row.providerMetadata ? row : { ...row, providerMetadata };
    });

/**
 * Said once for any number of the person's own servers. It names none: a server's name is text somebody wrote, and the system prompt records no
 * kind for this note, so a turn's saved-login check (`vault/site-login-turn.ts`) would never learn of it. The chat's own cards name them.
 */
const OWN_SERVERS_LINE =
    "An MCP server the person added is signed out or could not be reached, so its tools are not available. Tell the person to sign in to it again; the chat shows them which one.";

/** The fixed lines a run tells the model for what it could not use: one for each connector, by its catalogue name, cleaned, and one for all own servers. */
export const connectorSystemLines = (parts: ReadonlyArray<ConnectorStatePart>): string[] => [
    ...parts
        .filter((part) => part.source !== "server")
        .map((part) =>
            part.kind === "signed_out"
                ? `The connector ${cleanConnectorName(part.name)} is signed out, so its tools are not available. Tell the person to sign in again.`
                : `The connector ${cleanConnectorName(part.name)} could not be reached, so its tools are not available. Tell the person to sign in again if it keeps failing.`,
        ),
    ...(parts.some((part) => part.source === "server") ? [OWN_SERVERS_LINE] : []),
];
