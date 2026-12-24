import { useLingui } from "@lingui/react/macro";
import { CardContent } from "@neore/ui/components/card";
import { useQuery } from "@tanstack/react-query";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";

import { documentText, EMPTY_POLICY } from "../lib/policy-draft";
import PolicyEditor from "./policy-editor";
import PolicyForm from "./policy-form";

const ignore = (): void => undefined;

/** The active organization's policy: its owner edits it, every other member reads what it says. */
const OrganizationPolicyCard = ({ className, classNames }: SettingsCardProperties) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: session } = useAuthSession();
    const { data: organization } = useAuthActiveOrganization();
    const organizationId = organization?.id ?? null;
    const options = crpc.auth.organization_policy.getOrganizationPolicy.queryOptions({});
    const {
        data: answer,
        isError,
        refetch,
    } = useQuery({
        ...options,
        enabled: organizationId !== null,
        queryKey: [...options.queryKey, session?.user?.id ?? null, organizationId],
        refetchOnWindowFocus: false,
        staleTime: 0,
    });
    // A later read that fails keeps the page as it is: an owner may be typing.
    const isUnread = isError && answer === undefined;
    // The policy could not be read: its owner gets the stored text instead, to repair it.
    const { data: listed, refetch: refetchListed } = useQuery({
        ...crpc.auth.organization_policy.listMyOrganizationPolicies.queryOptions({}, { live: false }),
        enabled: isUnread,
        staleTime: 0,
    });
    const broken = listed?.find((entry) => entry.organizationId === organizationId && !entry.readable && entry.role === "owner");
    const reload = async (): Promise<void> => {
        await Promise.all([refetch(), ...(isUnread ? [refetchListed()] : [])]);
    };
    const card = { className, classNames, title: t`Organization policy` };

    const repair = isUnread ? broken : undefined;

    if (repair) {
        return (
            <PolicyEditor
                className={className}
                classNames={classNames}
                key={organizationId}
                onReload={reload}
                stored={{ document: repair.document ?? "", revision: repair.revision ?? 0, unreadable: true }}
            />
        );
    }

    if (isUnread) {
        return (
            <SettingsCard {...card}>
                <CardContent>
                    <p className="text-destructive py-3 text-sm" role="alert">
                        {t`The organization's policy could not be read. Try again later.`}
                    </p>
                </CardContent>
            </SettingsCard>
        );
    }

    // An answer for another organization (another tab switched) is none.
    if (answer === undefined || answer.organizationId !== organizationId) {
        return <SettingsCard {...card} isPending />;
    }

    if (answer.isOwner) {
        return (
            <PolicyEditor
                className={className}
                classNames={classNames}
                key={organizationId}
                onReload={reload}
                stored={{ document: documentText(answer.policy ?? EMPTY_POLICY), revision: answer.revision ?? 0 }}
            />
        );
    }

    return (
        <SettingsCard {...card} description={t`What your organization's owner decided for its members. Only an owner can change it.`}>
            <CardContent>
                {answer.policy === null ? (
                    <p className="text-muted-foreground py-3 text-sm">{t`Your organization has no policy.`}</p>
                ) : (
                    <PolicyForm disabled onChange={ignore} policy={answer.policy} />
                )}
            </CardContent>
        </SettingsCard>
    );
};

export default OrganizationPolicyCard;
