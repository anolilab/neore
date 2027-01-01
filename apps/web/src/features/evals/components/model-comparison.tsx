import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Badge } from "@neore/ui/components/badge";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@neore/ui/components/table";
import { LockIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

import { formatCost, formatPercent } from "../lib/evals-format";

("use client");

interface ModelComparisonProps {
    datasetId: Id<"evalDatasets">;
}

/** The newest finished run of each model on a dataset, side by side: totals per model, then every case's outcome. */

/**
 * One header per run. A repeated name gets the smallest "(n)" suffix that no other
 * header already uses, so a user label such as "GPT (1)" cannot collide with it.
 */
const uniqueNames = (bases: string[]): string[] => {
    const taken = new Set(bases);
    const seen = new Set<string>();

    return bases.map((base) => {
        if (!seen.has(base)) {
            seen.add(base);

            return base;
        }

        let suffix = 1;

        while (taken.has(`${base} (${suffix})`)) {
            suffix += 1;
        }

        const name = `${base} (${suffix})`;

        taken.add(name);
        seen.add(name);

        return name;
    });
};

const ModelComparison = ({ datasetId }: ModelComparisonProps) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data, isError, isLoading } = useQuery(
        // A heavy aggregate over runs in progress: not live, so each progress write does not re-run it.
        crpc.evals.functions.compareModels.queryOptions({ datasetId }, { live: false }),
    );

    if (isError) {
        return (
            <p className="text-destructive text-sm" role="alert">
                {t`The comparison could not be loaded.`}
            </p>
        );
    }

    if (isLoading || !data) {
        return (
            <p className="text-muted-foreground text-sm" role="status">
                {t`Loading comparison…`}
            </p>
        );
    }

    if (data.runs.length < 2) {
        return <p className="text-muted-foreground text-sm">{t`Run this dataset against at least two models to compare them.`}</p>;
    }

    // Two runs can share a model; a number keeps their columns apart.
    const names = uniqueNames(data.runs.map((run) => run.label ?? run.target.model ?? run.target.kind));
    const outcome = (result: { passed: boolean | null; status: string | null }) => {
        if (result.status === "error") {
            return t`Error`;
        }

        if (result.passed === null) {
            return "—";
        }

        return result.passed ? t`Pass` : t`Fail`;
    };

    return (
        <div className="space-y-4">
            {data.scanTruncated && (
                <p className="text-muted-foreground text-sm" role="status">
                    {t`Only the newest runs were scanned, so an older model may be missing.`}
                </p>
            )}
            {data.omittedTargets > 0 && (
                <p className="text-muted-foreground text-sm" role="status">
                    {t({ message: plural(data.omittedTargets, { one: "# more target is not shown.", other: "# more targets are not shown." }) })}
                </p>
            )}
            <div className="overflow-x-auto">
                <Table>
                    <TableCaption className="sr-only">{t`Totals per model`}</TableCaption>
                    <TableHeader>
                        <TableRow>
                            <TableHead>{t`Model`}</TableHead>
                            <TableHead className="text-right">{t`Passed`}</TableHead>
                            <TableHead className="text-right">{t`Failed`}</TableHead>
                            <TableHead className="text-right">{t`Errors`}</TableHead>
                            <TableHead className="text-right">{t`Pass rate`}</TableHead>
                            <TableHead className="text-right">{t`Cost`}</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {data.runs.map((run, index) => (
                            <TableRow key={run._id}>
                                <TableHead scope="row">{names[index]}</TableHead>
                                <TableCell className="text-right tabular-nums">{run.summary?.passed ?? 0}</TableCell>
                                <TableCell className="text-right tabular-nums">{(run.summary?.scored ?? 0) - (run.summary?.passed ?? 0)}</TableCell>
                                <TableCell className="text-right tabular-nums">{run.summary?.errored ?? 0}</TableCell>
                                <TableCell className="text-right tabular-nums">{formatPercent(run.summary?.passRate)}</TableCell>
                                <TableCell className="text-right tabular-nums">{formatCost(run.costMicrodollars)}</TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>

            <div className="overflow-x-auto">
                <Table>
                    <TableCaption className="sr-only">{t`Outcome of every case per model`}</TableCaption>
                    <TableHeader>
                        <TableRow>
                            <TableHead>{t`Input`}</TableHead>
                            {data.runs.map((run, index) => (
                                <TableHead className="text-right" key={run._id}>
                                    {names[index]}
                                </TableHead>
                            ))}
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {data.cases.map((entry) => (
                            <TableRow key={entry.caseId}>
                                <TableCell className="max-w-md truncate" title={entry.input}>
                                    {entry.frozen && (
                                        <>
                                            <LockIcon aria-hidden className="mr-1 inline size-3" />
                                            <span className="sr-only">{t`Frozen`}</span>
                                        </>
                                    )}
                                    {entry.input}
                                </TableCell>
                                {entry.results.map((result) => (
                                    <TableCell className="text-right" key={result.runId}>
                                        <Badge variant={result.passed === false || result.status === "error" ? "destructive" : "secondary"}>
                                            {outcome(result)} {result.score === null ? "" : formatPercent(result.score)}
                                        </Badge>
                                    </TableCell>
                                ))}
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>
        </div>
    );
};

export default ModelComparison;
