import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { AuditGroup } from "@neore/backend/organization-security/audit-kinds";
import { AUDIT_GROUPS } from "@neore/backend/organization-security/audit-kinds";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import { Switch } from "@neore/ui/components/switch";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import FilterSelect, { ANY } from "@/components/filter-select";
import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { useStandIn } from "@/features/hiding/lib/hiding";
import TeamLine from "@/features/team-plan/components/team-line";
import { saveBlob } from "@/lib/download";
import { useAction, useLunora } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import type { AuditFilters } from "../hooks/use-audit-log";
import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";
import type { AuditExportFormat } from "../lib/audit-export";
import { auditExportText, collectAuditEntries } from "../lib/audit-export";
import { GROUP_LABELS } from "../lib/describe-audit";
import AuditLogList from "./audit-log-list";
import TurnOffForGoodDialog from "./turn-off-for-good-dialog";

const MIME_TYPES: Record<AuditExportFormat, string> = { csv: "text/csv;charset=utf-8", json: "application/json" };

/** Who changed what in the organization and who signed in, for its owner: kept from when they turn it on, to read and to take out. */
const AuditLogCard = ({ className, classNames }: SettingsCardProperties) => {
    const { authClient } = useAuth();
    const { i18n, t } = useLingui();
    const standIn = useStandIn();
    const client = useLunora();
    const queryClient = useQueryClient();
    const switchId = useId();
    const { data: organization } = useActiveOrganization(authClient);
    const security = useOwnedOrganizationSecurity();
    const setAuditLog = useAction(api.organization_security.functions.setAuditLog);
    const [filters, setFilters] = useState<AuditFilters>({});
    const [isExporting, setIsExporting] = useState<AuditExportFormat>();
    const [isSaving, setIsSaving] = useState(false);
    const [isTurningOff, setIsTurningOff] = useState(false);
    // What was kept stays readable after the log is turned off, or the feature is taken away.
    const [hasOpened, setHasOpened] = useState(false);

    const isOn = security !== undefined && security.rules.auditLogSince !== null;

    // Without Team a log that is not on is offered in the Security card instead (`security-card.tsx`).
    if (!security || !(isOn || (security.features?.auditLog === true && security.rules.isTeamPlan !== false))) {
        return null;
    }

    const { organizationId, refresh, rules } = security;
    const isListed = isOn || hasOpened;
    // Reading and exporting need Team; the log goes on recording without it.
    const canRead = rules.isTeamPlan !== false;

    const save = async (checked: boolean) => {
        setIsSaving(true);

        try {
            await setAuditLog({ expectedRevision: rules.revision, isOn: checked, organizationId });
            toast.success(checked ? t`The audit log is on` : t`The audit log is off`);
        } catch (error) {
            showError(error as Error);
        } finally {
            setIsSaving(false);
            refresh();
            void queryClient.invalidateQueries({ queryKey: ["organization-audit-log", organizationId] });
        }
    };

    const exportLog = async (format: AuditExportFormat) => {
        setIsExporting(format);

        try {
            const { before } = await client.mutation(api.organization_security.audit_log.startAuditExport, { format });
            const entries = await collectAuditEntries(
                async (cursor) => await client.query(api.organization_security.audit_log.readAuditExportPage, { before, cursor }),
            );
            const day = new Date(before).toISOString().slice(0, 10);

            saveBlob(new Blob([auditExportText(entries, format)], { type: MIME_TYPES[format] }), `audit-log-${day}.${format}`);
        } catch (error) {
            showError(error as Error);
        } finally {
            setIsExporting(undefined);
            void queryClient.invalidateQueries({ queryKey: ["organization-audit-log", organizationId] });
        }
    };

    const people = organization?.members ?? [];
    const groups: Record<string, string> = { [ANY]: t`All events`, ...Object.fromEntries(AUDIT_GROUPS.map((group) => [group, i18n._(GROUP_LABELS[group])])) };
    const persons: Record<string, string> = {
        [ANY]: t`Everyone`,
        ...Object.fromEntries(people.map((member) => [member.userId, member.user.name || standIn(member.user.email, t`Hidden email address`)])),
    };

    return (
        <>
            <SettingsCard
                className={className}
                classNames={classNames}
                description={t`Who signed in, who joined or left, and which settings changed. Never what a chat, a file or a key contains.`}
                title={t`Audit log`}
            >
                <CardContent className="flex flex-col gap-3">
                    <SettingsRow
                        control={
                            <Switch
                                checked={isOn}
                                disabled={isSaving}
                                id={switchId}
                                onCheckedChange={(checked) => {
                                    if (!checked && rules.isTeamPlan === false) {
                                        setIsTurningOff(true);
                                    } else {
                                        void save(checked);
                                    }
                                }}
                            />
                        }
                        description={t`Events are kept for 12 months from the day they happen. Only owners can read them. Tell your members before you turn it on.`}
                        htmlFor={switchId}
                        title={t`Keep an audit log`}
                    />
                    {/* Reading and exporting need Team: without it the log goes on recording, and the line below says so. */}
                    {canRead && isListed && (
                        <>
                            <div className="flex flex-wrap items-center gap-2">
                                <FilterSelect
                                    items={groups}
                                    label={t`Kind of event`}
                                    onChange={(group) => setFilters({ ...filters, group: group as AuditGroup | undefined })}
                                    value={filters.group}
                                />
                                <FilterSelect
                                    items={persons}
                                    label={t`Person`}
                                    onChange={(personId) => setFilters({ ...filters, personId })}
                                    value={filters.personId}
                                />
                                <span className="grow" />
                                <Button disabled={isExporting !== undefined} onClick={async () => await exportLog("csv")} size="sm" variant="outline">
                                    {isExporting === "csv" ? t`Exporting…` : t`Export CSV`}
                                </Button>
                                <Button disabled={isExporting !== undefined} onClick={async () => await exportLog("json")} size="sm" variant="outline">
                                    {isExporting === "json" ? t`Exporting…` : t`Export JSON`}
                                </Button>
                            </div>
                            <AuditLogList filters={filters} organizationId={organizationId} />
                        </>
                    )}
                    {canRead && !isListed && (
                        <Button className="self-start" onClick={() => setHasOpened(true)} size="sm" variant="ghost">{t`Show earlier events`}</Button>
                    )}
                </CardContent>
            </SettingsCard>
            <TurnOffForGoodDialog isSaving={isSaving} onConfirm={async () => await save(false)} onOpenChange={setIsTurningOff} open={isTurningOff} />
            {rules.isTeamPlan === false && (
                <TeamLine
                    actionLabel={t`Get Team`}
                    description={t`The log keeps recording. You can read and export it when you have Team again.`}
                    title={t`Reading the audit log comes with Team`}
                />
            )}
        </>
    );
};

export default AuditLogCard;
