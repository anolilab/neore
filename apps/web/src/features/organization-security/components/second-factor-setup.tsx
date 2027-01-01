import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import PasswordInput from "@neore/ui/components/form/password-input";
import { Label } from "@neore/ui/components/label";
import { CircleNotchIcon } from "@phosphor-icons/react";
import type { FormEvent } from "react";
import { useId, useState } from "react";
import QrCodeSvg from "react-qr-code";

import CopyButton from "@/components/copy-button";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import twoFactorPassword from "@/features/auth/lib/two-factor-password";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import { Private, PrivateBlock } from "@/features/hiding/components/private";

import SecondFactorCodeForm from "./second-factor-code-form";

/** Sets up an authenticator app in one place: the password (for an account that has one), the QR code with its backup codes, the first code. */
const SecondFactorSetup = ({ hasPassword, onDone }: { hasPassword: boolean; onDone: () => Promise<void> | void }) => {
    const { authClient } = useAuth();
    const { t } = useLingui();
    const id = useId();
    const [password, setPassword] = useState("");
    const [error, setError] = useState<string>();
    const [isPending, setIsPending] = useState(false);
    const [setup, setSetup] = useState<{ backupCodes: string[]; totpURI: string }>();

    const start = async (event: FormEvent) => {
        event.preventDefault();
        event.stopPropagation();
        setIsPending(true);
        setError(undefined);

        try {
            const response = await authClient.twoFactor.enable({ fetchOptions: { throw: true }, password: twoFactorPassword(hasPassword, password) });

            if (response.method === "totp") {
                setSetup({ backupCodes: response.backupCodes, totpURI: response.totpURI });
            }
        } catch (error_) {
            setError(getLocalizedError({ error: error_, t }));
        } finally {
            setPassword("");
            setIsPending(false);
        }
    };

    if (!setup) {
        return (
            <form className="flex w-full max-w-sm flex-col items-start gap-4" onSubmit={start}>
                {hasPassword && (
                    <div className="flex w-full flex-col gap-2">
                        <Label htmlFor={id}>{t`Your password`}</Label>
                        <PasswordInput autoComplete="current-password" id={id} onChange={(event) => setPassword(event.target.value)} value={password} />
                    </div>
                )}
                {error && (
                    <p className="text-destructive text-sm" role="alert">
                        {error}
                    </p>
                )}
                <Button disabled={isPending || (hasPassword && password.length === 0)} type="submit">
                    {isPending && <CircleNotchIcon className="animate-spin" />}
                    {t`Set up two-factor`}
                </Button>
            </form>
        );
    }

    const secret = new URL(setup.totpURI).searchParams.get("secret") ?? "";

    return (
        <div className="flex flex-col gap-6">
            <div className="flex flex-col gap-3">
                <p className="text-sm">{t`Scan this code with your authenticator app, or enter the key by hand.`}</p>
                <PrivateBlock label={t`QR code`}>
                    <div className="w-fit rounded-lg bg-white p-3">
                        <QrCodeSvg size={176} value={setup.totpURI} />
                    </div>
                </PrivateBlock>
                <div className="flex items-center gap-2">
                    <code className="bg-muted rounded px-2 py-1 text-xs break-all">
                        <Private label={t`Code key`}>{secret}</Private>
                    </code>
                    <CopyButton textToCopy={secret} />
                </div>
            </div>
            <div className="flex flex-col gap-3">
                <p className="text-sm">{t`Save these backup codes now: they are shown once, and each signs you in once if you lose your device.`}</p>
                <div className="flex items-start gap-2">
                    <PrivateBlock label={t`Backup codes`}>
                        <ul className="bg-muted grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg p-3 font-mono text-sm">
                            {setup.backupCodes.map((code) => (
                                <li key={code}>{code}</li>
                            ))}
                        </ul>
                    </PrivateBlock>
                    <CopyButton textToCopy={setup.backupCodes.join("\n")} />
                </div>
            </div>
            <SecondFactorCodeForm allowBackupCode={false} onConfirmed={onDone} />
        </div>
    );
};

export default SecondFactorSetup;
