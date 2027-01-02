"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Progress } from "@neore/ui/components/progress";
import type { FC } from "react";

import type { LargeKnowledgeUpload } from "@/features/knowledge/hooks/use-large-knowledge-uploads";

/** The large files being sent, each with how far it is and a Cancel. A progress bar is no live region, so its ticks are not read out. */
const KnowledgeUploadProgress: FC<{ uploads: LargeKnowledgeUpload[] }> = ({ uploads }) => {
    const { i18n, t } = useLingui();

    if (uploads.length === 0) {
        return null;
    }

    return (
        <div className="mt-2 space-y-2">
            <ul className="space-y-2">
                {uploads.map(({ cancel, id, name, percent }) => (
                    <li className="flex items-end gap-2" key={id}>
                        <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex justify-between gap-2 text-xs">
                                <span className="truncate">{name}</span>
                                <span className="text-muted-foreground tabular-nums">{i18n.number(percent / 100, { style: "percent" })}</span>
                            </div>
                            <Progress aria-label={t`Uploading ${name}`} value={percent} />
                        </div>
                        <Button aria-label={t`Cancel upload of ${name}`} onClick={cancel} size="sm" variant="outline">
                            {t`Cancel`}
                        </Button>
                    </li>
                ))}
            </ul>
            <p className="text-muted-foreground text-xs">{t`Stay on this Settings page until the upload finishes. Closing Settings or opening another page cancels it.`}</p>
        </div>
    );
};

export default KnowledgeUploadProgress;
