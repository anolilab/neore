/* eslint-disable sonarjs/no-hardcoded-ip -- made-up addresses in what the two clients print */
import { describe, expect, it, vi } from "vitest";

import { parsePeers, readOverlayPeers } from "./overlay-peers";

const TAILSCALE = JSON.stringify({
    Peer: {
        "nodekey:a": { DNSName: "build.tail1234.ts.net.", HostName: "build", Online: false, TailscaleIPs: ["100.64.0.3", "fd7a:115c:a1e0::3"] },
        "nodekey:b": { DNSName: "", HostName: "zeta", Online: true, TailscaleIPs: ["100.64.0.4"] },
        "nodekey:c": { DNSName: "-oProxyCommand=x", HostName: "evil", Online: true, TailscaleIPs: null },
    },
    Self: { HostName: "me", TailscaleIPs: ["100.64.0.1"] },
});
const NETBIRD = JSON.stringify({
    peers: { details: [{ fqdn: "gpu.netbird.cloud", netbirdIp: "100.90.1.2/16", status: "Connected" }, { status: "Connected" }] },
});

const io = (files: Record<string, string | Error>, platform: NodeJS.Platform = "linux") => {
    return {
        exists: async (file: string) => (Object.hasOwn(files, file)),
        platform,
        run: vi.fn(async (file: string) => {
            const answer = files[file];

            if (answer instanceof Error) {
                throw answer;
            }

            return await (answer ?? "");
        }),
    };
};

describe("the peers of an overlay network", () => {
    it("reads Tailscale's names and addresses, online first, and drops what is no address", () => {
        expect(parsePeers("Tailscale", TAILSCALE)).toEqual([
            { addresses: ["100.64.0.4"], name: "zeta", network: "Tailscale", online: true },
            { addresses: ["build.tail1234.ts.net", "100.64.0.3", "fd7a:115c:a1e0::3"], name: "build", network: "Tailscale", online: false },
        ]);
    });

    it("reads NetBird's, whose addresses carry a prefix length", () => {
        expect(parsePeers("NetBird", NETBIRD)).toEqual([{ addresses: ["gpu.netbird.cloud", "100.90.1.2"], name: "gpu", network: "NetBird", online: true }]);
    });

    it.each(["", "not json", "null", "[]", '{"Peer":[]}', '{"peers":{"details":{}}}'])("lists nobody for %j", (output) => {
        expect(parsePeers("Tailscale", output)).toEqual([]);
        expect(parsePeers("NetBird", output)).toEqual([]);
    });
});

describe("the clients on this computer", () => {
    it("runs only the ones installed at a known path, and survives one that fails", async () => {
        const both = io({ "/usr/bin/netbird": NETBIRD, "/usr/bin/tailscale": new Error("not running") });
        const result = await readOverlayPeers(both);

        expect(result.found).toEqual(["Tailscale", "NetBird"]);
        expect(result.peers.map((peer) => peer.name)).toEqual(["gpu"]);
        expect(both.run.mock.calls).toEqual([
            ["/usr/bin/tailscale", ["status", "--json"]],
            ["/usr/bin/netbird", ["status", "--json"]],
        ]);
    });

    it("runs nothing where there is no client", async () => {
        const none = io({});

        await expect(readOverlayPeers(none)).resolves.toEqual({ found: [], peers: [] });
        expect(none.run).not.toHaveBeenCalled();
    });
});
