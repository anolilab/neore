/**
 * The note a reply carries when a connector the person signed in to could not be used for it. It rides on the reply row's
 * `providerMetadata.neore.connectorState`, written only by the run that dropped the connector (`chat/connector-state.ts`, an
 * internal mutation): a content part would reach model conversion on a fork. Read without the validators or the database
 * so the browser can read it too.
 *
 * Carries a connector's catalogue name and slug and why it is unusable, never a token, an address or a provider's error text.
 */

/** The PostHog flag the sign-in card (the note, the line to the model, the card above the composer) rolls out behind. */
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
    slug: string;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u{0}-\u{1F}\u{7F}-\u{9F}\u{2028}\u{2029}]/gu;
const MAX_NAME_LENGTH = 80;

/** A name as it is shown and told to the model: no control characters (a line break could forge a line of the prompt), at most 80. */
export const cleanConnectorName = (name: string): string => name.replaceAll(CONTROL_CHARACTERS, " ").replaceAll(/\s+/gu, " ").trim().slice(0, MAX_NAME_LENGTH);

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
        part.slug.length <= 64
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
                  return { kind: part.kind, name: cleanConnectorName(part.name), slug: part.slug };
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
            [CONNECTOR_STATE_KEY]: parts.slice(0, MAX_CONNECTOR_STATES).map(({ kind, name, slug }) => {
                return { kind, name: cleanConnectorName(name), slug };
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
 * Rows as `viewerId` reads them: the note is about the connectors of the person the reply was written for, so every other reader
 * gets the row without it. A row that carries none is returned as it is.
 */
export const rowsForViewer = <ROW extends { providerMetadata?: unknown; userId?: string }>(rows: ReadonlyArray<ROW>, viewerId: string | null): ROW[] =>
    rows.map((row) => {
        if ((row.userId !== undefined && row.userId === viewerId) || readConnectorStates(row.providerMetadata).length === 0) {
            return row;
        }

        return { ...row, providerMetadata: withoutConnectorStates(row.providerMetadata) };
    });

/** The one fixed line a run tells the model for a connector it dropped. The name comes from the catalogue row, cleaned. */
export const connectorSystemLine = (part: ConnectorStatePart): string =>
    part.kind === "signed_out"
        ? `The connector ${cleanConnectorName(part.name)} is signed out, so its tools are not available. Tell the person to sign in again.`
        : `The connector ${cleanConnectorName(part.name)} could not be reached, so its tools are not available. Tell the person to sign in again if it keeps failing.`;
