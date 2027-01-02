"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Progress } from "@neore/ui/components/progress";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import type { LargeKnowledgeUpload } from "@/features/knowledge/stores/large-knowledge-upload-store";

/**
 * The large files being sent, each with how far it is and a Cancel. It also stands in a toast, a live region: the ticking number is
 * hidden from assistive technology, which has it from the bar.
 */
const KnowledgeUploadList: FC<{ className?: string; uploads: ReadonlyArray<LargeKnowledgeUpload> }> = ({ className, uploads }) => {
    const { i18n, t } = useLingui();

    if (uploads.length === 0) {
        return null;
    }

    return (
        <ul className={cn("space-y-2", className)}>
            {uploads.map(({ cancel, id, name, percent }) => (
                <li className="flex items-end gap-2" key={id}>
                    <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex justify-between gap-2 text-xs">
                            <span className="truncate">{name}</span>
                            <span aria-hidden="true" className="text-muted-foreground tabular-nums">
                                {i18n.number(percent / 100, { style: "percent" })}
                            </span>
                        </div>
                        <Progress aria-label={t`Uploading ${name}`} value={percent} />
                    </div>
                    <Button aria-label={t`Cancel upload of ${name}`} onClick={cancel} size="sm" variant="outline">
                        {t`Cancel`}
                    </Button>
                </li>
            ))}
        </ul>
    );
};

export default KnowledgeUploadList;
