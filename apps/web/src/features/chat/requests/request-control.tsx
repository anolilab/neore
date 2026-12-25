import type { ButtonProps } from "@neore/ui/components/button";
import { Button } from "@neore/ui/components/button";
import { Kbd } from "@neore/ui/components/kbd";
import type { ComponentProps, FC } from "react";
import { createContext, use } from "react";

/**
 * Whether the card these controls sit on listens to keys (`use-request-keys.ts`). A card in the transcript, or on a public page, does
 * not, and says nothing of them.
 */
export const RequestKeysContext = createContext(false);

const LAST_NUMBER = 9;

/**
 * The key that answers a request, on its control. Shown on the card the keys act on alone, and not on a touch screen. Hidden from
 * assistive technology: the control says it with `aria-keyshortcuts`. Drawn by CSS, so it is no part of the control's visible text.
 */
const HINT = "hidden border border-current/40 bg-transparent text-current [[data-request-active]_&]:pointer-fine:inline-flex before:content-[attr(data-key)]";

/** The number of a choice, as a badge before it: 1 to 9, and none past that. */
export const RequestChoiceNumber: FC<{ number: number }> = ({ number }) =>
    number <= LAST_NUMBER ? <Kbd aria-hidden="true" className={`${HINT} size-5 min-w-5 rounded-md`} data-key={number} /> : null;

const KEYS = {
    primary: { attributes: { "data-request-primary": "" }, hint: "↵", key: "Enter" },
    refuse: { attributes: { "data-request-refuse": "" }, hint: "Esc", key: "Escape" },
} as const;

/** A button that answers a request: its main answer (Enter), or its refusal (Escape). */
export const RequestButton: FC<ButtonProps & { answer: keyof typeof KEYS }> = ({ answer, children, ...props }) => {
    const { attributes, hint, key } = KEYS[answer];
    const hasKeys = use(RequestKeysContext);

    return (
        <Button aria-keyshortcuts={hasKeys ? key : undefined} {...attributes} {...props}>
            {children}
            <Kbd aria-hidden="true" className={`${HINT} h-4 min-w-4`} data-key={hint} />
        </Button>
    );
};

const useChoice = (number: number) => {
    const hasKeys = use(RequestKeysContext);

    return { "aria-keyshortcuts": hasKeys && number <= LAST_NUMBER ? String(number) : undefined, "data-request-choice": number };
};

/** A suggested answer as a button, picked with its number. */
export const RequestChoiceButton: FC<ButtonProps & { number: number }> = ({ children, number, ...props }) => (
    <Button {...useChoice(number)} {...props}>
        <RequestChoiceNumber number={number} />
        {children}
    </Button>
);

/** A radio or checkbox of a request, picked with its number. Its badge goes beside its label (`RequestChoiceNumber`), whose text is the choice alone. */
export const RequestChoiceInput: FC<ComponentProps<"input"> & { number: number }> = ({ number, ...props }) => <input {...useChoice(number)} {...props} />;
