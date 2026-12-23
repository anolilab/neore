import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useId } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { useCRPC } from "@/lib/lunora/crpc";

import { useTeamNoteLevelLabels } from "../lib/team-note-messages";
import type { TeamNoteLevel } from "../lib/team-notes";

/** A member the owner gave no level of their own. */
const DEFAULT = "default";

const LEVELS: TeamNoteLevel[] = ["hidden", "read", "suggest", "edit"];

/** A level picker that reports only a change: picking the current one again writes nothing. */
const LevelSelect: FC<{
    disabled: boolean;
    id: string;
    onChange: (value: string) => void;
    options: { label: string; value: string }[];
    value: string;
}> = ({ disabled, id, onChange, options, value }) => (
    <Select disabled={disabled} items={options} onValueChange={(next) => next !== null && String(next) !== value && onChange(String(next))} value={value}>
        <SelectTrigger className="min-w-48" id={id}>
            <SelectValue />
        </SelectTrigger>
        <SelectContent>
            {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                    {option.label}
                </SelectItem>
            ))}
        </SelectContent>
    </Select>
);

/**
 * The owner's sharing settings: the switch, what members get by default, and a level for one member or another. `write` runs a
 * change and reports how it went.
 */
const TeamNoteSharing: FC<{
    organizationId: string;
    projectId: string;
    settings: { defaultLevel: TeamNoteLevel; enabled: boolean };
    write: (change: () => Promise<unknown>) => Promise<boolean>;
}> = ({ organizationId, projectId, settings, write }) => {
    const { t } = useLingui();
    const id = useId();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { authClient } = useAuth();
    const { data: session } = useAuthSession();
    const levelLabels = useTeamNoteLevelLabels();
    const args = { projectId: projectId as Id<"projects"> };
    const setEnabled = useMutation({ ...crpc.project_notes.functions.setTeamNotesEnabled.mutationOptions(), networkMode: "always" });
    const setLevel = useMutation({ ...crpc.project_notes.functions.setMemberNoteLevel.mutationOptions(), networkMode: "always" });

    const members = useQuery({
        enabled: settings.enabled,
        queryFn: async () => await authClient.organization.getFullOrganization({ fetchOptions: { throw: true }, query: { organizationId } }),
        queryKey: ["team-note-members", organizationId],
    });
    const levels = useQuery({
        enabled: settings.enabled,
        // Every page: a level left off would read as the default.
        queryFn: async () => {
            const grants: Record<string, TeamNoteLevel> = {};
            let cursor: string | undefined;
            let done = false;

            while (!done) {
                const page = await queryClient.fetchQuery({
                    ...crpc.project_notes.functions.listMemberNoteLevels.queryOptions(cursor === undefined ? args : { ...args, cursor }),
                    staleTime: 0,
                });

                const listed = page?.grants ?? [];

                for (const grant of listed) {
                    grants[grant.userId] = grant.level;
                }

                cursor = page?.continueCursor ?? undefined;
                done = page === null || page.isDone || cursor === undefined;
            }

            return grants;
        },
        queryKey: ["team-note-levels", args],
        refetchOnWindowFocus: true,
        staleTime: 0,
    });

    const others = (members.data?.members ?? []).filter((member) => member.userId !== session?.user.id);
    const levelOptions = LEVELS.map((level) => {
        return { label: levelLabels[level], value: level as string };
    });
    const defaultLabel = levelLabels[settings.defaultLevel];
    const memberOptions = [{ label: t`Default (${defaultLabel})`, value: DEFAULT }, ...levelOptions];

    return (
        <div className="space-y-3">
            <div className="flex items-start gap-3">
                <Switch
                    checked={settings.enabled}
                    disabled={setEnabled.isPending}
                    id={`${id}-enabled`}
                    onCheckedChange={(enabled) => {
                        write(async () => await setEnabled.mutateAsync({ ...args, enabled })).catch(() => undefined);
                    }}
                />
                <Label htmlFor={`${id}-enabled`}>{t`Share with project members`}</Label>
            </div>
            {!settings.enabled && <p className="text-muted-foreground text-xs">{t`Only you see the team notes until you turn sharing on.`}</p>}
            {settings.enabled && (
                <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <Label htmlFor={`${id}-default`}>{t`Members by default`}</Label>
                        <LevelSelect
                            disabled={setEnabled.isPending}
                            id={`${id}-default`}
                            onChange={(value) => {
                                write(async () => await setEnabled.mutateAsync({ ...args, defaultLevel: value as TeamNoteLevel, enabled: true })).catch(
                                    () => undefined,
                                );
                            }}
                            options={levelOptions}
                            value={settings.defaultLevel}
                        />
                    </div>
                    {(members.isError || levels.isError) && (
                        <p className="text-destructive text-sm" role="alert">
                            {t`The member list could not be loaded.`}
                        </p>
                    )}
                    {levels.data && others.length > 0 && (
                        <ul aria-label={t`Member access`} className="space-y-2">
                            {others.map((member) => (
                                <li className="flex flex-wrap items-center justify-between gap-2" key={member.userId}>
                                    <Label className="min-w-0 font-normal break-words" htmlFor={`${id}-${member.userId}`}>
                                        {member.user.name || member.user.email}
                                    </Label>
                                    <LevelSelect
                                        disabled={setLevel.isPending}
                                        id={`${id}-${member.userId}`}
                                        onChange={(value) => {
                                            write(async () => {
                                                await setLevel.mutateAsync({
                                                    ...args,
                                                    userId: member.userId,
                                                    ...(value !== DEFAULT && { level: value as TeamNoteLevel }),
                                                });
                                                await levels.refetch();
                                            }).catch(() => undefined);
                                        }}
                                        options={memberOptions}
                                        value={levels.data[member.userId] ?? DEFAULT}
                                    />
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            )}
        </div>
    );
};

export default TeamNoteSharing;
