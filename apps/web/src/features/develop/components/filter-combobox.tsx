"use client";

import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { Combobox, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxPopup } from "@neore/ui/components/combobox";
import type { ReactNode } from "react";
import { useState } from "react";

/** The offered values, and what was typed when it is a value of its own: the offered list can be cut short. */
export const withTyped = (options: ReadonlyArray<string>, typed: string, accepts: (value: string) => boolean): string[] => {
    const value = typed.trim();
    const isNew = value !== "" && accepts(value) && options.every((option) => option.toLowerCase() !== value.toLowerCase());

    return isNew ? [...options, value] : [...options];
};

/** Finds a value by the words shown for it and by itself: a person whose address is covered is still found by typing it. */
export const useFindsValue = (describe: (value: string) => string): ((value: string, query: string) => boolean) => {
    const { contains } = ComboboxPrimitive.useFilter();

    // `@me` and `@none` are no logins: they are found by their words alone.
    return (value, query) => contains(describe(value), query) || (!value.startsWith("@") && contains(value, query));
};

/** Escape in a closed box empties it by default, which here would drop filters. Whether this change was that, and was stopped. */
export const stopsEscape = (details: { cancel: () => void; reason: string }): boolean => {
    if (details.reason !== "escape-key") {
        return false;
    }

    details.cancel();

    return true;
};

/** One filter with one value: pick it from the list, or type one the list does not hold. */
const FilterCombobox = ({
    accepts,
    className,
    describe = String,
    emptyText,
    keepsValueWhenEmptied = false,
    label,
    onChange,
    onOpen,
    options,
    placeholder = label,
    startAddon,
    value,
}: {
    /** Whether a typed value may be used although the list does not offer it. */
    accepts: (value: string) => boolean;
    className?: string;
    /** The words shown for a value, when they are not the value itself. */
    describe?: (value: string) => string;
    emptyText: string;
    /** Emptying the text is only the start of typing another value: the clear button alone removes this one. */
    keepsValueWhenEmptied?: boolean;
    label: string;
    onChange: (value: string | undefined) => void;
    /** The list was opened: time to read what it offers. */
    onOpen?: () => void;
    options: ReadonlyArray<string>;
    placeholder?: string;
    startAddon?: ReactNode;
    value: string | undefined;
}) => {
    const [typed, setTyped] = useState("");
    const findsValue = useFindsValue(describe);
    // The current value is always listed, so the input can show it before the options are read.
    const known = value === undefined || options.includes(value) ? options : [value, ...options];
    const isShownValue = value !== undefined && typed === describe(value);
    const items = isShownValue ? [...known] : withTyped(known, typed, accepts);

    return (
        <div className={className}>
            <Combobox
                autoHighlight
                filter={findsValue}
                items={items}
                itemToStringLabel={describe}
                // The box keeps a hidden field of its own, which would hold a covered address.
                itemToStringValue={describe}
                onInputValueChange={(next: string, details) => {
                    if (!stopsEscape(details)) {
                        setTyped(next);
                    }
                }}
                onOpenChange={(open: boolean) => {
                    if (open) {
                        onOpen?.();
                    }
                }}
                onValueChange={(next: string | null, details) => {
                    if (stopsEscape(details)) {
                        return;
                    }

                    if (keepsValueWhenEmptied && details.reason === "input-clear") {
                        details.cancel();

                        return;
                    }

                    onChange(next ?? undefined);
                }}
                value={value ?? null}
            >
                <ComboboxInput
                    aria-label={label}
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder={placeholder}
                    showClear={value !== undefined}
                    spellCheck={false}
                    startAddon={startAddon}
                />
                <ComboboxPopup aria-label={label}>
                    <ComboboxEmpty>{emptyText}</ComboboxEmpty>
                    <ComboboxList aria-label={label}>
                        {(item: string) => (
                            <ComboboxItem key={item} value={item}>
                                <span className="truncate">{describe(item)}</span>
                            </ComboboxItem>
                        )}
                    </ComboboxList>
                </ComboboxPopup>
            </Combobox>
        </div>
    );
};

export default FilterCombobox;
