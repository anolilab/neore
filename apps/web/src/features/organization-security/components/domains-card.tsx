import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { StatusMessage } from "@neore/ui/components/status-message";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useId, useState } from "react";
import { toast } from "sonner";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { OwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { organizationSsoKey } from "../hooks/use-organization-sso";
import CardReadError from "./card-read-error";
import CopyField from "./copy-field";
import DomainJoinRow from "./domain-join-row";

type Domain = ReturnOf<typeof api.organization_security.domains.listDomains>[number];

const DomainRow = ({ domain, onChanged, organizationId }: { domain: Domain; onChanged: () => void; organizationId: string }) => {
    const { i18n, t } = useLingui();
    const checkDomain = useAction(api.organization_security.domains.checkDomain);
    const removeDomain = useAction(api.organization_security.domains.removeDomain);
    const [isBusy, setIsBusy] = useState(false);
    const [isRemoving, setIsRemoving] = useState(false);
    const [result, setResult] = useState<"missing" | "unknown">();

    const run = async (work: () => Promise<void>) => {
        setIsBusy(true);

        try {
            await work();
        } catch (error) {
            showError(error as Error);
        } finally {
            setIsBusy(false);
            onChanged();
        }
    };

    const check = async () =>
        await run(async () => {
            const answer = await checkDomain({ domainId: domain.id, organizationId });

            if (answer.result === "found") {
                setResult(undefined);
                toast.success(t`${domain.domain} is verified`);
            } else {
                setResult(answer.result);
            }
        });

    return (
        <SettingsRow
            control={
                <>
                    {!domain.isVerified && (
                        <Button disabled={isBusy} onClick={check} size="sm" variant="outline">
                            {isBusy && <CircleNotchIcon className="animate-spin" />}
                            {t`Check now`}
                        </Button>
                    )}
                    <Button aria-label={t`Remove ${domain.domain}`} disabled={isBusy} onClick={() => setIsRemoving(true)} size="sm" variant="ghost">
                        {t`Remove`}
                    </Button>
                </>
            }
            title={
                <span className="flex flex-wrap items-center gap-2">
                    <span className="break-all">{domain.domain}</span>
                    <Badge variant={domain.isVerified ? "secondary" : "outline"}>{domain.isVerified ? t`Verified` : t`Not verified`}</Badge>
                </span>
            }
        >
            {(!domain.isVerified || domain.lapsesAt !== null) && (
                <div className="flex flex-col gap-3">
                    {domain.lapsesAt !== null && (
                        <p className="text-destructive max-w-2xl text-sm text-pretty">
                            {t`This record has gone from the domain's DNS. Put it back by ${i18n.date(new Date(domain.lapsesAt), { dateStyle: "long" })}, or the domain is no longer verified.`}
                        </p>
                    )}
                    <p className="text-muted-foreground max-w-2xl text-xs text-pretty">
                        {t`Add this TXT record where you manage the domain's DNS, then check. It can take up to an hour to be seen. Keep the record afterwards.`}
                    </p>
                    <dl className="flex flex-col gap-3">
                        <CopyField label={t`Name`} value={domain.recordName} />
                        <CopyField label={t`Value`} value={domain.recordValue} />
                    </dl>
                    <StatusMessage className="text-destructive text-sm">
                        {result === "missing" && t`The record is not there yet. DNS changes can take a while: try again later.`}
                        {result === "unknown" && t`The domain's DNS did not answer. Try again in a few minutes.`}
                    </StatusMessage>
                </div>
            )}
            <ConfirmDialog
                confirmLabel={t`Remove`}
                description={
                    domain.isVerified
                        ? t`People with an address of ${domain.domain} can no longer use your single sign-on or join without an invitation. Members stay. You can verify the domain again later.`
                        : t`The record you added to its DNS will no longer be accepted.`
                }
                destructive
                onConfirm={() => {
                    setIsRemoving(false);
                    void run(async () => {
                        await removeDomain({ domainId: domain.id, organizationId });
                    });
                }}
                onOpenChange={setIsRemoving}
                open={isRemoving}
                title={t`Remove ${domain.domain}?`}
            />
        </SettingsRow>
    );
};

const OwnedDomainsCard = ({
    className,
    classNames,
    security,
}: Pick<SettingsCardProperties, "className" | "classNames"> & { security: OwnedOrganizationSecurity }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const inputId = useId();
    const options = crpc.organization_security.domains.listDomains.queryOptions({}, { live: false });
    const queryKey = [...options.queryKey, security.organizationId];
    const { data: domains, isError, refetch } = useQuery({ ...options, queryKey });
    const addDomain = useAction(api.organization_security.domains.addDomain);
    const [draft, setDraft] = useState("");
    const [isAdding, setIsAdding] = useState(false);

    if (isError && domains === undefined) {
        return <CardReadError className={className} classNames={classNames} onRetry={async () => await refetch()} title={t`Company domains`} />;
    }

    const isTeamPlan = security.rules.isTeamPlan !== false;
    const isOpen = security.features !== undefined && (security.features.sso || security.features.domainJoin || security.features.scim);
    // Without Team no domain is added or proved for the first time; one that is listed can be checked again and removed.
    const canAdd = isOpen && isTeamPlan;

    // A domain that is listed stays in reach when the feature is taken away, so the owner can remove it. Without Team an empty list is offered in the Security card instead (`security-card.tsx`).
    if (domains === undefined || (domains.length === 0 && !canAdd)) {
        return null;
    }

    const refresh = () => {
        void queryClient.invalidateQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey: organizationSsoKey(security.organizationId) });
    };

    const add = async (event: FormEvent) => {
        event.preventDefault();
        setIsAdding(true);

        try {
            await addDomain({ domain: draft.trim(), organizationId: security.organizationId });
            setDraft("");
        } catch (error) {
            showError(error as Error);
        } finally {
            setIsAdding(false);
            refresh();
        }
    };

    return (
        <SettingsCard
            className={className}
            classNames={classNames}
            description={t`Prove that a domain is your organization's. Only people with an address of a verified domain can use single sign-on, or join without an invitation.`}
            title={t`Company domains`}
        >
            <CardContent>
                {((security.features?.domainJoin === true && isTeamPlan) || security.rules.domainJoin) && (
                    <DomainJoinRow domains={domains.filter((domain) => domain.isVerified).map((domain) => domain.domain)} security={security} />
                )}
                {domains.map((domain) => (
                    <DomainRow domain={domain} key={domain.id} onChanged={refresh} organizationId={security.organizationId} />
                ))}
                {canAdd && (
                    <form className="not-first:border-border/50 flex flex-wrap items-end gap-2 py-3 not-first:border-t" onSubmit={add}>
                        <div className="flex min-w-0 grow flex-col gap-2">
                            <Label htmlFor={inputId}>{t`Add a domain`}</Label>
                            <Input
                                autoCapitalize="none"
                                autoComplete="off"
                                id={inputId}
                                inputMode="url"
                                onChange={(event) => setDraft(event.target.value)}
                                placeholder="example.com"
                                spellCheck={false}
                                value={draft}
                            />
                        </div>
                        <Button disabled={isAdding || draft.trim() === ""} type="submit" variant="outline">
                            {isAdding && <CircleNotchIcon className="animate-spin" />}
                            {t`Add`}
                        </Button>
                    </form>
                )}
            </CardContent>
        </SettingsCard>
    );
};

/** The domains an organization proved to own, for its owner: each with the DNS record that proves it. */
const DomainsCard = ({ className, classNames }: SettingsCardProperties) => {
    const security = useOwnedOrganizationSecurity();

    return security ? <OwnedDomainsCard className={className} classNames={classNames} security={security} /> : null;
};

export default DomainsCard;
