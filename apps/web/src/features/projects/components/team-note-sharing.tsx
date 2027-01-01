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
import { useStandIn } from "@/features/hiding/lib/hiding";
import { useCRPC } from "@/lib/lunora/crpc";

import { useTeamNoteLevelLabels } from "../lib/team-note-messages";
import type { TeamNoteLevel } from "../lib/team-notes";

/** A member the owner gave no level of their own. */
const DEFAULT = "default";

const LEVELS: TeamNoteLevel[] = ["hidden", "read", "suggest", "edit"];

/** A level picker that reports only a change: picking the current one again writes nothing. */
const LevelSelect: FC<{
    busy: boolean;
    id: string;
    onChange: (value: string) => void;
    options: { label: string; value: string }[];
    value: string;
}> = ({ busy, id, onChange, options, value }) => (
    // Read-only rather than disabled while a change is saving: a disabled control drops focus.
    <Select items={options} onValueChange={(next) => next !== null && String(next) !== value && onChange(String(next))} readOnly={busy} value={value}>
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
 * The owner's sharing settings: the switch, what members get by default, and a level for one member or another. The levels can be
 * set before sharing is on, so no one has to be given access first in order to take it away. `write` runs a change.
 */
const TeamNoteSharing: FC<{
    busy: boolean;
    organizationId: string;
    projectId: string;
    settings: { defaultLevel: TeamNoteLevel; enabled: boolean };
    write: (change: () => Promise<unknown>) => void;
}> = ({ busy, organizationId, projectId, settings, write }) => {
    const { t } = useLingui();
    const standIn = useStandIn();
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
        queryFn: async () => await authClient.organization.getFullOrganization({ fetchOptions: { throw: true }, query: { organizationId } }),
        queryKey: ["team-note-members", organizationId],
    });
    const levels = useQuery({
        // Every page: a level left off would read as the default.
        queryFn: async () => {
            const grants: Record<string, { level: TeamNoteLevel; memberId: string }> = {};
            let cursor: string | undefined;
            let done = false;

            while (!done) {
                const page = await queryClient.fetchQuery({
                    ...crpc.project_notes.functions.listMemberNoteLevels.queryOptions(cursor === undefined ? args : { ...args, cursor }),
                    staleTime: 0,
                });

                const listed = page?.grants ?? [];

                for (const grant of listed) {
                    grants[grant.userId] = { level: grant.level, memberId: grant.memberId };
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
    // A level set for an earlier membership of the same person applies to nothing: the default does.
    const levelOf = (member: { id: string; userId: string }): string => {
        const grant = levels.data?.[member.userId];

        return grant?.memberId === member.id ? grant.level : DEFAULT;
    };

    return (
        <div className="space-y-3">
            <div className="flex items-start gap-3">
                <Switch
                    checked={settings.enabled}
                    id={`${id}-enabled`}
                    onCheckedChange={(enabled) => write(async () => await setEnabled.mutateAsync({ ...args, enabled }))}
                    readOnly={busy}
                />
                <Label htmlFor={`${id}-enabled`}>{t`Share with project members`}</Label>
            </div>
            {!settings.enabled && <p className="text-muted-foreground text-xs">{t`Only you see the team notes until you turn sharing on.`}</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={`${id}-default`}>{t`Members by default`}</Label>
                <LevelSelect
                    busy={busy}
                    id={`${id}-default`}
                    onChange={(value) =>
                        write(async () => await setEnabled.mutateAsync({ ...args, defaultLevel: value as TeamNoteLevel, enabled: settings.enabled }))
                    }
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
                                {member.user.name || standIn(member.user.email, t`Hidden email address`)}
                            </Label>
                            <LevelSelect
                                busy={busy}
                                id={`${id}-${member.userId}`}
                                onChange={(value) =>
                                    write(async () => {
                                        await setLevel.mutateAsync({
                                            ...args,
                                            userId: member.userId,
                                            ...(value !== DEFAULT && { level: value as TeamNoteLevel }),
                                        });
                                        await levels.refetch();
                                    })
                                }
                                options={memberOptions}
                                value={levelOf(member)}
                            />
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

export default TeamNoteSharing;
