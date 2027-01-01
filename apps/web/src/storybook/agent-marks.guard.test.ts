// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const MARK = /"(@lobehub\/icons\/es\/\w+\/components\/Mono)"/gu;

const marksIn = (file: string): string[] =>
    [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(MARK)].map(([, mark]) => mark ?? "").toSorted((a, b) => a.localeCompare(b));

describe("the marks of the coding agents in Storybook", () => {
    // Vite finds one that is not listed only when a story loads it, and reloads: the stories loading at that moment fail, on every pull request.
    it("are all prepared before the stories run", () => {
        const used = marksIn("../features/chat/thread-list/agent-mark.tsx");

        expect(used.length).toBeGreaterThan(0);
        expect(marksIn("../../.storybook/vite.config.ts")).toEqual(used);
    });
});
