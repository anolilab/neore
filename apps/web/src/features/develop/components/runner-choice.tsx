"use client";

import { useLingui } from "@lingui/react/macro";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { useId } from "react";

import type { HostOffer } from "../lib/guide";
import { offerKey } from "../lib/guide";

/** The choice that is not a computer's; any other value is an offer's key. */
export const CLOUD_RUNNER = "cloud";

/** Where something is done: by us, or by a coding agent on one of the person's computers that offers a checkout of the repository. */
const RunnerChoice = ({
    cloudLabel,
    disabled,
    label,
    offers,
    onChange,
    value,
}: {
    cloudLabel: string;
    disabled: boolean;
    label: string;
    offers: ReadonlyArray<HostOffer>;
    onChange: (value: string) => void;
    value: string;
}) => {
    const { t } = useLingui();
    const id = useId();
    const choices = [
        { key: CLOUD_RUNNER, text: cloudLabel },
        ...offers.map((offer) => {
            return { key: offerKey(offer), text: t`${offer.agentLabel} on ${offer.deviceName}, in ${offer.folderLabel}` };
        }),
    ];

    return (
        <RadioGroup aria-label={label} className="space-y-1" disabled={disabled} onValueChange={(next) => onChange(String(next))} value={value}>
            {choices.map(({ key, text }) => (
                <div className="flex items-center gap-2 text-sm" key={key}>
                    <RadioGroupItem id={`${id}-${key}`} value={key} />
                    <label className="wrap-anywhere" htmlFor={`${id}-${key}`}>
                        {text}
                    </label>
                </div>
            ))}
        </RadioGroup>
    );
};

export default RunnerChoice;
