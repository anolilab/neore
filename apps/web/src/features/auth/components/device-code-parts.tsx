import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import type { ChangeEvent, FormEvent, Ref } from "react";
import { useRef, useState } from "react";

import { Private } from "@/features/hiding/components/private";

import { AUTH_FORM, AUTH_TITLE } from "./auth/auth-styles";

const MAX_CODE_LENGTH = 16;

/**
 * The server ignores case, spaces and dashes; so does the form. A pasted approval link
 * (`.../auth/device?user_code=ABCD-EFGH`) is reduced to its code first, and only then cut to a sane length.
 */
export const normalizeCode = (value: string): string => {
    const text = value.trim();
    const fromLink = URL.canParse(text) ? new URL(text).searchParams.get("user_code") : null;

    return (fromLink ?? text)
        .replaceAll(/[^a-z0-9]/giu, "")
        .toUpperCase()
        .slice(0, MAX_CODE_LENGTH);
};

/**
 * The code field of the CLI approval page: required (so Continue stays usable and native validation names the
 * field) and described by the instruction that says what to type and where it comes from.
 */
export const DeviceCodeField = ({
    inputRef,
    isInvalid = false,
    onChange,
    value,
}: {
    inputRef?: Ref<HTMLInputElement>;
    isInvalid?: boolean;
    onChange: (value: string) => void;
    value: string;
}) => {
    const { t } = useLingui();

    return (
        <div className="flex flex-col gap-2">
            <p className="text-muted-foreground text-base" id="device-code-hint">
                {t`Enter the code that \`neore login --device\` or \`neore-host pair\` shows in your terminal, then choose Continue.`}
            </p>
            <Label className={AUTH_FORM.label} htmlFor="device-code">{t`Code`}</Label>
            <Input
                aria-describedby={isInvalid ? "device-code-hint device-code-error" : "device-code-hint"}
                aria-invalid={isInvalid}
                autoCapitalize="characters"
                autoComplete="off"
                autoCorrect="off"
                className={AUTH_FORM.input}
                id="device-code"
                onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value)}
                ref={inputRef}
                required
                spellCheck={false}
                value={value}
            />
        </div>
    );
};

/**
 * What the person is asked to check before approving: the computer and the code, in a named list the screen
 * reader reads out, described by the instruction to compare the code with the one in the terminal.
 */
export const DeviceCodeDetails = ({ code, hostname }: { code: string; hostname: string | undefined }) => {
    const { t } = useLingui();

    return (
        <>
            <div aria-describedby="device-code-check" aria-label={t`Sign-in request`} role="group">
                <dl className="surface-well flex flex-col gap-1 rounded-lg p-3 text-base">
                    <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">{t`Computer`}</dt>
                        <dd className="font-medium break-all">{hostname === undefined ? t`unknown` : <Private label={t`Computer`}>{hostname}</Private>}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">{t`Code`}</dt>
                        <dd className="font-mono font-medium">
                            <Private label={t`Code`}>{code}</Private>
                        </dd>
                    </div>
                </dl>
            </div>
            <p className="text-muted-foreground text-base" id="device-code-check">
                {t`Only continue if you started this just now by running \`neore login --device\`, and the code above matches the one in your terminal.`}
            </p>
        </>
    );
};

/**
 * What the person is asked to check before pairing a machine: its name, system and where it keeps its secret (all
 * untrusted text from the machine) and the code, with the instruction to compare the code with the terminal's.
 */
export const MachineCodeDetails = ({
    code,
    hostname,
    platform,
    storage,
}: {
    code: string;
    hostname: string | undefined;
    platform: string | undefined;
    storage: string | undefined;
}) => {
    const { t } = useLingui();
    // Only the two values the backend issues are named; anything else is not guessed at.
    let storageText = t`unknown`;

    if (storage === "keychain") {
        storageText = t`The operating system keychain`;
    } else if (storage === "file") {
        storageText = t`A file only its owner can read (no keychain available)`;
    }

    return (
        <>
            <div aria-describedby="machine-code-check" aria-label={t`Pairing request`} role="group">
                <dl className="surface-well flex flex-col gap-1 rounded-lg p-3 text-base">
                    <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">{t`Machine`}</dt>
                        <dd className="font-medium break-all">{hostname === undefined ? t`unknown` : <Private label={t`Computer`}>{hostname}</Private>}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">{t`System`}</dt>
                        <dd className="font-medium break-all">{platform ?? t`unknown`}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">{t`Secret kept in`}</dt>
                        <dd className="font-medium">{storageText}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                        <dt className="text-muted-foreground">{t`Code`}</dt>
                        <dd className="font-mono font-medium">
                            <Private label={t`Code`}>{code}</Private>
                        </dd>
                    </div>
                </dl>
            </div>
            <p className="text-muted-foreground text-base" id="machine-code-check">
                {t`Only continue if you started this just now by running \`neore-host pair\` on a machine you own, and the code above matches the one it shows. The machine tells you where it actually stored the secret when it is done.`}
            </p>
        </>
    );
};

/**
 * The code form: normalises what was typed and hands the code on. A value with no letters or digits in it is
 * not sent anywhere; it gets an inline alert instead of a silent no-op.
 */
export const DeviceCodeForm = ({ onCode }: { onCode: (code: string) => void }) => {
    const { t } = useLingui();
    const [typed, setTyped] = useState("");
    const [hasError, setHasError] = useState(false);
    const field = useRef<HTMLInputElement>(null);

    const submit = (event: FormEvent) => {
        event.preventDefault();

        const code = normalizeCode(typed);

        if (code.length === 0) {
            setHasError(true);
            field.current?.focus();

            return;
        }

        setHasError(false);
        onCode(code);
    };

    return (
        <form className="flex max-w-[34rem] flex-col gap-6" noValidate onSubmit={submit}>
            <h1 className={AUTH_TITLE}>{t`Approve a code`}</h1>
            <DeviceCodeField
                inputRef={field}
                isInvalid={hasError}
                onChange={(value) => {
                    setTyped(value);
                    setHasError(false);
                }}
                value={typed}
            />
            {hasError && (
                <p className="text-destructive text-base" id="device-code-error" role="alert">
                    {t`The code must contain the letters and digits shown in your terminal.`}
                </p>
            )}
            <Button size="xl" type="submit">{t`Continue`}</Button>
        </form>
    );
};
