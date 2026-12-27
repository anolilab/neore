import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { InputOTP } from "@neore/ui/components/input-otp";
import { Label } from "@neore/ui/components/label";
import { CircleNotchIcon } from "@phosphor-icons/react";
import type { FormEvent } from "react";
import { useId, useState } from "react";

import OTPInputGroup from "@/features/auth/components/auth/otp-input-group";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { getLocalizedError } from "@/features/auth/lib/utilities";

const CODE_LENGTH = 6;

/** Confirms the second factor in the sign-in this browser already has. `allowBackupCode` is off while the app is being set up. */
const SecondFactorCodeForm = ({ allowBackupCode = true, onConfirmed }: { allowBackupCode?: boolean; onConfirmed: () => Promise<void> | void }) => {
    const { authClient } = useAuth();
    const { t } = useLingui();
    const id = useId();
    const [code, setCode] = useState("");
    const [error, setError] = useState<string>();
    const [isPending, setIsPending] = useState(false);
    const [usesBackupCode, setUsesBackupCode] = useState(false);

    const isComplete = usesBackupCode ? code.trim().length > 0 : code.length === CODE_LENGTH;

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        event.stopPropagation();

        if (!isComplete || isPending) {
            return;
        }

        setIsPending(true);
        setError(undefined);

        try {
            await (usesBackupCode
                ? authClient.twoFactor.verifyBackupCode({ code: code.trim(), fetchOptions: { throw: true } })
                : authClient.twoFactor.verifyTotp({ code, fetchOptions: { throw: true } }));
            await onConfirmed();
        } catch (error_) {
            setCode("");
            setError(getLocalizedError({ error: error_, t }));
        } finally {
            setIsPending(false);
        }
    };

    return (
        <form className="flex flex-col items-start gap-4" onSubmit={submit}>
            <div className="flex flex-col gap-2">
                <Label htmlFor={id}>{usesBackupCode ? t`Backup code` : t`Code from your authenticator app`}</Label>
                {usesBackupCode ? (
                    <Input
                        aria-describedby={error ? `${id}-error` : undefined}
                        aria-invalid={error !== undefined}
                        autoComplete="off"
                        id={id}
                        onChange={(event) => setCode(event.target.value)}
                        value={code}
                    />
                ) : (
                    <InputOTP
                        aria-describedby={error ? `${id}-error` : undefined}
                        aria-invalid={error !== undefined}
                        autoComplete="one-time-code"
                        id={id}
                        maxLength={CODE_LENGTH}
                        onChange={setCode}
                        value={code}
                    >
                        <OTPInputGroup />
                    </InputOTP>
                )}
                {error && (
                    <p className="text-destructive text-sm" id={`${id}-error`} role="alert">
                        {error}
                    </p>
                )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <Button disabled={!isComplete || isPending} type="submit">
                    {isPending && <CircleNotchIcon className="animate-spin" />}
                    {t`Confirm code`}
                </Button>
                {allowBackupCode && (
                    <Button
                        onClick={() => {
                            setCode("");
                            setError(undefined);
                            setUsesBackupCode(!usesBackupCode);
                        }}
                        type="button"
                        variant="ghost"
                    >
                        {usesBackupCode ? t`Use the authenticator app` : t`Use a backup code`}
                    </Button>
                )}
            </div>
        </form>
    );
};

export default SecondFactorCodeForm;
