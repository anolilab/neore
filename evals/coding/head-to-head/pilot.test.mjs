// Run with `node --test evals/coding/head-to-head/pilot.test.mjs`. The pilot's arithmetic on folders the test makes: no proxy, no model, no key.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";

import { gate, loadPlan, remaining, spentBy } from "./pilot.mjs";

const plan = loadPlan();

describe("pilot.mjs", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "h2h-pilot-test-"));

    after(() => rmSync(folder, { force: true, recursive: true }));

    // A run folder the way run.sh leaves it: the proxy's own log, one line for each request, with the tag of its run and its dollars.
    const writeLog = (root, spentUsd, runs) => {
        mkdirSync(root, { recursive: true });
        writeFileSync(
            path.join(root, "proxy.jsonl"),
            Array.from({ length: runs }, (_, index) => JSON.stringify({ costUsd: spentUsd / runs, tag: `agent__run-${String(index)}` })).join("\n"),
        );
    };
    const invocation = (stage, agent, spentUsd, runs) => writeLog(path.join(folder, stage, agent), spentUsd, runs);

    it("splits the ceiling as the plan says: 10, 18 and 12 dollars of 40", () => {
        assert.deepEqual(
            Object.values(plan.agents).map((agent) => agent.shareUsd),
            [10, 18, 12],
        );
        assert.equal(
            Object.values(plan.agents).reduce((sum, agent) => sum + agent.shareUsd, 0),
            plan.ceilingUsd,
        );
        assert.equal(plan.runsPerAgent * Object.keys(plan.agents).length, 39);
    });

    it("gives each agent its share less what its earlier invocations spent, as the proxy counted it", () => {
        const [first, second] = Object.keys(plan.agents);

        assert.equal(remaining(plan, folder, first), plan.agents[first].shareUsd);
        invocation("stage1", first, 2.5, 3);
        invocation("stage2", first, 3, 5);
        assert.ok(Math.abs(spentBy(folder, first) - 5.5) < 1e-9);
        assert.ok(Math.abs(remaining(plan, folder, first) - (plan.agents[first].shareUsd - 5.5)) < 1e-9);
        assert.equal(remaining(plan, folder, second), plan.agents[second].shareUsd);
        assert.throws(() => remaining(plan, folder, "someone-else"), /not an agent of the pilot plan/u);
    });

    it("never offers a negative share", () => {
        const [, , third] = Object.keys(plan.agents);

        invocation("stage1", third, 99, 3);
        assert.equal(remaining(plan, folder, third), 0);
    });

    it("projects the pilot from stage one and says OVER when an agent or the whole would pass its limit", () => {
        const fresh = path.join(folder, "gate");
        const [first, second, third] = Object.keys(plan.agents);
        const put = (agent, spentUsd, runs) => writeLog(path.join(fresh, "stage1", agent), spentUsd, runs);

        put(first, 2.1, 3);
        put(second, 4, 3);
        put(third, 2.4, 3);

        const fine = gate(plan, fresh);

        assert.equal(fine.ok, true, fine.lines.join("\n"));
        assert.ok(Math.abs(fine.projectedUsd - (2.1 / 3 + 4 / 3 + 2.4 / 3) * 13) < 1e-9);

        put(first, 9, 3);

        const over = gate(plan, fresh);

        assert.equal(over.ok, false);
        assert.match(over.lines.join("\n"), /OVER/u);
    });

    it("treats an invocation folder without a readable proxy log as an error, never as nothing spent", () => {
        const broken = path.join(folder, "broken");
        const agent = Object.keys(plan.agents)[0];

        mkdirSync(path.join(broken, "stage1", agent, "logs"), { recursive: true });
        assert.throws(() => spentBy(broken, agent), /has no proxy.jsonl/u);
    });

    it("refuses a projection when an agent's stage one has no run the proxy saw", () => {
        const empty = path.join(folder, "empty");

        mkdirSync(empty, { recursive: true });
        assert.equal(gate(plan, empty).ok, false);
    });
});
