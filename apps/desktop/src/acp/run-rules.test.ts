import { describe, expect, it, vi } from "vitest";

import { RunRulesOfCore } from "./run-rules";

const GIT = { config: "c", folders: "f", index: "i" };
const RUN = { callId: "call-1", kind: "unattended" as const };

const world = () => {
    const core = {
        unattendedAllowsAsync: vi.fn(async (_sessionId: string, _callId: string, _params: string): Promise<string | null> => null),
        unattendedCounts: vi.fn((_callId: string): string | null => null),
        unattendedGitAsync: vi.fn(async (_sessionId: string, _callId: string | null, _git: unknown) => {}),
        unattendedGitPathAsync: vi.fn(async (_sessionId: string): Promise<string | null> => "/person/bin"),
        unattendedGrantStands: vi.fn((_sessionId: string, _callId: string) => true),
        unattendedRulesEnd: vi.fn((_sessionId: string) => {}),
    };
    const log = vi.fn((_message: string) => {});
    const readGit = vi.fn(async (_folder: string, _gitPath: string): Promise<typeof GIT | undefined> => GIT);

    return { core, log, readGit, rules: new RunRulesOfCore(() => core, log, readGit) };
};

describe("the person's rules for a run", () => {
    it("are there for a run alone: a key's message has none", () => {
        const { rules } = world();

        expect(rules.of("s1", RUN)).toBeDefined();
        expect(rules.of("s1", { callId: "call-1", kind: "api_key" })).toBeUndefined();
    });

    it("ask the core about its own call and session, with the request whole", async () => {
        const { core, rules } = world();
        const run = rules.of("s1", RUN);
        const allowed = { change: { path: "a.txt" }, optionId: "allow-once" };

        await expect(run?.allows({ toolCall: { title: "x" } })).resolves.toBeUndefined();
        core.unattendedAllowsAsync.mockResolvedValue(JSON.stringify(allowed));
        await expect(run?.allows({ toolCall: { title: "x" } })).resolves.toEqual(allowed);
        expect(core.unattendedAllowsAsync).toHaveBeenLastCalledWith("s1", "call-1", '{"toolCall":{"title":"x"}}');

        await run?.prepare("/work");
        expect(core.unattendedGitAsync).toHaveBeenCalledExactlyOnceWith("s1", "call-1", GIT);
        run?.end();
        expect(core.unattendedRulesEnd).toHaveBeenCalledExactlyOnceWith("s1");
    });

    it("leave the request to the person when the core fails, or answers what cannot be read", async () => {
        const { core, log, rules } = world();
        const run = rules.of("s1", RUN);

        core.unattendedAllowsAsync.mockRejectedValueOnce(new Error("gone"));
        await expect(run?.allows({})).resolves.toBeUndefined();
        core.unattendedAllowsAsync.mockResolvedValueOnce("{");
        await expect(run?.allows({})).resolves.toBeUndefined();
        expect(log).toHaveBeenCalledTimes(2);
    });

    it("tell what they allowed by the core's own count, and nothing where there is none", () => {
        const { core, log, rules } = world();
        const run = rules.of("s1", RUN);

        expect(run?.counts()).toBeUndefined();
        core.unattendedCounts.mockReturnValue('{"changed":4,"placesLeft":2,"runLater":1}');
        expect(run?.counts()).toEqual({ changed: 4, placesLeft: 2, runLater: 1 });
        expect(core.unattendedCounts).toHaveBeenLastCalledWith("call-1");
        core.unattendedCounts.mockImplementation(() => {
            throw new Error("gone");
        });
        expect(run?.counts()).toBeUndefined();
        expect(log).toHaveBeenCalledOnce();
    });

    it("stand by the core's word, and not where it gives none", () => {
        const { core, rules } = world();
        const run = rules.of("s1", RUN);

        expect(run?.stands()).toBe(true);
        expect(core.unattendedGrantStands).toHaveBeenCalledExactlyOnceWith("s1", "call-1");
        core.unattendedGrantStands.mockReturnValueOnce(false);
        expect(run?.stands()).toBe(false);
        core.unattendedGrantStands.mockImplementationOnce(() => {
            throw new Error("gone");
        });
        expect(run?.stands()).toBe(false);
    });

    it("read git only where a rule is on, and hand over nothing where it did not say all", async () => {
        const { core, log, readGit, rules } = world();

        core.unattendedGitPathAsync.mockResolvedValueOnce(null);
        await rules.lookAt("s1", null, "/work");
        expect(readGit).not.toHaveBeenCalled();

        readGit.mockResolvedValueOnce(undefined);
        await rules.lookAt("s1", null, "/work");
        expect(core.unattendedGitAsync).not.toHaveBeenCalled();

        await rules.lookAt("s1", null, "/work");
        expect(readGit).toHaveBeenLastCalledWith("/work", "/person/bin");
        expect(core.unattendedGitAsync).toHaveBeenCalledExactlyOnceWith("s1", null, GIT);

        core.unattendedGitAsync.mockRejectedValueOnce(new Error("gone"));
        await expect(rules.lookAt("s1", null, "/work")).resolves.toBeUndefined();
        core.unattendedGitPathAsync.mockRejectedValueOnce(new Error("no core"));
        await expect(rules.lookAt("s1", null, "/work")).resolves.toBeUndefined();
        expect(log).toHaveBeenCalledTimes(2);
    });
});
