/**
 * The permission key of a tool of a server the person added, `mcp:<name>@<address hash>:<tool>`: what a stored choice for it is kept under.
 *
 * An allow ("Always allow", or one for an hour or today) counts only under this key, so it ends when the server's name or address changes.
 * Ask and Off are kept under the server's name alone (`mcp:<name>:<tool>`) and outlive a changed address, since dropping one could let the tool
 * run. An `auto` or a timed allow stored under the name alone does not count: it cannot be shown which address it was given for.
 *
 * The web's tool permissions page bundles this file, so it reads a stored choice by the same rule.
 */
import { sha256Hex } from "../../lib/crypto";

/** Hex characters kept of the SHA-256: 128 bits. */
const ADDRESS_HASH_LENGTH = 32;

const BOUND_KEY_RE = /^(mcp:.*?)@[0-9a-f]{32}(?=:)/su;

/** The server's part of the key. The address goes in as a hash: it can be long, and can hold a credential. */
export const mcpPermissionOwner = async (name: string, url: string): Promise<string> => {
    const address = await sha256Hex(url);

    return `${name}@${address.slice(0, ADDRESS_HASH_LENGTH)}`;
};

/** The key without the address: what Ask and Off are kept under. Any other key is returned as it is. */
export const mcpNameKey = (key: string): string => key.replace(BOUND_KEY_RE, "$1");

/** The mode the person stored for the tool, or `undefined` when they stored none that counts. Ask and Off by name come before an allow. */
export const storedToolMode = <Mode extends string>(stored: Readonly<Record<string, Mode>> | null | undefined, key: string): Mode | undefined => {
    const nameKey = mcpNameKey(key);
    const byName = stored?.[nameKey];

    if (byName === undefined || (byName === "auto" && nameKey.startsWith("mcp:"))) {
        return nameKey === key ? undefined : stored?.[key];
    }

    return byName;
};

/** Whether `key` is that of a server in `saved`, by its name and address. True for every key that is not of an added server. */
export const savedServerKeys = async (saved: ReadonlyArray<{ name: string; url: string }> | undefined): Promise<(key: string) => boolean> => {
    const owners = await Promise.all((saved ?? []).map(async ({ name, url }) => `mcp:${await mcpPermissionOwner(name, url)}:`));

    return (key) => !key.startsWith("mcp:") || owners.some((owner) => key.startsWith(owner));
};
