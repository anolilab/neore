/**
 * Neore's own agent gets its keys on the first line of its standard input, and the desktop masks them like any variable the
 * person set. A fake agent (`testing/fake-agent.mjs`, `FAKE_AGENT_KEYS_ON_STDIN=1`) reads that line and echoes the key on
 * stderr, in a permission request's title and in its reply: none of it may reach the window, a log or a recorded frame
 * unmasked, and the line itself goes nowhere but the agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UNSUPPORTED_ON_WINDOWS } from "./agent-platform";
import type { SessionObserver } from "./host-events";
import { AcpManager } from "./manager";
import type { PermissionGate, PermissionRequest } from "./permission";
import { describePermission, offeredOptions } from "./permission";
import { longestSecret, scrub, spawnAgent } from "./process";
import { Scratch } from "./testing/harness";
import type { SpawnPlan } from "./types";

/** Obviously fake. */
const KEY = "sk-test-planted";
const TOKEN = "tok-test-planted";
const BOTH = { ANTHROPIC_API_KEY: KEY, GATEWAY_TOKEN: TOKEN };

let scratch: Scratch;

beforeEach(() => {
    scratch = new Scratch();
});

afterEach(() => {
    scratch.dispose();
    vi.restoreAllMocks();
});

/** A plan as the core makes it for the first-party agent: the keys are in `secrets`, not in `env`. */
const firstPartyPlan = (secrets: Record<string, string>): SpawnPlan => {
    const plan = scratch.plan({ FAKE_AGENT_KEYS_ON_STDIN: "1" });

    return { ...plan, firstParty: true, secretNames: ["ANTHROPIC_API_KEY", "GATEWAY_TOKEN"], secrets, secretsLine: `${JSON.stringify(secrets)}\n` };
};

describe("what is masked", () => {
    const base = { env: { HOME: "/home/me", OTHER_KEY: "sk-in-the-environment" }, secretNames: ["OTHER_KEY", "ANTHROPIC_API_KEY"] };

    it("reads the environment and the keys that left it, and the longest of them", () => {
        const plan = { ...base, secrets: { ANTHROPIC_API_KEY: KEY } };

        expect(scrub(`a ${KEY} b sk-in-the-environment c /home/me`, plan)).toBe("a *** b *** c /home/me");
        expect(longestSecret(plan)).toBe("sk-in-the-environment".length);
        // Before the keys moved, nothing of them was masked (the value was in neither list).
        expect(scrub(`a ${KEY}`, base)).toBe(`a ${KEY}`);
    });

    it("masks a key in `secrets` even when its name is not among the names the core listed", () => {
        expect(scrub(`x ${TOKEN}`, { ...base, secrets: { GATEWAY_TOKEN: TOKEN } })).toBe("x ***");
    });
});

describe("a key handed over on standard input", () => {
    it("is the first thing the agent reads, once, and it is masked in the stderr tail", async () => {
        const plan = firstPartyPlan(BOTH);
        const child = spawnAgent(plan, "neore");

        try {
            await expect.poll(() => child.stderrTail(), { timeout: 8000 }).toContain("started with");

            // The agent echoed the key it was given; the tail the desktop keeps holds a mask.
            expect(child.stderrTail()).toContain("started with *** ***");
            expect(child.stderrTail()).not.toContain(KEY);
            expect(child.stderrTail()).not.toContain(TOKEN);
            expect(child.scrub(`${KEY} and ${TOKEN}`)).toBe("*** and ***");
            expect(child.secretLength).toBe(Math.max(KEY.length, TOKEN.length));

            // One object, then newline, as the agent's reader takes it, and before any other byte: the log's first entry.
            const [first] = scratch.log();

            expect(first?.keysLine).toBe(JSON.stringify(plan.secrets));
            expect(scratch.log().filter((entry) => entry.keysLine !== undefined)).toHaveLength(1);
        } finally {
            await child.stop();
        }
    });

    it("is written, as an empty object, when the person has no key, and not at all for another agent", async () => {
        const first = spawnAgent(firstPartyPlan({}), "neore");

        try {
            await expect.poll(() => scratch.log().find((entry) => entry.keysLine !== undefined)?.keysLine, { timeout: 8000 }).toBe("{}");
        } finally {
            await first.stop();
        }

        // Another agent's plan has no `secrets`: nothing is written, so the first thing it reads is an ACP frame.
        const other = scratch.plan();

        // A third-party agent never starts on Windows: the refusal stands, and the plan has no keys to write either.
        if (process.platform === "win32") {
            expect(other.secrets).toBeUndefined();
            expect(() => spawnAgent(other, "plain")).toThrow(UNSUPPORTED_ON_WINDOWS);

            return;
        }

        const plain = spawnAgent(other, "plain");

        try {
            expect(other.secrets).toBeUndefined();
            await new Promise<void>((resolve) => {
                // repo-rule-disable-next-line real-delay-in-test -- the agent receives nothing, and only a wait can show that nothing arrives
                setTimeout(resolve, 100);
            });
            expect(scratch.log().filter((entry) => entry.received !== undefined)).toEqual([]);
        } finally {
            await plain.stop();
        }
    });

    it("never reaches the window's permission text, the transcript, what the backend is sent, the frames the agent was sent, or a log", async () => {
        const logged: string[] = [];

        for (const name of ["debug", "error", "info", "log", "warn"] as const) {
            vi.spyOn(console, name).mockImplementation((...parts: unknown[]) => {
                logged.push(parts.map(String).join(" "));
            });
        }

        // What the window is shown for each request, as the real describer makes it (the core's gate takes exactly this).
        const shown: string[] = [];
        const gate: PermissionGate = {
            ask: async (request: PermissionRequest) => {
                shown.push(JSON.stringify(describePermission(request)));

                const allow = offeredOptions(request.params).find((option) => option.kind === "allow_once");

                return allow === undefined ? { outcome: "cancelled" as const } : { optionId: allow.optionId, outcome: "selected" as const };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        };
        // What the observer (the backend's post) is told, as it is told it.
        const told: string[] = [];
        const record =
            (name: string) =>
            (...parts: unknown[]) => {
                told.push(`${name} ${JSON.stringify(parts)}`);
            };
        const observer: SessionObserver = {
            permissionRequested: record("permissionRequested"),
            permissionResolved: record("permissionResolved"),
            sessionEnded: record("sessionEnded"),
            sessionOpened: record("sessionOpened"),
            text: record("text"),
            thought: record("thought"),
            tool: record("tool"),
            turnEnded: record("turnEnded"),
            turnStarted: record("turnStarted"),
        };
        const manager = new AcpManager({
            appVersion: "9.9.9",
            gate,
            hostInfo: () => {
                return { folderId: "folder-1", folderLabel: "project" };
            },
            observer,
            onChange: () => {},
            plan: () => firstPartyPlan(BOTH),
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });
        const id = await manager.startSession("neore", "Neore", scratch.work);

        manager.send(id, "leak");
        await expect.poll(() => manager.snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("end_turn");

        const snapshot = JSON.stringify(manager.snapshot(id));
        const heard = told.filter((entry) => entry.startsWith("text ")).join("");

        // The agent echoed both values in its reply (each split over two chunks) and in the title of its request.
        expect(snapshot).toContain("echoed *** ***");
        expect(shown).toHaveLength(1);
        expect(shown[0]).toContain("Run echo *** ***");
        expect(heard).toContain("***");

        for (const [where, text] of [
            ["the transcript", snapshot],
            ["the permission window", shown.join("\n")],
            ["what the observer was told", told.join("\n")],
            ["what the host sent the agent", JSON.stringify(scratch.log().filter((entry) => entry.received !== undefined))],
            ["a log line", logged.join("\n")],
        ] as const) {
            expect(text, where).not.toContain(KEY);
            expect(text, where).not.toContain(TOKEN);
            // Not even a half: the cut between chunks leaves no readable start of a key.
            expect(text, where).not.toContain(KEY.slice(0, 9));
            expect(text, where).not.toContain(TOKEN.slice(0, 9));
        }

        // The line reached the agent and nothing else is recorded: no frame the host wrote holds it, and the protocol held.
        expect(scratch.log().some((entry) => entry.keysLine === JSON.stringify(BOTH))).toBe(true);
        expect(scratch.violations()).toEqual([]);
        await manager.closeAgent("neore");
    });
});
