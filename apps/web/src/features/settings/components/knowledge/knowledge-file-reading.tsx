"use client";

/**
 * What a knowledge row shows of a file the document reader reads: how far it is, and the owner's Stop and Try again
 * (`backend/lunora/knowledge/extraction-jobs.ts`). Only such a row carries `documentJob` and `ingestProgress`.
 */
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { knowledgeWriteErrorText } from "@/features/knowledge/lib/import-batch-error";
import { useCRPC } from "@/lib/lunora/crpc";

type ListedFile = ReturnOf<typeof api.knowledge.functions.listFiles>[number];

type ReadingFile = Partial<Pick<ListedFile, "ingestProgress">> & Pick<ListedFile, "_id" | "name" | "status">;

export const KnowledgeFileProgress: FC<{ progress: NonNullable<ListedFile["ingestProgress"]> }> = ({ progress }) => {
    const { i18n, t } = useLingui();
    const page = i18n.number(progress.pagesDone);
    const pages = i18n.number(progress.pagesTotal);
    const passages = progress.chunksDone;
    let text: string;

    if (progress.phase === "clearing") {
        text = t`Clearing the previous passages…`;
    } else if (progress.phase === "indexing") {
        text = t({ message: plural(passages, { one: "Indexing — # passage", other: "Indexing — # passages" }) });
    } else if (progress.pagesDone === 0) {
        text = t`Reading…`;
    } else {
        text = progress.pagesTotal > 0 ? t`Reading — page ${page} of ${pages}` : t`Reading — page ${page}`;
    }

    return <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">{text}</p>;
};

/** The step a file is at, which changes far less often than its counts. */
const stepOf = (file: ReadingFile) => {
    if (file.status === "processing") {
        return file.ingestProgress?.phase;
    }

    if (file.status === "failed") {
        return file.ingestProgress?.stopped ? "stopped" : "failed";
    }

    return file.status === "indexed" ? "indexed" : undefined;
};

/**
 * Says a file's new step to a screen reader: never its counts, which change every few seconds, and nothing for the step
 * the row was first drawn in.
 */
export const KnowledgeFileAnnouncement: FC<{ file: ReadingFile }> = ({ file }) => {
    const { t } = useLingui();
    const step = stepOf(file);
    const [seen, setSeen] = useState({ changed: false, step });

    if (seen.step !== step) {
        setSeen({ changed: true, step });
    }

    const { name } = file;
    const words = {
        clearing: t`Clearing the previous passages of ${name}`,
        failed: t`Could not read ${name}`,
        indexed: t`Finished reading ${name}`,
        indexing: t`Indexing ${name}`,
        reading: t`Reading ${name}`,
        stopped: t`Stopped reading ${name}`,
    };

    return (
        <span className="sr-only" role="status">
            {seen.changed && step ? words[step] : ""}
        </span>
    );
};

interface JobActionsProps {
    file: ReadingFile;
    /** Reads the list again. */
    onChanged: () => Promise<unknown>;
}

/** Stop while the file is read or indexed, Try again once it has failed or was stopped. For the owner of a file the reader reads. */
export const KnowledgeFileJobActions: FC<JobActionsProps> = ({ file, onChanged }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const errorText = (error: Error, fallback: string) =>
        knowledgeWriteErrorText(error, {
            fallback,
            quota: t`Your knowledge base is full. Remove files to add more.`,
            rateLimited: t`You are adding documents too quickly. Wait a moment and try again.`,
        });
    const stop = useMutation({
        ...crpc.knowledge.extraction_jobs.stopKnowledgeFile.mutationOptions(),
        onError: (error: Error) => {
            toast.error(errorText(error, t`Failed to stop reading the file`));
        },
        onSuccess: async () => {
            await onChanged();
        },
    });
    const retry = useMutation({
        ...crpc.knowledge.extraction_jobs.retryKnowledgeFile.mutationOptions(),
        onError: (error: Error) => {
            toast.error(errorText(error, t`Failed to try the file again`));
        },
        onSuccess: async () => {
            await onChanged();
        },
    });

    const { name } = file;
    const step = stepOf(file);
    const canStop = step === "reading" || step === "indexing";
    const canRetry = step === "failed" || step === "stopped";

    if (!canStop && !canRetry) {
        return null;
    }

    return (
        <Button
            aria-label={canStop ? t`Stop reading ${name}` : t`Try again: ${name}`}
            className="mt-1.5 data-disabled:opacity-50"
            disabled={stop.isPending || retry.isPending}
            // A keyboard user keeps their place while the call runs.
            focusableWhenDisabled
            onClick={() => (canStop ? stop : retry).mutate({ fileId: file._id })}
            size="sm"
            variant="outline"
        >
            {canStop ? t`Stop` : t`Try again`}
        </Button>
    );
};
