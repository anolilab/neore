"use client";

import { useLingui } from "@lingui/react/macro";
import { ImageBrokenIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import useCurrentModel from "@/features/chat/core/hooks/use-current-model";

import { useLocalModelFacts } from "../hooks/use-local-model-facts";
import { useLocalModelTarget } from "../hooks/use-local-model-turn";

/** What of the draft's attachments a local model cannot take, said while they can still be removed. The send refuses the same ones. */
const LocalComposerNotice: FC<{ attachments: ReadonlyArray<{ type: string }> }> = ({ attachments }) => {
    const { t } = useLingui();
    const target = useLocalModelTarget(useCurrentModel());
    const hasImages = attachments.some((attachment) => attachment.type === "image");
    const hasOtherFiles = attachments.some((attachment) => attachment.type !== "image");
    const { vision } = useLocalModelFacts(target, hasImages);

    if (!target || (!hasOtherFiles && !(hasImages && vision === false))) {
        return null;
    }

    const { modelId } = target;

    return (
        <p className="text-attention mx-2 mt-2 flex items-start gap-2 text-xs" role="status">
            <ImageBrokenIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            {hasOtherFiles
                ? t`Local models take text and images only. Remove the other files to send.`
                : t`${modelId} cannot read images. Remove them, or pick a model that can.`}
        </p>
    );
};

export default LocalComposerNotice;
