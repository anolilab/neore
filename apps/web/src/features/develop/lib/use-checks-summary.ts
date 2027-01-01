import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";

type ChecksAnswer = Pick<Extract<ReturnOf<typeof api.source_control.functions.getPullRequestChecks>, { status: "ok" }>, "checks" | "rollup">;

/** Words where a commit's checks stand, the same way on the Checks tab and on the readiness card. `optional` is the failures the rules do not count. */
export const useChecksSummary = (capabilities: HostCapabilityReportInput) => {
    const { t } = useLingui();
    const knowsRequired = isHostCapabilityAvailable(capabilities, "checks.requiredState");

    return ({ checks, rollup }: ChecksAnswer): { optional: string; summary: string } => {
        const waiting = rollup.waiting.length > 0 ? t`Waiting for ${rollup.waiting.join(", ")}.` : "";
        const withWaiting = (running: string) => [rollup.pending > 0 ? running : "", waiting].filter(Boolean).join(" ");
        const plainSummaries = {
            failing: t({ message: plural(rollup.failing, { one: "# check is failing", other: "# checks are failing" }) }),
            none: "",
            passing: t`All checks passed.`,
            pending: withWaiting(t({ message: plural(rollup.pending, { one: "# check is still running", other: "# checks are still running" }) })),
        };
        const requiredSummaries = {
            failing: t({ message: plural(rollup.failing, { one: "# required check is failing", other: "# required checks are failing" }) }),
            none: "",
            passing: t`All required checks passed.`,
            pending: withWaiting(
                t({ message: plural(rollup.pending, { one: "# required check is still running", other: "# required checks are still running" }) }),
            ),
        };
        const unsureSummaries = {
            failing: t({
                message: plural(rollup.failing, { one: "# required or unknown check is failing", other: "# required or unknown checks are failing" }),
            }),
            none: "",
            passing: t`All required or unknown checks passed.`,
            pending: withWaiting(
                t({
                    message: plural(rollup.pending, {
                        one: "# required or unknown check is still running",
                        other: "# required or unknown checks are still running",
                    }),
                }),
            ),
        };
        let summaries = plainSummaries;

        if (knowsRequired) {
            // A check whose requirement could not be read counts as required, so the wording must not claim it is.
            summaries = checks.some((check) => check.required === null) ? unsureSummaries : requiredSummaries;
        }

        return {
            optional:
                knowsRequired && rollup.optionalFailing > 0
                    ? t({ message: plural(rollup.optionalFailing, { one: "# optional check failed.", other: "# optional checks failed." }) })
                    : "",
            summary: rollup.state === "passing" && !rollup.complete ? t`No failures in the checks shown.` : summaries[rollup.state],
        };
    };
};
