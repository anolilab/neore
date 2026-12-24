import { describe, expect, it } from "vitest";

import { run } from "./cli";
import { EXIT } from "./client";
import type { Context } from "./commands";

const POLICY = {
    permissionCap: "ask",
    providers: { allowed: ["openrouter"] },
    schemaVersion: 1,
    settings: { memoryEnabled: { locked: true, value: false } },
    telemetry: "off",
};

const invoke = async (argv: string[], options: { answer?: object; file?: string } = {}) => {
    const written = { stderr: "", stdout: "" };
    const requests: string[] = [];
    const writerTo = (stream: "stderr" | "stdout") => {
        return {
            write: (text: string) => {
                written[stream] += text;
            },
        };
    };
    const context = {
        configFile: "/nowhere/config.json",
        fetch: async (url: string) => {
            requests.push(new URL(url).pathname);

            return Response.json(options.answer ?? {});
        },
        io: { env: { NO_COLOR: "1" }, stderr: writerTo("stderr"), stdout: writerTo("stdout") },
        readFile: async () => new TextEncoder().encode(options.file ?? ""),
    } as unknown as Context;
    const code = await run(["policy", ...argv], context);

    return { ...written, code, requests };
};

describe("neore policy check", () => {
    it("says what a valid file decides, with no key and no request", async () => {
        const { code, requests, stdout } = await invoke(["check", "policy.json"], { file: `\u{FEFF}${JSON.stringify(POLICY)}` });

        expect(code).toBe(EXIT.ok);
        expect(requests).toEqual([]);
        expect(stdout).toBe(
            [
                "policy.json is valid.",
                "  telemetry: off for every member",
                "  tool permissions: at most ask",
                "  providers: only openrouter",
                "  memoryEnabled: off, locked",
                "",
            ].join("\n"),
        );
    });

    it.each([
        ["an unknown key", { ...POLICY, telemetri: "off" }, 'unknown key "telemetri"'],
        ["a provider no one has", { providers: { allowed: ["nobody"] }, schemaVersion: 1 }, '"nobody"'],
    ])("exits 1 on %s and names it", async (_name, policy, message) => {
        const { code, stderr, stdout } = await invoke(["check", "policy.json"], { file: JSON.stringify(policy) });

        expect(code).toBe(EXIT.error);
        expect(stdout).toBe("");
        expect(stderr).toContain(message);
    });

    it("prints the verdict as JSON with --json, and still exits 1", async () => {
        const { code, stdout } = await invoke(["check", "policy.json", "--json"], { file: "{" });

        expect(code).toBe(EXIT.error);
        expect(JSON.parse(stdout)).toEqual({ error: "The policy is not valid JSON", ok: false });
    });

    it("asks for the file", async () => {
        const { code } = await invoke(["check"]);

        expect(code).toBe(EXIT.usage);
    });
});

describe("neore policy show", () => {
    const show = async (data: object[]) => await invoke(["show", "--api-key", "nk_1", "--api-url", "https://x"], { answer: { data } });
    const entry = { id: "org-1", name: "Acme", policy: null, readable: true, revision: null, role: "member", updatedAt: null };

    it("shows each organization's policy, one with none and one that cannot be read", async () => {
        const { code, requests, stdout } = await show([
            { ...entry, policy: POLICY, revision: 3, role: "owner", updatedAt: Date.parse("2026-12-24T10:00:00Z") },
            { ...entry, name: "Beta\u{1B}[31m" },
            { ...entry, name: "Gamma", readable: false },
        ]);

        expect(code).toBe(EXIT.ok);
        expect(requests).toEqual(["/api/v1/organizations/policies"]);
        expect(stdout).toContain("Acme (you: owner), revision 3 of 2026-12-24 10:00 UTC\n  telemetry: off for every member\n");
        expect(stdout).toContain("(you: member)\n  no policy\n");
        expect(stdout).toContain("Gamma (you: member)\n  the stored policy cannot be read");
        expect(stdout).not.toContain("\u{1B}");
    });

    it("names a key it does not know instead of leaving it out", async () => {
        const { stdout } = await show([{ ...entry, policy: { future: 1, schemaVersion: 1 }, revision: 1, updatedAt: 1 }]);

        expect(stdout).toContain("  future: set (update the CLI to read it)\n");
        expect(stdout).not.toContain("nothing is locked");
    });

    it("says so when the account is in no organization", async () => {
        const { stdout } = await show([]);

        expect(stdout).toContain("no organization");
    });
});
