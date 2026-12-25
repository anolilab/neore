/** The escape sequence our browser script writes (`open-page.ts`), and what counts as a page of the web. Shared by the main process and the window's page. */

/** A number no terminal program uses for anything else: `ESC ] 7733 ; open ; <address> BEL`. */
export const OSC_OPEN_PAGE = 7733;
/** What `TERM_PROGRAM` says in our terminals, so the script knows that the sequence will be understood. */
export const TERMINAL_PROGRAM = "Neore";

const MAX_ADDRESS = 2048;
const PREFIX = "open;";

const hasLogin = ({ password, username }: URL): boolean => `${username}${password}` !== "";

/** A page of the web and nothing else: no other scheme, and no name or password in front of the host, which could pass for one. */
export const parsePageAddress = (text: unknown): URL | undefined => {
    if (typeof text !== "string" || text.length > MAX_ADDRESS) {
        return undefined;
    }

    const url = URL.parse(text);

    return url !== null && (url.protocol === "http:" || url.protocol === "https:") && !hasLogin(url) && url.hostname !== "" ? url : undefined;
};

/** The page a sequence asks for (everything after `7733;`), or undefined for anything else. */
export const parsePageRequest = (data: string): URL | undefined => (data.startsWith(PREFIX) ? parsePageAddress(data.slice(PREFIX.length)) : undefined);

const OWN_ADDRESSES: ReadonlySet<string> = new Set(["0.0.0.0", "[::1]", "[::]"]);
/** An IPv4 address of this computer as an IPv6 one (`::ffff:127.0.0.1`), as the parser writes it. */
const LOOPBACK_MAPPED = /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/u;
const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/u;

/** Whether an address names the computer it is used on: in a shell on a server that is the server. */
export const isOwnComputer = ({ hostname }: URL): boolean => {
    // `localhost.` is the same name, written to its end.
    const name = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;

    return OWN_ADDRESSES.has(name) || name === "localhost" || name.endsWith(".localhost") || LOOPBACK_V4.test(name) || LOOPBACK_MAPPED.test(name);
};

/** The port a page is on, also when its address leaves it out. */
export const pagePort = ({ port, protocol }: URL): number => {
    if (port !== "") {
        return Number(port);
    }

    return protocol === "https:" ? 443 : 80;
};
