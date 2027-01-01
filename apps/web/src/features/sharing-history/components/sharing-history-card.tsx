import { useLingui } from "@lingui/react/macro";
import { CardContent } from "@neore/ui/components/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import { useState } from "react";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useSession } from "@/features/auth/hooks/session-user-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { useStandIn } from "@/features/hiding/lib/hiding";

import type { SharingHistoryFilters } from "../hooks/use-sharing-history";
import HistoryFilters from "./history-filters";
import HistoryList from "./history-list";

/** The organization settings' history: everyone sees what they are part of; the organization's owner also sees the organization's. */
const SharingHistoryCard = ({ className, classNames }: SettingsCardProperties) => {
    const { authClient } = useAuth();
    const { t } = useLingui();
    const standIn = useStandIn();
    const { data: organization, isPending: organizationPending } = useActiveOrganization(authClient);
    const { data: session, isPending: sessionPending } = useSession(authClient);
    const [chosen, setChosen] = useState<"mine" | "organization">("organization");
    const [filters, setFilters] = useState<SharingHistoryFilters>({});

    // Who the person is decides which view they get: nothing is read before both are known.
    const isPending = organizationPending || sessionPending;
    const members = organization?.members ?? [];
    const isOwner = members.some((member) => member.userId === session?.user.id && member.role === "owner");
    const view = isOwner ? chosen : "mine";
    const people = members.map((member) => {
        return { id: member.userId, name: member.user.name || standIn(member.user.email, t`Hidden email address`) };
    });

    return (
        <SettingsCard
            className={className}
            classNames={classNames}
            description={t`Who shared, unshared or changed access, kept for 12 months.`}
            isPending={isPending}
            title={t`Sharing history`}
        >
            {!isPending && (
                <CardContent className="flex flex-col gap-3">
                    <Tabs onValueChange={(value: string) => setChosen(value === "mine" ? "mine" : "organization")} value={view}>
                        {isOwner && (
                            <TabsList>
                                <TabsTrigger value="organization">{t`Organization`}</TabsTrigger>
                                <TabsTrigger value="mine">{t`Yours`}</TabsTrigger>
                            </TabsList>
                        )}
                        <TabsContent className="flex flex-col gap-3" value={view}>
                            <HistoryFilters filters={filters} onChange={setFilters} people={people} />
                            <HistoryList filters={filters} scope={{ view }} />
                        </TabsContent>
                    </Tabs>
                </CardContent>
            )}
        </SettingsCard>
    );
};

export default SharingHistoryCard;
