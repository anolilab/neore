import { Trans, useLingui } from "@lingui/react/macro";
import { requiresPaidPlan } from "@neore/ai/models";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useState } from "react";

import { getModelLabel, ModelPicker } from "@/components/model-picker";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import useModelCombobox from "@/features/chat/model-settings/use-model-combobox";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";

import Answer from "./answer";
import ModelsList from "./models-list";

const ModelsAnswer: FC = () => {
    const { t } = useLingui();
    const models = useFeatureFlaggedModels();
    // Starts on the model the composers show, and a pick here changes it there.
    const { model } = useChatThread();
    const { changeModel } = useModelCombobox({});
    const [picked, setPicked] = useState<string | null>(null);
    const { isAnonymous } = useIsAnonymous();
    const pickedModel = models.find(({ id }) => id === picked);

    const status = (chosen: NonNullable<typeof pickedModel>) => {
        const name = getModelLabel(chosen);

        if (!requiresPaidPlan(chosen)) {
            return t`${name} answers your next chat.`;
        }

        // An own key runs text models only.
        return (chosen.mode ?? "text") === "text"
            ? t`${name} is picked for your next chat. It needs Pro or your own API key.`
            : t`${name} is picked for your next chat. It needs Pro.`;
    };

    return (
        <Answer
            id="models"
            question={t`Which models can I use?`}
            reply={
                <p>
                    <Trans>
                        These and more. Pick one for each chat, and switch when you want a second opinion. The same chat makes images and video too.{" "}
                        <Link className="text-primary-text" to="/models">
                            Read about each model
                        </Link>
                    </Trans>
                </p>
            }
        >
            {/* The app's picker, larger where the names still fit: there it is a panel in a dense tool, here it is the answer. */}
            <div className="surface-raised overflow-hidden rounded-xl max-sm:-mx-(--page-margin) max-sm:rounded-none">
                {models.length === 0 ? (
                    <ModelsList />
                ) : (
                    <div className="lg:[&_[class*='text-[10px]']]:text-xs lg:[&_[class*='text-[11px]']]:text-[0.8125rem] lg:[&_[class*='text-[13px]']]:text-base lg:[&_[class*='text-sm']]:text-base lg:[&_[class*='text-xs']]:text-sm">
                        <ModelPicker
                            defaultTab="all"
                            footer={null}
                            initialModelId={model}
                            isAnonymous={isAnonymous}
                            models={models}
                            onSelect={(modelId: string) => {
                                setPicked(modelId);
                                void changeModel(modelId);
                            }}
                            // With the three rows above it, as high as the list it takes the place of.
                            panelClassName="h-[22rem]"
                            singleOnly
                        />
                    </div>
                )}
            </div>
            <p className="text-muted-foreground mt-4 min-h-6" role="status">
                {pickedModel && status(pickedModel)}
            </p>
        </Answer>
    );
};

export default ModelsAnswer;
