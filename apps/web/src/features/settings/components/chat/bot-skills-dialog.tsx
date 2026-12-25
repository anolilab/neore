"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { MAX_ENABLED_SKILLS } from "@neore/backend/skills/constants";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import type { ListedSkill } from "@/features/skills/components/skill-item";
import useTaskProjects from "@/features/tasks/hooks/use-task-projects";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

/** A bot's skill set as stored (`bots/skill-selection.ts`); absent = the user's enabled skills. */
export interface BotSkillSelection {
    exclude: Id<"skills">[];
    include: Id<"skills">[];
    mode: "only" | "shared";
}

export interface BotSkillsTarget {
    _id: string;
    homeProjectId?: Id<"projects">;
    name: string;
    skillSelection?: BotSkillSelection;
}

/** The Select's value for "no home project": a project id is never empty. */
const NO_PROJECT = "";

/** Runs the save and sorts out how it ended; kept out of the component, whose compiler skips a try with conditionals. */
const runSave = async (save: () => Promise<unknown>): Promise<"conflict" | "failed" | "saved"> => {
    try {
        await save();

        return "saved";
    } catch (error: unknown) {
        // The client error carries the server's code on `data`, and on itself as well in some paths: both are read.
        const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };

        return (data?.code ?? code) === "CONFLICT" ? "conflict" : "failed";
    }
};

/**
 * The stored form of a pick: "only" keeps no exclusions (the dialog keeps them meanwhile, so a switch back to shared loses
 * none), and shared mode with no list is the default, stored as none.
 */
const storedSelection = (selection: BotSkillSelection): BotSkillSelection | null => {
    if (selection.mode === "only") {
        return { ...selection, exclude: [] };
    }

    return selection.include.length === 0 && selection.exclude.length === 0 ? null : selection;
};

/** What a save stored: the bots list takes it before the dialog closes. */
export interface SavedBotSkills {
    homeProjectId: Id<"projects"> | null;
    skillSelection: BotSkillSelection | null;
}

interface BotSkillsDialogProps {
    bot: BotSkillsTarget | null;
    /** Closes the dialog of this bot, never one opened for another bot since. */
    onClose: (botId: string) => void;
    /** Called once a save landed, before the dialog closes. */
    onSaved: (botId: string, saved: SavedBotSkills) => Promise<void>;
}

const BotSkillsForm: FC<BotSkillsDialogProps & { bot: BotSkillsTarget; onSavingChange: (saving: boolean) => void }> = ({
    bot,
    onClose,
    onSaved,
    onSavingChange,
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const modeLabelId = useId();
    const sharedId = useId();
    const onlyId = useId();
    const includeLabelId = useId();
    const excludeLabelId = useId();
    const projectId = useId();
    const getSkills = useAction(api.skills.functions.getSkills);
    const { data: session } = useAuthSession();
    const updateMutation = useMutation(crpc.bots.functions.updateBot.mutationOptions());
    const [selection, setSelection] = useState<BotSkillSelection>(bot.skillSelection ?? { exclude: [], include: [], mode: "shared" });
    const [homeProject, setHomeProject] = useState<string>(bot.homeProjectId ?? NO_PROJECT);
    const {
        data: skills,
        isError,
        isPending,
    } = useQuery({
        // The listing adds each skill's state for this user (`skills/functions.ts#calculateSkills`), as the skills page reads it.
        queryFn: async (): Promise<ListedSkill[]> => await getSkills({ sortBy: "alphabetical" }),
        // The listing depends on the active organization (its shared skills), so each organization reads its own.
        queryKey: ["bot-skills-dialog", "skills", session?.session.activeOrganizationId ?? null],
        // Read anew each time the dialog opens: a skill installed, enabled or removed elsewhere since must show as it is now.
        staleTime: 0,
    });
    const projectList = useTaskProjects(bot.homeProjectId ?? "");
    const activeOrganizationId = session?.session.activeOrganizationId ?? undefined;
    const projects = [...new Map([...projectList.readableProjects, ...projectList.projects].map((project) => [project._id, project])).values()];
    const picked = projects.find((project) => project._id === homeProject);
    // A chat is filed in an organization's project only when it starts in that organization (`chat/functions.ts#createThread`).
    const elsewhere = Boolean(picked?.organizationId) && picked?.organizationId !== activeOrganizationId;
    const stored = new Set(bot.skillSelection?.include);
    const storedExcluded = new Set(bot.skillSelection?.exclude);
    // A skill the user has added: their own, an installed one, or a shared one they turned on. Only those can join a bot's set.
    // One the set holds or leaves out already stays listed, so it can always be changed back.
    const added = (skills ?? []).filter(
        (skill) => skill.enabled || skill.isInstalled || skill.userId === session?.user.id || stored.has(skill._id) || storedExcluded.has(skill._id),
    );
    // A skill the set holds that is gone (deleted or uninstalled since): listed by its id so it can be taken out.
    const gone = skills ? [...stored].filter((id) => skills.every((skill) => skill._id !== id)) : [];
    const goneExcluded = skills ? [...storedExcluded].filter((id) => skills.every((skill) => skill._id !== id)) : [];
    // A skill the set leaves out stays listed too, off or gone since, so it can always be let back in.
    const enabled = added.filter((skill) => (skill.enabled || storedExcluded.has(skill._id)) && !selection.include.includes(skill._id));

    const toggle = (list: "exclude" | "include", skillId: Id<"skills">, checked: boolean) => {
        if (checked && selection[list].length >= MAX_ENABLED_SKILLS) {
            toast.error(t`A bot can list at most ${MAX_ENABLED_SKILLS} skills here.`);

            return;
        }

        const next = checked ? [...selection[list], skillId] : selection[list].filter((id) => id !== skillId);

        setSelection({
            ...selection,
            [list]: next,
            // An included skill is never also excluded.
            ...(list === "include" && checked && { exclude: selection.exclude.filter((id) => id !== skillId) }),
        });
    };

    const handleSave = async () => {
        const skillsChanged = JSON.stringify(storedSelection(selection)) !== JSON.stringify(bot.skillSelection ?? null);
        const projectChanged = homeProject !== (bot.homeProjectId ?? NO_PROJECT);

        if (!skillsChanged && !projectChanged) {
            onClose(bot._id);

            return;
        }

        const next: SavedBotSkills = {
            homeProjectId: homeProject === NO_PROJECT ? null : (homeProject as Id<"projects">),
            skillSelection: storedSelection(selection),
        };

        onSavingChange(true);

        const outcome = await runSave(
            async () =>
                await updateMutation.mutateAsync({
                    botId: bot._id as Id<"bots">,
                    // Made from what the dialog opened with: a set or project saved elsewhere since is never overwritten.
                    expectedSkills: { homeProjectId: bot.homeProjectId ?? null, skillSelection: bot.skillSelection ?? null },
                    patch: {
                        ...(skillsChanged && { skillSelection: next.skillSelection }),
                        ...(projectChanged && { homeProjectId: next.homeProjectId }),
                    },
                }),
        );

        onSavingChange(false);

        if (outcome === "conflict") {
            toast.error(t`This bot's skills or home project were changed elsewhere. Close this dialog and open it again to see them.`);

            return;
        }

        if (outcome === "failed") {
            toast.error(t`Could not save the bot's skills and home project.`);

            return;
        }

        await onSaved(bot._id, next);
        toast.success(t`The bot's skills and home project were saved`);
        onClose(bot._id);
    };

    const skillList = (list: "exclude" | "include", offered: { _id: Id<"skills">; name: string; slug?: string }[], labelId: string) => (
        <div aria-labelledby={labelId} className="max-h-56 space-y-2 overflow-y-auto" role="group">
            {offered.map((skill) => {
                const id = `${labelId}-${skill._id}`;

                return (
                    <div className="flex items-center gap-2" key={skill._id}>
                        <Checkbox
                            checked={selection[list].includes(skill._id)}
                            disabled={updateMutation.isPending}
                            id={id}
                            onCheckedChange={(checked) => toggle(list, skill._id, checked)}
                        />
                        <Label className="font-normal" htmlFor={id}>
                            {skill.name} {skill.slug && <span className="text-muted-foreground">/{skill.slug}</span>}
                        </Label>
                    </div>
                );
            })}
        </div>
    );

    return (
        <>
            <DialogHeader>
                <DialogTitle>{t`Skills for ${bot.name}`}</DialogTitle>
                <DialogDescription>{t`The skills this bot's chats list and can run with a slash command, and the project its new chats start in.`}</DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-5">
                <div className="space-y-2">
                    <Label id={modeLabelId}>{t`Skills`}</Label>
                    <RadioGroup
                        aria-labelledby={modeLabelId}
                        disabled={updateMutation.isPending}
                        onValueChange={(next: unknown) => setSelection({ ...selection, mode: next === "only" ? "only" : "shared" })}
                        value={selection.mode}
                    >
                        <div className="flex items-center gap-2">
                            <RadioGroupItem id={sharedId} value="shared" />
                            <Label htmlFor={sharedId}>{t`Shared skills`}</Label>
                        </div>
                        <div className="flex items-center gap-2">
                            <RadioGroupItem id={onlyId} value="only" />
                            <Label htmlFor={onlyId}>{t`Only these`}</Label>
                        </div>
                    </RadioGroup>
                </div>
                {isPending && (
                    <p className="text-muted-foreground text-sm" role="status">
                        {t`Loading your skills…`}
                    </p>
                )}
                {isError && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Your skills could not be loaded.`}
                    </p>
                )}
                {skills && added.length === 0 && gone.length === 0 && <p className="text-muted-foreground text-sm">{t`You have no skills yet.`}</p>}
                {added.length + gone.length > 0 && (
                    <div className="space-y-2">
                        <Label id={includeLabelId}>{selection.mode === "only" ? t`These skills` : t`Also these`}</Label>
                        {skillList(
                            "include",
                            [
                                ...added,
                                ...gone.map((id) => {
                                    return { _id: id, name: t`A removed skill` };
                                }),
                            ],
                            includeLabelId,
                        )}
                    </div>
                )}
                {selection.mode === "shared" && enabled.length + goneExcluded.length > 0 && (
                    <div className="space-y-2">
                        <Label id={excludeLabelId}>{t`Not these`}</Label>
                        {skillList(
                            "exclude",
                            [
                                ...enabled,
                                ...goneExcluded.map((id) => {
                                    return { _id: id, name: t`A removed skill` };
                                }),
                            ],
                            excludeLabelId,
                        )}
                    </div>
                )}
                <div className="space-y-2">
                    <Label htmlFor={projectId}>{t`Home project`}</Label>
                    <Select disabled={updateMutation.isPending} onValueChange={(next: string | null) => setHomeProject(next ?? NO_PROJECT)} value={homeProject}>
                        <SelectTrigger id={projectId}>
                            <SelectValue>
                                {(value: string | null) =>
                                    value === null || value === NO_PROJECT
                                        ? t`No home project`
                                        : (projects.find((project) => project._id === value)?.title ?? t`A project you cannot see`)
                                }
                            </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value={NO_PROJECT}>{t`No home project`}</SelectItem>
                            {projects.map((project) => (
                                <SelectItem key={project._id} value={project._id}>
                                    {project.title}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    {projectList.failed && (
                        <div className="flex flex-wrap items-center gap-2" role="alert">
                            <p className="text-destructive text-xs">{t`Your projects could not be loaded.`}</p>
                            <Button onClick={projectList.retry} size="sm" type="button" variant="outline">
                                {t`Retry`}
                            </Button>
                        </div>
                    )}
                    {projectList.hasMore && (
                        <Button disabled={projectList.isLoadingMore} onClick={projectList.loadMore} size="sm" type="button" variant="outline">
                            {t`Load more`}
                        </Button>
                    )}
                    <p className="sr-only" role="status">
                        {projectList.isLoadingMore && t`Loading more projects…`}
                    </p>
                    {elsewhere && (
                        <p className="text-muted-foreground text-xs">{t`This project belongs to another organization: only chats with this bot started there use it.`}</p>
                    )}
                    <p className="text-muted-foreground text-xs">{t`A new chat with this bot starts in this project, unless you pick another one.`}</p>
                </div>
            </DialogPanel>
            <DialogFooter>
                <Button disabled={updateMutation.isPending} onClick={() => onClose(bot._id)} type="button" variant="outline">
                    {t`Cancel`}
                </Button>
                <DialogAction disabled={updateMutation.isPending || isPending} onClick={handleSave} type="button">
                    {updateMutation.isPending ? t`Saving…` : t`Save`}
                </DialogAction>
                <p className="sr-only" role="status">
                    {updateMutation.isPending && t`Saving…`}
                </p>
            </DialogFooter>
        </>
    );
};

/**
 * Which skills a bot's chats list and may run, and the project its new chats start in. "Shared skills" keeps the user's
 * enabled skills, less "Not these", plus "Also these"; "Only these" keeps just "Also these". A skill can be on for one bot
 * while it is off in plain chats.
 */
const BotSkillsDialog: FC<BotSkillsDialogProps> = ({ bot, onClose, onSaved }) => {
    // While a save is out the dialog stays open: closed and reopened meanwhile, the save's end would close the new one.
    const [saving, setSaving] = useState(false);

    return (
        <Dialog
            onOpenChange={(open: boolean) => {
                if (!open && bot && !saving) {
                    onClose(bot._id);
                }
            }}
            open={bot !== null}
        >
            <DialogContent>{bot && <BotSkillsForm bot={bot} key={bot._id} onClose={onClose} onSaved={onSaved} onSavingChange={setSaving} />}</DialogContent>
        </Dialog>
    );
};

export default BotSkillsDialog;
