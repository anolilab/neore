import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Textarea } from "@neore/ui/components/textarea";
import { CircleNotchIcon } from "@phosphor-icons/react";
import type { ComponentProps, FormEvent } from "react";
import { useId, useState } from "react";

import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { getLocalizedError } from "@/features/auth/lib/utilities";

import { useFreshSignIn } from "../hooks/use-fresh-sign-in";
import type { SsoConnection, SsoSetup } from "../lib/organization-sso";
import { connectOrganizationSso, updateOrganizationSso } from "../lib/organization-sso";
import ConfirmSecondFactorDialog from "./confirm-second-factor-dialog";
import CopyField from "./copy-field";

const Field = ({ hint, label, ...input }: ComponentProps<typeof Input> & { hint?: string; label: string }) => {
    const id = useId();

    return (
        <div className="flex flex-col gap-2">
            <Label htmlFor={id}>{label}</Label>
            <Input aria-describedby={hint ? `${id}-hint` : undefined} autoComplete="off" id={id} spellCheck={false} {...input} />
            {hint && (
                <p className="text-muted-foreground text-xs text-pretty" id={`${id}-hint`}>
                    {hint}
                </p>
            )}
        </div>
    );
};

const EMPTY = { clientId: "", clientSecret: "", emailField: "", issuer: "", metadata: "" };

/** Connects an identity provider, or changes the one that is connected: then a secret or a document left empty stays as it is. */
const SsoConnectionForm = ({
    connection,
    onCancel,
    onDone,
    organizationId,
    setup,
}: {
    connection: SsoConnection | null;
    onCancel: () => void;
    onDone: () => void;
    organizationId: string;
    setup: SsoSetup;
}) => {
    const { authClient } = useAuth();
    const { t } = useLingui();
    const id = useId();
    const [protocol, setProtocol] = useState<SsoConnection["protocol"]>(connection?.protocol ?? "oidc");
    const [values, setValues] = useState({
        ...EMPTY,
        clientId: connection?.clientId ?? "",
        emailField: connection?.emailField ?? "",
        issuer: connection?.issuer ?? "",
    });
    const [error, setError] = useState<string>();
    const [isSaving, setIsSaving] = useState(false);
    const fresh = useFreshSignIn();
    const isChange = connection !== null;

    const field = (name: keyof typeof EMPTY) => {
        return {
            onChange: (event: { target: { value: string } }) => setValues({ ...values, [name]: event.target.value }),
            value: values[name],
        };
    };

    const send = async () => {
        const clientId = values.clientId.trim();
        const clientSecret = values.clientSecret.trim();
        const metadata = values.metadata.trim();
        const emailField = values.emailField.trim();
        // Emptied in a change: back to the usual name, which the backend would otherwise keep from before.
        const wanted = emailField === "" && connection?.emailField ? "email" : emailField;
        const email = wanted !== "" && { emailField: wanted };

        if (isChange) {
            await updateOrganizationSso(
                authClient,
                organizationId,
                protocol === "oidc"
                    ? { oidc: { clientId, ...(clientSecret && { clientSecret }), ...email } }
                    : { saml: { ...(metadata && { metadata }), ...email } },
            );
        } else {
            await connectOrganizationSso(
                authClient,
                organizationId,
                protocol === "oidc" ? { oidc: { clientId, clientSecret, issuer: values.issuer.trim(), ...email } } : { saml: { metadata, ...email } },
            );
        }
    };

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        setIsSaving(true);
        setError(undefined);

        try {
            await fresh.run(async () => {
                await send();
                onDone();
            });
        } catch (error_) {
            setError(getLocalizedError({ error: error_, t }));
        } finally {
            setIsSaving(false);
        }
    };

    return (
        <>
            <form className="flex flex-col gap-5 py-3" onSubmit={submit}>
                {!isChange && (
                    <RadioGroup
                        aria-label={t`Protocol`}
                        className="flex flex-wrap gap-x-6 gap-y-2"
                        onValueChange={(value: unknown) => setProtocol(value as SsoConnection["protocol"])}
                        value={protocol}
                    >
                        <div className="flex items-center gap-2">
                            <RadioGroupItem id={`${id}-oidc`} value="oidc" />
                            <Label htmlFor={`${id}-oidc`}>{t`OpenID Connect`}</Label>
                        </div>
                        <div className="flex items-center gap-2">
                            <RadioGroupItem id={`${id}-saml`} value="saml" />
                            <Label htmlFor={`${id}-saml`}>{t`SAML`}</Label>
                        </div>
                    </RadioGroup>
                )}

                <section className="flex flex-col gap-3">
                    <p className="text-sm">{t`Create an app for Neore at your identity provider, and enter this there:`}</p>
                    <dl className="flex flex-col gap-3">
                        {protocol === "oidc" ? (
                            <CopyField label={t`Redirect address`} value={setup.redirectUrl} />
                        ) : (
                            <>
                                <CopyField label={t`Assertion consumer service (ACS) address`} value={setup.assertionUrl} />
                                <CopyField label={t`Entity ID (audience)`} value={setup.entityId} />
                            </>
                        )}
                    </dl>
                </section>

                <section className="flex flex-col gap-4">
                    <p className="text-sm">{t`Then enter what your identity provider gives you:`}</p>
                    {protocol === "oidc" ? (
                        <>
                            <Field
                                disabled={isChange}
                                hint={isChange ? t`Remove the connection to use another provider.` : undefined}
                                label={t`Issuer address`}
                                placeholder="https://login.example.com"
                                required
                                type="url"
                                {...field("issuer")}
                            />
                            <Field label={t`Client ID`} required {...field("clientId")} />
                            <Field
                                hint={isChange ? t`Leave empty to keep the secret that is stored.` : undefined}
                                label={t`Client secret`}
                                required={!isChange}
                                type="password"
                                {...field("clientSecret")}
                            />
                        </>
                    ) : (
                        <div className="flex flex-col gap-2">
                            <Label htmlFor={`${id}-metadata`}>{t`Metadata document (XML)`}</Label>
                            <Textarea
                                aria-describedby={`${id}-metadata-hint`}
                                className="max-h-60 min-h-28 font-mono text-xs"
                                id={`${id}-metadata`}
                                required={!isChange}
                                spellCheck={false}
                                {...field("metadata")}
                            />
                            <p className="text-muted-foreground text-xs text-pretty" id={`${id}-metadata-hint`}>
                                {isChange
                                    ? t`Paste a new document when your provider changes its certificate. Leave empty to keep the stored one.`
                                    : t`Your provider must sign its assertions and send the person's email address.`}
                            </p>
                        </div>
                    )}
                    <Field
                        hint={t`Only if your provider sends the email address under another name than "email".`}
                        label={t`Email field (optional)`}
                        {...field("emailField")}
                    />
                </section>

                {error && (
                    <Alert variant="destructive">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                )}

                <div className="flex flex-wrap gap-2">
                    <Button disabled={isSaving} type="submit">
                        {isSaving && <CircleNotchIcon className="animate-spin" />}
                        {isChange ? t`Save` : t`Connect`}
                    </Button>
                    <Button disabled={isSaving} onClick={onCancel} type="button" variant="ghost">{t`Cancel`}</Button>
                </div>
            </form>
            {/* Outside the form: its own form would be nested in this one. */}
            <ConfirmSecondFactorDialog description={t`Enter a code to change how your members sign in.`} {...fresh.confirm} />
        </>
    );
};

export default SsoConnectionForm;
