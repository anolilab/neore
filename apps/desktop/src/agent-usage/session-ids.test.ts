import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { AgentSessionIds } from "./session-ids";

let folder: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "agent-session-ids-"));
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

const idsAs = (deviceId: string | null): AgentSessionIds => new AgentSessionIds(path.join(folder, "ids.json"), () => deviceId);

it("lists the sessions of earlier runs, those from before the pairing too", () => {
    idsAs(null).record("s-1");
    idsAs("dev1").record("s-2");

    expect(idsAs("dev1").list()).toEqual(["s-1", "s-2"]);
});

it("begins anew with another pairing", () => {
    idsAs("dev1").record("s-1");

    expect(idsAs("dev2").list()).toEqual([]);
});

it("keeps nothing that is not an id", () => {
    const ids = idsAs("dev1");

    ids.record("/a/private/folder");
    ids.record("");

    expect(ids.list()).toEqual([]);
});
