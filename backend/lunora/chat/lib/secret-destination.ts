/**
 * Where a secret from the composer can be saved: a provider key, or a header on one of the person's MCP servers. The rules a client offers
 * and checks a destination by, shared by the web app and the phone (`@neore/backend/secret-destination`); `chat/composer-secret.ts` judges again.
 */
import {
    asTypedSecret,
    SECRET_HEADER_VALUE_FORBIDDEN_RE,
    SECRET_HEADER_VALUE_MAX,
    SECRET_PROVIDER_KEY_MAX,
    SECRET_PROVIDERS,
} from "../tools/request-secret-constants";

export const MCP_DESTINATION = "mcp";

export interface SecretDestination {
    header: string;
    /** A provider, `MCP_DESTINATION`, one of the caller's own options, or nothing chosen yet. */
    kind: string;
    server: string;
}

export const emptyDestination = (kind = ""): SecretDestination => {
    return { header: "Authorization", kind, server: "" };
};

const isProvider = (kind: string): boolean => (SECRET_PROVIDERS as ReadonlyArray<string>).includes(kind);

/** Whether this destination stores the secret (a caller's own option, such as leaving it out, does not). */
export const savesSecret = ({ kind }: SecretDestination): boolean => kind === MCP_DESTINATION || isProvider(kind);

/** Whether the secret can be stored at all: a private key block has line breaks, which neither a key nor a header takes. */
export const isSavableSecret = (value: string): boolean =>
    value.length <= SECRET_HEADER_VALUE_MAX && !SECRET_HEADER_VALUE_FORBIDDEN_RE.test(asTypedSecret(value));

/** The servers a header can go to. A name two servers share cannot say which one gets the value, so it is not offered. */
export const uniquelyNamed = <SERVER extends { name: string }>(servers: ReadonlyArray<SERVER>): SERVER[] =>
    servers.filter((candidate) => servers.filter((other) => other.name === candidate.name).length === 1);

/** Whether `value` can be stored at `destination`, as the server will judge it. */
export const fitsDestination = (value: string, destination: SecretDestination, servers: ReadonlyArray<{ name: string }>): boolean => {
    const typed = asTypedSecret(value);

    if (typed.length === 0 || SECRET_HEADER_VALUE_FORBIDDEN_RE.test(typed)) {
        return false;
    }

    if (destination.kind !== MCP_DESTINATION) {
        return isProvider(destination.kind) && typed.length <= SECRET_PROVIDER_KEY_MAX;
    }

    return servers.some((candidate) => candidate.name === destination.server) && destination.header.trim() !== "" && typed.length <= SECRET_HEADER_VALUE_MAX;
};

/** Two secrets with the same place key would overwrite each other there. */
export const destinationKey = ({ header, kind, server }: SecretDestination): string =>
    kind === MCP_DESTINATION ? `${kind}:${server}:${header.trim().toLowerCase()}` : kind;
