import { useLingui } from "@lingui/react/macro";
import type { ArchivedRetentionDays } from "@neore/ai/organization-policy";
import { api } from "@neore/backend/api";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { CardContent } from "@neore/ui/components/card";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import ArchivedRetentionControl from "@/features/settings/components/chat/archived-retention-control";
import { countOrganizationArchivedChats } from "@/features/settings/lib/archived-retention-preview";
import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

/** The organization's own window for its archived chats. Its owner alone sets it, from a number: no title, no member. */
const OrganizationRetentionCard = ({ className, classNames }: SettingsCardProperties) => {
    const { authClient } = useAuth();
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { data: organization } = useActiveOrganization(authClient);
    const options = crpc.auth.organization_policy.getOrganizationPolicy.queryOptions({}, { live: false });
    const { data } = useQuery(options);
    const previewMembers = useAction(api.chat.archive_retention.previewOrganizationArchivedRetention);
    const { mutateAsync: savePolicy } = useMutation(crpc.auth.organization_policy.setOrganizationPolicy.mutationOptions());

    // The answer names the space it was read in: one for another organization says nothing about this one. `canEdit` is the test the save applies.
    if (!data?.canEdit || !organization || data.organizationId !== organization.id) {
        return null;
    }

    const { policy, revision = 0, unreadable = false } = data;

    const save = async (days: ArchivedRetentionDays | null): Promise<boolean> => {
        try {
            // The whole document is saved, so it must be the one this card read: any other revision is refused.
            await savePolicy({
                // An `undefined` key is left out of the text, which is how a policy says "never".
                document: JSON.stringify({ schemaVersion: 1, ...policy, retention: days === null ? undefined : { archivedDays: days } }),
                expectedRevision: revision,
                organizationId: organization.id,
                // The dialog has shown the owner how many chats would go; no other editor of the policy says so.
                retentionConfirmed: days !== null,
            });
        } catch (error) {
            showError(error as Error);
            void queryClient.invalidateQueries({ queryKey: options.queryKey });

            return false;
        }

        toast.success(days === null ? t`Archived chats are kept` : t`Archived chats will be deleted after ${days} days`);
        void queryClient.invalidateQueries({ queryKey: options.queryKey });

        return true;
    };

    return (
        <SettingsCard
            className={className}
            classNames={classNames}
            description={t`Applies to chats that belong to this organization, never to a member's personal chats. A member who chose a shorter time keeps it. Each member gets a notice a week before a chat is deleted.`}
            title={t`Delete old archived chats`}
        >
            <CardContent>
                {unreadable ? (
                    <Alert variant="destructive">
                        <AlertDescription>{t`The organization's stored policy cannot be read, so no chat is deleted. Replace it on the Organization policy card first.`}</AlertDescription>
                    </Alert>
                ) : (
                    <ArchivedRetentionControl
                        days={policy?.retention?.archivedDays ?? null}
                        description={t`You see how many chats would be deleted, never whose they are or what they are called.`}
                        label={t`Delete archived chats after`}
                        loadPreview={async (days) => await countOrganizationArchivedChats(async (page) => await previewMembers({ days, page }))}
                        onSave={save}
                        scope={organization.id}
                    />
                )}
            </CardContent>
        </SettingsCard>
    );
};

export default OrganizationRetentionCard;
