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
    const card = { className, classNames, title: t`Organization policy` };

    if (isError) {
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

    const revision = answer.revision ?? 0;

    if (answer.isOwner) {
        // A new revision starts the editor over from what is stored.
        return (
            <PolicyEditor
                className={className}
                classNames={classNames}
                initialText={documentText(answer.policy ?? EMPTY_POLICY)}
                key={`${String(organizationId)}:${String(revision)}`}
                onReload={refetch}
                revision={revision}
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
