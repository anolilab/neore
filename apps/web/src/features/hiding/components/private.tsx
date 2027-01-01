"use client";

import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import type { FC, ReactNode } from "react";
import { lazy, Suspense, useEffect, useState } from "react";

import { useHiding } from "../lib/hiding";

export interface PrivateProps {
    /** The value. Drawn as it is, with nothing around it, while hiding is off. */
    children: ReactNode;
    /** Its place inside a button, a link or an option, where a cover cannot be a button of its own: it stays covered. */
    isInert?: boolean;
    /** What is covered ("Email address"), never the value: a screen reader says it. */
    label: string;
}

/** What stands in place of a value until the cover has loaded, and for good if it cannot be loaded. Never the value. */
export const PlainCover: FC = () => <span className="bg-muted-foreground/70 inline-block h-[1em] w-[6em] max-w-full rounded-[0.25em] align-[-0.125em]" />;

/** A field's place until its cover has loaded, in the height the field was left at: a button below must not move under the press that left it. */
const FieldPlace: FC<{ height: number | undefined }> = ({ height }) => (
    <span className="flex h-9 w-full items-center px-3 sm:h-8" style={{ height }}>
        <PlainCover />
    </span>
);

type CoverModule = typeof import("./cover");
type CoverProps = PrivateProps & { leftAt?: number; value?: string };

const load = (name: keyof CoverModule) =>
    lazy<FC<CoverProps>>(async () => {
        try {
            const covers = await import("./cover");

            return { default: covers[name] };
        } catch {
            return { default: PlainCover };
        }
    });

const InlineCover = load("InlineCover");
const BlockCover = load("BlockCover");
const FieldCover = load("FieldCover");

/** A private value in a line of text: an email address, a key, a code, a link. Pressing its cover shows it for a moment. */
export const Private: FC<PrivateProps> = ({ children, isInert, label }) =>
    useHiding() ? (
        <Suspense fallback={<PlainCover />}>
            <InlineCover isInert={isInert} label={label}>
                {children}
            </InlineCover>
        </Suspense>
    ) : (
        children
    );

/** A private block: a picture of a code to scan, a list of codes, a text to paste elsewhere. */
export const PrivateBlock: FC<Omit<PrivateProps, "isInert">> = ({ children, label }) =>
    useHiding() ? (
        <Suspense fallback={<PlainCover />}>
            <BlockCover label={label}>{children}</BlockCover>
        </Suspense>
    ) : (
        children
    );

/**
 * An empty field the server drew stays as it is, with the focus and what is typed in it, until it is left with something in it. `isKept` says so;
 * `leftAt` is the height it had then. Nothing tells which element is the field: it is the one that has the focus and the value.
 */
const useServerField = (isHiding: boolean, value: string) => {
    const isHydrated = useIsHydrated();
    const [isKept, setIsKept] = useState(!isHydrated && value === "");
    const [leftAt, setLeftAt] = useState<number>();

    useEffect(() => {
        if (!isKept || (isHiding && value === "")) {
            return undefined;
        }

        const active = document.activeElement;

        if (!(isHiding && active instanceof HTMLInputElement && active.value === value)) {
            setIsKept(false);

            return undefined;
        }

        const leave = () => {
            setLeftAt((active.closest("[data-slot=input-control]") ?? active).getBoundingClientRect().height || undefined);
            setIsKept(false);
        };

        active.addEventListener("blur", leave, { once: true });

        return () => active.removeEventListener("blur", leave);
    }, [isHiding, isKept, value]);

    return { isKept, leftAt };
};

/**
 * A text field with a private value. While hiding, a filled field is not in the page unless it has the focus: a button stands in its
 * place and brings it back. The form keeps the value all along, so a save never writes a cover.
 */
export const PrivateField: FC<Omit<PrivateProps, "isInert"> & { value: string | null | undefined }> = ({ children, label, value }) => {
    const isHiding = useHiding();
    const { isKept, leftAt } = useServerField(isHiding, value ?? "");

    return isHiding && !isKept ? (
        <Suspense fallback={<FieldPlace height={leftAt} />}>
            <FieldCover label={label} leftAt={leftAt} value={value ?? ""}>
                {children}
            </FieldCover>
        </Suspense>
    ) : (
        children
    );
};
