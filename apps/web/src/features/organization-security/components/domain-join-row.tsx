import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Switch } from "@neore/ui/components/switch";
import { useId, useState } from "react";
import { toast } from "sonner";

import SettingsRow from "@/components/settings/settings-row";
import { useAction } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { OwnedOrganizationSecurity } from "../hooks/use-organization-security";
import TurnOffForGoodDialog from "./turn-off-for-good-dialog";

/** Whether people with an address of a verified domain may join by themselves. `domains`: the verified ones. */
const DomainJoinRow = ({ domains, security }: { domains: string[]; security: OwnedOrganizationSecurity }) => {
    const { t } = useLingui();
    const switchId = useId();
    const setDomainJoin = useAction(api.organization_security.functions.setDomainJoin);
    const [isAsking, setIsAsking] = useState(false);
    const [isTurningOff, setIsTurningOff] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const isOn = security.rules.domainJoin;
    const names = domains.join(", ");

    const save = async (checked: boolean) => {
        setIsSaving(true);

        try {
            await setDomainJoin({ expectedRevision: security.rules.revision, isOn: checked, organizationId: security.organizationId });
            toast.success(checked ? t`People with a company address can join now` : t`People need an invitation to join again`);
        } catch (error) {
            showError(error as Error);
        } finally {
            setIsAsking(false);
            setIsSaving(false);
            security.refresh();
        }
    };

    return (
        <>
            <SettingsRow
                control={
                    <Switch
                        checked={isOn}
                        disabled={isSaving || (!isOn && domains.length === 0)}
                        id={switchId}
                        onCheckedChange={(checked) => {
                            if (checked) {
                                setIsAsking(true);
                            } else if (security.rules.isTeamPlan === false) {
                                setIsTurningOff(true);
                            } else {
                                void save(false);
                            }
                        }}
                    />
                }
                description={
                    domains.length === 0
                        ? t`Verify a domain first.`
                        : t`Anyone who proves an address of ${names} can create a Neore account and join as a member, without an invitation. Whoever you remove stays out until you invite them.`
                }
                htmlFor={switchId}
                title={t`Let people with a company address join`}
            />
            <TurnOffForGoodDialog isSaving={isSaving} onConfirm={async () => await save(false)} onOpenChange={setIsTurningOff} open={isTurningOff} />
            <ConfirmDialog
                confirmLabel={t`Let them join`}
                description={t`Everyone with an address of ${names} can become a member, also contractors and shared mailboxes. On a paid plan each new member is a seat that is billed.`}
                loading={isSaving}
                onConfirm={async () => await save(true)}
                onOpenChange={setIsAsking}
                open={isAsking}
                title={t`Let people with a company address join?`}
            />
        </>
    );
};

export default DomainJoinRow;
