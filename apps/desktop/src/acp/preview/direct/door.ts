/**
 * Where the preview window of a page on another computer asks for it: a server on this computer's own address, for that one window. It passes each request on by
 * the best way there is now, directly to the other computer or through the relay, and the page keeps its address when the way changes.
 *
 * Every program and every web page on this computer can reach the port. So a request is answered only with the word the window's own session puts into it
 * (`HEADER`), which no page can read or set, and only under the exact name of this door.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import type { HeaderList } from "@neore/preview-wire/frames";
import { isMethod, isTarget, sendableHeaders } from "@neore/preview-wire/frames";

export const HEADER = "x-neore-door";

/** A way to the shared page. */
export interface Route {
    close: () => void;
    readonly name: "direct" | "relay";
    request: (request: IncomingMessage, response: ServerResponse, headers: HeaderList) => void;
    upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer, headers: HeaderList) => void;
}

/** About the one connection a message came on (RFC 9110, 7.6.1), and what is this door's own business. */
const NOT_PASSED = new Set([
    "connection",
    "content-length",
    "expect",
    HEADER,
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
]);
const NOT_ANSWERED = new Set(["alt-svc", "connection", "keep-alive", "proxy-authenticate", "strict-transport-security", "te", "trailer", "transfer-encoding", "upgrade"]);

const listOf = (raw: string[]): HeaderList => {
    const headers: HeaderList = [];

    for (let index = 0; index < raw.length; index += 2) {
        headers.push([raw[index] ?? "", raw[index + 1] ?? ""]);
    }

    return headers;
};

/** Whether it can be passed on at all. The other computer takes anything else for a broken connection, and would end it for the whole page. */
const isPassable = ({ method, url }: IncomingMessage): boolean => isMethod(method) && isTarget(url);

/** The headers of a request as the page would send them on the share's own address, which is what both ways expect. */
export const passedHeaders = (raw: string[], here: string, there: string): HeaderList =>
    listOf(raw).flatMap(([name, value]): HeaderList => {
        const key = name.toLowerCase();

        if ((key !== "sec-websocket-protocol" && key.startsWith("sec-websocket-")) || NOT_PASSED.has(key)) {
            return [];
        }

        if (key === "origin") {
            return [[name, value === here ? there : value]];
        }

        if (key === "referer") {
            return value.startsWith(`${here}/`) ? [[name, `${there}${value.slice(here.length)}`]] : [];
        }

        return [[name, value]];
    });

const KEPT_COOKIE = /^(?:expires|httponly|max-age|path)(?:=|$)/iu;

/** The headers of an answer as the window gets them: cookies for this address, whatever host and kind of connection they were for. */
export const answeredHeaders = (headers: HeaderList, there: string): Record<string, string[]> => {
    const kept: Record<string, string[]> = Object.create(null) as Record<string, string[]>;

    for (const [name, value] of headers) {
        const key = name.toLowerCase();

        if (NOT_ANSWERED.has(key)) {
            continue;
        }

        let own = value;

        if (key === "set-cookie") {
            const [pair = "", ...attributes] = value.split(";").map((part) => part.trim());

            own = [pair, ...attributes.filter((attribute) => KEPT_COOKIE.test(attribute))].join("; ");
        } else if (key === "location" && value.startsWith(`${there}/`)) {
            own = value.slice(there.length);
        }

        kept[key] = [...(kept[key] ?? []), own];
    }

    return kept;
};

export interface Door {
    close: () => void;
    /** What the window's session puts into each request to this door. */
    header: string;
    origin: string;
}

const isSame = (given: string | undefined, expected: string): boolean => {
    const [a, b] = [Buffer.from(given ?? ""), Buffer.from(expected)];

    return a.length === b.length && timingSafeEqual(a, b);
};

/** Opens a door for one window. `routeOf` answers the way to use now, or undefined when there is none; `there` is the share's own origin. */
export const openDoor = async (routeOf: () => Route | undefined, there: string): Promise<Door> => {
    const header = randomBytes(32).toString("hex");
    const state = { host: "" };
    const isOwn = (request: IncomingMessage): boolean => {
        const { headers } = request;
        const word = headers[HEADER];

        return headers.host === state.host && typeof word === "string" && isSame(word, header);
    };
    const passed = (request: IncomingMessage): HeaderList => sendableHeaders(passedHeaders(request.rawHeaders, `http://${state.host}`, there));
    const server = http.createServer((request, response) => {
        const route = isOwn(request) ? routeOf() : undefined;

        if (route === undefined) {
            const isRefused = !isOwn(request);

            response.writeHead(isRefused ? 403 : 503, { "content-type": "text/plain; charset=utf-8" });
            response.end(isRefused ? "" : "The other computer cannot be reached now. Try again in a moment.");

            return;
        }

        if (!isPassable(request)) {
            response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
            response.end("This address or method cannot be passed on to the other computer.");

            return;
        }

        route.request(request, response, passed(request));
    });

    server.on("upgrade", (request, socket, head) => {
        const route = isOwn(request) ? routeOf() : undefined;

        socket.on("error", () => {});

        if (route === undefined || !isPassable(request)) {
            socket.destroy();
        } else {
            route.upgrade(request, socket, head, passed(request));
        }
    });
    // Its port, and with it the page's address, is any that is free.
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    state.host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;

    return {
        close: () => {
            server.close();
            server.closeAllConnections();
        },
        header,
        origin: `http://${state.host}`,
    };
};
