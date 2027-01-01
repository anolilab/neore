"use client";

import {
    Combobox,
    ComboboxChip,
    ComboboxChips,
    ComboboxEmpty,
    ComboboxInput,
    ComboboxItem,
    ComboboxList,
    ComboboxPopup,
    ComboboxValue,
} from "@neore/ui/components/combobox";
import cn from "@neore/ui/utils/cn";
import { useState } from "react";

import { stopsEscape, useFindsValue, withTyped } from "./filter-combobox";
import { LabelDot } from "./issue-parts";

/** Several names, each a chip that can be taken away: picked from the list, or typed when the list does not hold it. */
const ChipsCombobox = ({
    accepts,
    className,
    colors,
    describe = String,
    disabled = false,
    emptyText,
    label,
    onChange,
    onOpen,
    options,
    value,
}: {
    /** Whether a typed name may be used although the list does not offer it. */
    accepts: (value: string) => boolean;
    className?: string;
    /** The colour of each name that has one; left out where names have none. */
    colors?: ReadonlyMap<string, string | null>;
    /** The words shown for a name, when they are not the name itself. */
    describe?: (value: string) => string;
    disabled?: boolean;
    emptyText: string;
    label: string;
    onChange: (value: string[]) => void;
    /** The list was opened: time to read what it offers. */
    onOpen: () => void;
    options: ReadonlyArray<string>;
    value: string[];
}) => {
    const [typed, setTyped] = useState("");
    const findsValue = useFindsValue(describe);
    const known = [...value.filter((name) => !options.includes(name)), ...options];

    return (
        <Combobox
            autoHighlight
            disabled={disabled}
            filter={findsValue}
            items={withTyped(known, typed, accepts)}
            itemToStringLabel={describe}
            itemToStringValue={describe}
            multiple
            onInputValueChange={(next: string, details) => {
                if (!stopsEscape(details)) {
                    setTyped(next);
                }
            }}
            onOpenChange={(open: boolean) => {
                if (open) {
                    onOpen();
                }
            }}
            onValueChange={(next: string[], details) => {
                if (!stopsEscape(details)) {
                    onChange(next);
                }
            }}
            value={value}
        >
            <ComboboxChips className={cn("w-full", className)}>
                <ComboboxValue>
                    {(names: string[]) => (
                        <>
                            {names.map((name) => (
                                <ComboboxChip aria-label={describe(name)} key={name}>
                                    {describe(name)}
                                </ComboboxChip>
                            ))}
                            <ComboboxInput aria-label={label} placeholder={names.length === 0 ? label : undefined} />
                        </>
                    )}
                </ComboboxValue>
            </ComboboxChips>
            <ComboboxPopup aria-label={label}>
                <ComboboxEmpty>{emptyText}</ComboboxEmpty>
                <ComboboxList aria-label={label}>
                    {(item: string) => (
                        <ComboboxItem key={item} value={item}>
                            <span className="flex min-w-0 items-center gap-2">
                                {colors !== undefined && <LabelDot color={colors.get(item) ?? null} />}
                                <span className="truncate">{describe(item)}</span>
                            </span>
                        </ComboboxItem>
                    )}
                </ComboboxList>
            </ComboboxPopup>
        </Combobox>
    );
};

export default ChipsCombobox;
