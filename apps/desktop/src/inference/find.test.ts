/* eslint-disable sonarjs/no-clear-text-protocols, sonarjs/no-hardcoded-ip -- addresses on a private network are what is under test */
import { afterEach, describe, expect, it, vi } from "vitest";

import { askHost, findServers, networksOf } from "./find";
import type { TestServer } from "./testing";
import { routes, startServer } from "./testing";

let server: TestServer | undefined;

afterEach(async () => {
    await server?.close();
    server = undefined;
});

const address = (value: string, overrides = {}) => {
    return { address: value, cidr: null, family: "IPv4" as const, internal: false, mac: "", netmask: "255.255.255.0", ...overrides };
};

describe(networksOf, () => {
    it("names this computer's private networks once, and never a public or internal one", () => {
        expect(
            networksOf({
                en0: [address("192.168.1.7"), address("192.168.1.8")],
                en5: [address("81.2.69.142")],
                lo0: [address("127.0.0.1", { internal: true })],
            }),
        ).toStrictEqual([{ label: "192.168.1.0/24", own: 8, prefix: "192.168.1" }]);
    });
});

describe(findServers, () => {
    it("asks only this computer and the agreed networks, not itself twice, on the usual ports and the lost server's", async () => {
        const ask = vi.fn(async (host: string, port: number) =>
            host === "192.168.1.20" && port === 9000 ? { baseUrl: "http://192.168.1.20:9000/v1", models: ["m"], needsKey: false } : undefined,
        );
        const found = await findServers({ ask, networks: [{ label: "", own: 7, prefix: "192.168.1" }], ports: [9000] });
        const hosts = new Set(ask.mock.calls.map(([host]) => host));

        expect(found.map(({ baseUrl }) => baseUrl)).toStrictEqual(["http://192.168.1.20:9000/v1"]);
        expect(hosts.size).toBe(254);
        expect(hosts.has("192.168.1.7")).toBe(false);
        expect(hosts.has("127.0.0.1")).toBe(true);
        expect(new Set(ask.mock.calls.map(([, port]) => port))).toStrictEqual(new Set([1234, 8000, 8080, 9000, 11_434]));
    });
});

describe(askHost, () => {
    it("takes a model list, names a locked model server, and passes over a web page", async () => {
        server = await startServer(routes({ "/v1/models": { data: [{ id: "m" }] } }));
        await expect(askHost("127.0.0.1", server.port)).resolves.toMatchObject({ models: ["m"], needsKey: false });
        expect(server.requests[0]?.headers.authorization).toBeUndefined();
        await server.close();

        let answer = '{"error":{"message":"key"}}';

        server = await startServer((_request, response) => {
            response.writeHead(401).end(answer);
        });

        const { port } = server;

        // A busy computer can miss the half second a server has to accept: asked again, as a second search would.
        await expect.poll(async () => await askHost("127.0.0.1", port)).toMatchObject({ needsKey: true });
        answer = "<html>Log in";
        await expect(askHost("127.0.0.1", server.port)).resolves.toBeUndefined();
    });
});
