import { describe, expect, it } from "vitest";

import type { DevelopHost } from "./hosts";
import { hostFor, hostNameOf, hostsOf } from "./hosts";

const host = (address: string | null, connected = true, label = "Host"): DevelopHost => {
    return { address, connected, host: { capabilities: { groups: {} }, label, limits: { commits: 1, files: 1, reviewers: 1 }, requestNoun: "pull request" } };
};

const CONNECTOR = host(null);
const ROOT = host("git.example.com");
const MOUNTED = host("git.example.com/git");
const HOSTS = [CONNECTOR, ROOT, MOUNTED];

describe("the host a page is about", () => {
    it.each([
        ["octo/hello", undefined, CONNECTOR],
        // The repository decides, whatever host was picked for the lists.
        ["octo/hello", "git.example.com", CONNECTOR],
        ["git.example.com/group/hello", undefined, ROOT],
        ["git.example.com/git/group/hello", undefined, MOUNTED],
        [undefined, "git.example.com/git", MOUNTED],
        [undefined, undefined, CONNECTOR],
    ])("for %s, with %s picked", (repo, picked, expected) => {
        expect(hostFor(HOSTS, repo, picked)).toBe(expected);
    });

    it("is none for a repository on a server that is not connected: no other host is asked for it", () => {
        expect(hostFor(HOSTS, "gone.example.com/group/hello", undefined)).toBeUndefined();
        expect(hostFor(HOSTS, undefined, "gone.example.com")).toBeUndefined();
    });

    it("is the first connected one while the connector's host is not", () => {
        const waiting = host(null, false);

        expect(hostFor([waiting, ROOT], undefined, undefined)).toBe(ROOT);
        expect(hostFor([waiting], undefined, undefined)).toBe(waiting);
    });

    it("reads an answer from before there were several hosts", () => {
        expect(hostsOf({ connected: true, host: CONNECTOR.host })).toEqual([CONNECTOR]);
    });

    it("names a server with its address, since two can run the same thing", () => {
        expect(hostNameOf(host("git.example.com", true, "Forge"))).toBe("Forge · git.example.com");
        expect(hostNameOf(host(null, true, "Hub"))).toBe("Hub");
    });
});
