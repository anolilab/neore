import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), "utf8");

const RETENTION = /RETENTION: Duration = Duration::from_secs\((\d+) \* 24 \* 60 \* 60\)/u;
const WHAT_IS_STORED = /what you wrote.*what the agent said.*tools it called.*what they\s+returned/su;
const A_PASTED_KEY = /pa(?:ste|sted).*is saved as it is/su;
const UNPAIR_CONFIRMATION = /Unpair this computer\?.*saved agent sessions this app opened.*are deleted\. Unpairing from the Neore app on the web deletes none/su;
const FROM_THE_WEB = /From the web.*saved agent sessions.*stay/su;
const FROM_THE_COMPUTER = /From the computer.*saved agent sessions.*deleted/su;

describe("what the window and the docs say about saved sessions", () => {
    it("names the days the core keeps a record for, and what is stored, and what is not removed from it", () => {
        const core = read("../../../../packages/device-core/src/agent_sessions.rs");
        const days = RETENTION.exec(core)?.[1];

        expect(days).toBeDefined();

        // The page's lines break where they fit, not where a sentence does.
        const page = read("window/device.html").replaceAll(/\s+/gu, " ");
        const documentation = read("../../../../docs/agents/device-core.md");

        for (const text of [page, documentation]) {
            expect(text).toContain(`${days ?? ""} days`);
            expect(text).toContain("next starts");
        }

        // What is stored, and that a key the agent does not hold is stored as it is.
        expect(page).toMatch(WHAT_IS_STORED);
        expect(page).toMatch(A_PASTED_KEY);
        expect(page).toContain("never on Neore's servers");
    });

    it("says in the unpair confirmation and in the docs that unpairing here deletes them and unpairing on the web does not", () => {
        const windowCode = read("window/device.ts");
        const devices = read("../../../../docs/devices.mdx");

        expect(windowCode).toMatch(UNPAIR_CONFIRMATION);
        expect(devices).toMatch(FROM_THE_WEB);
        expect(devices).toMatch(FROM_THE_COMPUTER);
    });
});
