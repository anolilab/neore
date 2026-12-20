/**
 * Which listening row of an agent's tree may be opened as a preview, and the address the window connects to. Pure:
 * the rows and the machine's listening sockets are read by the caller, so every rule is tested against fakes.
 *
 * The address is built here, from the row's own address and port, and from nothing a page, an agent or another
 * device supplies. No name is ever resolved.
 */
import type { PortView } from "../ports/ports";
import type { PortListener, PortListeners } from "../ports/process-table";

/** Below this a port is a system service, never a dev server. */
export const MIN_PREVIEW_PORT = 1024;

/**
 * Ports that are never opened even when the agent's tree listens on them: databases and caches, the SSH port, the
 * runtime inspectors (Node 9229, and 9230-9235 for the next ones it picks), the browser remote-debugging port and the
 * Android debug bridge. A page on such a port is a control surface, not an app.
 */
export const DENIED_PORTS: ReadonlySet<number> = new Set([
    22,
    1433,
    1521,
    2222,
    2379,
    3306,
    5037,
    5432,
    5672,
    6379,
    8086,
    9042,
    9200,
    9222,
    9229,
    9230,
    9231,
    9232,
    9233,
    9234,
    9235,
    9300,
    11_211,
    27_017,
]);

export const PREVIEW_REFUSAL = {
    address: "it listens on an address that is not this computer's own loopback or all interfaces",
    agent: "that is the agent's own socket",
    denied: "that port is one of the debug, database or service ports that are never opened",
    port: "only ports from 1024 up are opened for a preview",
    shadowed: "another process also listens on that port and could answer in its place",
    unconfirmed: "that server's own listening socket could not be seen, so it may have stopped",
    unverifiable: "the listening sockets of other users cannot be read here, so a second listener on that port could not be ruled out",
} as const;

/** What the window loads. `host` is what a `Host` header carries; `url` is the one address the window may open. */
export type PreviewTarget =
    | { address: string; host: string; ok: true; origin: string; port: number; url: string }
    | { ok: false; reason: string };

/** A target that may be opened. */
export type OpenablePreview = Extract<PreviewTarget, { ok: true }>;

const WILDCARDS: ReadonlySet<string> = new Set(["0.0.0.0", "*", "::"]);

const OCTET = /^\d{1,3}$/u;

/** `127.x.y.z` in the canonical dotted form `ss` and `lsof` print: four decimal octets, none padded. */
const isLoopbackV4 = (address: string): boolean => {
    const octets = address.split(".");

    return (
        octets.length === 4 &&
        octets[0] === "127" &&
        octets.every((octet) => OCTET.test(octet) && String(Number(octet)) === octet && Number(octet) <= 255)
    );
};

/** The literal the main process dials, or undefined for an address that is not this computer's loopback or all interfaces. */
const dialAddress = (address: string): string | undefined => {
    if (WILDCARDS.has(address)) {
        return "127.0.0.1";
    }

    return address === "::1" || isLoopbackV4(address) ? address : undefined;
};

/**
 * Whether a socket bound to `bound` accepts a connection made to `dial`. A wildcard counts for both families: `lsof`
 * prints one `*` for either, and a `::` socket may be dual-stack. A socket tied to one interface (`127.0.0.1%lo`) still
 * takes loopback connections, so the interface suffix is dropped.
 */
const accepts = (bound: string, dial: string): boolean => {
    const address = bound.split("%", 1)[0] ?? bound;

    if (["*", "::", dial].includes(address)) {
        return true;
    }

    return dial !== "::1" && address === "0.0.0.0";
};

export const previewTarget = (row: PortView, read: PortListeners, siblings: ReadonlyArray<PortView> = [row]): PreviewTarget => {
    const refuse = (reason: string): PreviewTarget => {
        return { ok: false, reason };
    };

    if (row.agent) {
        return refuse(PREVIEW_REFUSAL.agent);
    }

    if (row.port < MIN_PREVIEW_PORT || row.port > 65_535 || !Number.isSafeInteger(row.port)) {
        return refuse(PREVIEW_REFUSAL.port);
    }

    if (DENIED_PORTS.has(row.port)) {
        return refuse(PREVIEW_REFUSAL.denied);
    }

    const address = dialAddress(row.address);

    if (address === undefined) {
        return refuse(PREVIEW_REFUSAL.address);
    }

    if (WILDCARDS.has(row.address) && !read.complete) {
        return refuse(PREVIEW_REFUSAL.unverifiable);
    }

    // The processes below the agent that hold a socket on this port, never the agent itself.
    const tree = new Set(siblings.filter((sibling) => sibling.port === row.port && !sibling.agent).map((sibling) => sibling.pid));
    const taking = read.listeners.filter((socket) => socket.port === row.port && accepts(socket.address, address));
    const isOurs = (socket: PortListener): boolean => socket.pids.includes(row.pid) && socket.pids.every((pid) => tree.has(pid));

    // A socket that would take a connection to the address we dial is acceptable only if this row's own process holds it
    // (with workers that share it). Anything else (a wildcard socket, a second loopback socket, a reuse-port twin, the agent's
    // or a sibling's socket, one whose owner cannot be read) could answer in place of the process the identity check named.
    if (taking.some((socket) => !isOurs(socket))) {
        return refuse(PREVIEW_REFUSAL.shadowed);
    }

    // Nothing in the way is not enough: the process must be seen holding the socket we would dial. The listener can have
    // closed between the process-table read and this one, and an empty read must not pass as "nothing shadows it".
    if (taking.length === 0) {
        return refuse(PREVIEW_REFUSAL.unconfirmed);
    }

    const host = `${address.includes(":") ? `[${address}]` : address}:${String(row.port)}`;

    return { address, host, ok: true, origin: `http://${host}`, port: row.port, url: `http://${host}/` };
};
