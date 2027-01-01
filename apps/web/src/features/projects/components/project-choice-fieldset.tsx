"use client";

import { useLingui } from "@lingui/react/macro";
import { PROJECT_TOOL_CHOICE_FULL } from "@neore/backend/projects/tool-choice-rules";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import type { FC, ReactNode } from "react";
import { useId } from "react";
import { toast } from "sonner";

export interface ProjectChoiceItem {
    /** Cannot be ticked, and `note` says why. */
    disabled?: boolean;
    key: string;
    name: ReactNode;
    note?: string;
}

interface ProjectChoiceFieldsetProps {
    /** The keys "only these" starts from. */
    choosable: string[];
    items: ReadonlyArray<ProjectChoiceItem>;
    loadFailed: boolean;
    loading: boolean;
    /** Saves the whole choice: `null` = everything. */
    onChange: (keys: string[] | null) => void;
    onRetry: () => void;
    /** The choice on screen: the one being saved, else the saved one. `null` = none made, everything. */
    shown: string[] | null;
    text: { all: string; description: string; empty: string; later: string; legend: string; title: string };
}

/** The toast for a choice that was not saved: too many projects have one, or anything else. */
export const useChoiceSaveError = (): ((error: unknown) => void) => {
    const { t } = useLingui();

    return (error) => {
        const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

        toast.error(code === PROJECT_TOOL_CHOICE_FULL ? t`Too many projects have a choice. Reset it in one first.` : t`The change was not saved. Try again.`);
    };
};

/** One of a person's own choices for a project (its servers and apps, its skills): everything, or only what they tick. */
const ProjectChoiceFieldset: FC<ProjectChoiceFieldsetProps> = ({ choosable, items, loadFailed, loading, onChange, onRetry, shown, text }) => {
    const { t } = useLingui();
    const baseId = useId();
    const only = shown !== null;

    return (
        <fieldset className="border-border/50 space-y-3 border-t pt-5" disabled={loading}>
            <legend className="sr-only">{text.legend}</legend>
            <div className="space-y-1">
                <p className="text-sm font-medium" id={`${baseId}-title`}>
                    {text.title}
                </p>
                <p className="text-muted-foreground text-xs" id={`${baseId}-description`}>
                    {text.description}
                </p>
            </div>
            {loadFailed && (
                <div className="flex items-center justify-between gap-3" role="alert">
                    <p className="text-destructive text-xs">{t`Your choice for this project could not be loaded.`}</p>
                    <Button onClick={onRetry} size="sm" type="button" variant="outline">
                        {t`Try again`}
                    </Button>
                </div>
            )}
            {!loadFailed && (
                <RadioGroup
                    aria-describedby={`${baseId}-description`}
                    aria-labelledby={`${baseId}-title`}
                    onValueChange={(value: unknown) => {
                        onChange(value === "all" ? null : choosable);
                    }}
                    value={only ? "only" : "all"}
                >
                    <div className="flex items-center gap-2">
                        <RadioGroupItem id={`${baseId}-all`} value="all" />
                        <Label htmlFor={`${baseId}-all`}>{text.all}</Label>
                    </div>
                    <div className="flex items-center gap-2">
                        <RadioGroupItem id={`${baseId}-only`} value="only" />
                        <Label htmlFor={`${baseId}-only`}>{t`Only the ones I tick below`}</Label>
                    </div>
                </RadioGroup>
            )}
            {!loadFailed && only && (
                <div className="space-y-2 pl-6">
                    {items.length === 0 && <p className="text-muted-foreground text-xs">{text.empty}</p>}
                    {items.map((item, index) => {
                        const id = `${baseId}-${String(index)}`;

                        return (
                            <div className="space-y-0.5" key={id}>
                                <div className="flex items-center gap-2">
                                    <Checkbox
                                        aria-describedby={item.note ? `${id}-note` : undefined}
                                        checked={item.disabled !== true && shown.includes(item.key)}
                                        disabled={item.disabled}
                                        id={id}
                                        onCheckedChange={(on: boolean) => {
                                            onChange(on ? [...shown, item.key] : shown.filter((entry) => entry !== item.key));
                                        }}
                                    />
                                    <Label htmlFor={id}>{item.name}</Label>
                                </div>
                                {item.note && (
                                    <p className="text-muted-foreground pl-6 text-xs" id={`${id}-note`}>
                                        {item.note}
                                    </p>
                                )}
                            </div>
                        );
                    })}
                    {items.length > 0 && <p className="text-muted-foreground text-xs">{text.later}</p>}
                </div>
            )}
        </fieldset>
    );
};

export default ProjectChoiceFieldset;
