// The arithmetic of the pilot of plan 050, kept out of the shell so it can be tested:
//
//   node pilot.mjs remaining <pilot folder> <agent id>     the agent's share of the ceiling less what its earlier invocations spent, in dollars (stdout)
//   node pilot.mjs gate <pilot folder>                     the first-stage gate: per-agent and total projection of the whole pilot from stage one; exit 1 when it is not under the ceiling
//
// A pilot folder holds one run folder (`run.sh`'s H2H_OUT) per invocation: `<stage>/<agent id>/`. What an invocation spent is the proxy's own total (`proxy.jsonl`, written by
// the proxy), never an agent's report: a run that timed out reports none.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const loadPlan = (file = path.join(here, "pilot.json")) => JSON.parse(readFileSync(file, "utf8"));

/**
 * What one invocation spent and how many runs it made, from its run folder: the sum of the dollars of the proxy's own append-only log (`proxy.jsonl`, which a crash or a rerun cannot
 * overwrite) and the number of run tags in it. A folder with no readable log is an error, never zero: a spend nobody can read is not a spend of nothing.
 */
export const invocation = (folder) => {
    const log = path.join(folder, "proxy.jsonl");

    if (!existsSync(log)) {
        throw new Error(`${folder} has no proxy.jsonl: what that invocation spent cannot be read, and the pilot's budget is not known`);
    }

    const tags = new Set();
    let spentUsd = 0;

    for (const line of readFileSync(log, "utf8").split("\n")) {
        if (line !== "") {
            const entry = JSON.parse(line);

            spentUsd += typeof entry.costUsd === "number" ? entry.costUsd : 0;

            if (typeof entry.tag === "string" && typeof entry.costUsd === "number") {
                tags.add(entry.tag);
            }
        }
    }

    return { runs: tags.size, spentUsd };
};

/** The invocations of one agent in a pilot folder, by stage: `{ stage, spentUsd, runs }`. */
export const invocationsOf = (pilot, agent) =>
    existsSync(pilot)
        ? readdirSync(pilot, { withFileTypes: true })
              .filter((entry) => entry.isDirectory() && existsSync(path.join(pilot, entry.name, agent)))
              .map((entry) => ({ stage: entry.name, ...invocation(path.join(pilot, entry.name, agent)) }))
        : [];

export const spentBy = (pilot, agent) => invocationsOf(pilot, agent).reduce((sum, entry) => sum + entry.spentUsd, 0);

/** The share of the ceiling an agent has left; never negative. */
export const remaining = (plan, pilot, agent) => {
    const share = plan.agents[agent]?.shareUsd;

    if (share === undefined) {
        throw new Error(`${agent} is not an agent of the pilot plan`);
    }

    return Math.max(0, Math.round((share - spentBy(pilot, agent)) * 10_000) / 10_000);
};

/** The weight of a list of tasks: the sum of the weight of each one's track (the first letter of its id). */
export const weightOf = (plan, ids) => ids.reduce((sum, id) => sum + (plan.trackWeights?.[id[0]] ?? 1), 0);

/**
 * The first-stage gate: what stage one cost, scaled to the pilot's runs by the weight of their tracks for each agent, must project under the ceiling in all and under each agent's share.
 * Returns `{ ok, lines, projectedUsd }`.
 */
export const gate = (plan, pilot) => {
    const lines = [];
    let projected = 0;
    let ok = true;

    for (const [agent, settings] of Object.entries(plan.agents)) {
        const stage = invocationsOf(pilot, agent).filter((entry) => entry.stage === "stage1");
        const spent = stage.reduce((sum, entry) => sum + entry.spentUsd, 0);
        const runs = stage.reduce((sum, entry) => sum + entry.runs, 0);

        if (runs === 0) {
            lines.push(`${agent}: stage one made no run the proxy saw: no projection`);
            ok = false;
            continue;
        }

        // Stage one holds one run of each track, and a long session costs many times what a fix does, so what a run costs on average says little about the rest: the pilot's cost is stage one's
        // scaled by the weight of the tracks the whole pilot runs against the weight of the tracks stage one ran (`trackWeights`, from the measured cost of a run of each track).
        const total = (spent * weightOf(plan, [...plan.stage1, ...plan.stage2, ...plan.repeat])) / weightOf(plan, plan.stage1);
        const within = total <= settings.shareUsd;

        projected += total;
        ok &&= within;
        lines.push(
            `${agent}: stage one ${String(runs)} runs, $${spent.toFixed(2)}; the pilot's ${String(plan.runsPerAgent)} runs (weighted by track) project to $${total.toFixed(2)} (share $${String(settings.shareUsd)}${within ? "" : ", OVER"})`,
        );
    }

    ok &&= projected <= plan.ceilingUsd;
    lines.push(
        `projected pilot total $${projected.toFixed(2)} against the ceiling of $${String(plan.ceilingUsd)}${projected <= plan.ceilingUsd ? "" : ": OVER, stop"}`,
    );

    return { lines, ok, projectedUsd: projected };
};

const main = () => {
    const [command, pilot, agent] = process.argv.slice(2);
    const plan = loadPlan();

    if (command === "remaining" && pilot !== undefined && agent !== undefined) {
        process.stdout.write(`${String(remaining(plan, pilot, agent))}\n`);

        return;
    }

    if (command === "gate" && pilot !== undefined) {
        const result = gate(plan, pilot);

        process.stdout.write(`${result.lines.join("\n")}\n`);
        process.exitCode = result.ok ? 0 : 1;

        return;
    }

    throw new Error("usage: pilot.mjs remaining <pilot folder> <agent id> | gate <pilot folder>");
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
