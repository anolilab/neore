"use client";

import { useLingui } from "@lingui/react/macro";
import { clsx } from "clsx";
import type { ComponentProps, FC } from "react";

import { ModelPickerButton } from "@/components/model-picker";
import { findModelById } from "@/components/model-picker/utilities";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";

/** `FormControl` hands its control these; they go to the picker button, the element the field's label and messages are about. */
type FieldControlProps = Pick<ComponentProps<"button">, "aria-describedby" | "aria-invalid" | "id">;

interface PromptModelSelectorProps extends FieldControlProps {
    disabled?: boolean;
    errorMessage?: string;
    onChange: (modelId: string | undefined) => void;
    showError?: boolean;
    value: string | undefined;
}

const PromptModelSelector: FC<PromptModelSelectorProps> = ({ disabled, errorMessage, onChange, showError, value, ...fieldControl }) => {
    const { t } = useLingui();
    const models = useFeatureFlaggedModels();
    const selectedModel = findModelById(models, value);

    const handleSelect = (modelId: string) => {
        onChange(modelId);
    };

    return (
        <div className="space-y-2">
            <ModelPickerButton
                className={clsx(
                    "h-9 w-full",
                    "bg-background/60 dark:bg-sidebar/80",
                    "border-border dark:border-sidebar-border/15",
                    "hover:bg-accent/50 dark:hover:bg-sidebar-accent/30",
                    "hover:border-border dark:hover:border-sidebar-border/50",
                    "text-foreground dark:text-white",
                    "transition-colors",
                    showError && "border-destructive",
                )}
                disabled={disabled}
                model={selectedModel}
                modelId={value}
                onSelect={handleSelect}
                placeholder={t`Select model (optional)`}
                triggerProps={fieldControl}
            />
            {showError && errorMessage && <p className="text-destructive text-xs">{errorMessage}</p>}
        </div>
    );
};

export default PromptModelSelector;
