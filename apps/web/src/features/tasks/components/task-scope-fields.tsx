"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Label } from "@neore/ui/components/label";
import { Switch } from "@neore/ui/components/switch";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC, ReactNode } from "react";
import { useId, useRef, useState } from "react";

import { SelectorList, useToolCatalog } from "@/features/settings/components/chat/bot-tool-selection";
import { useCRPC } from "@/lib/lunora/crpc";

import type { TaskScope } from "../lib/task-board";

const NO_FILES: NonNullable<TaskScope["files"]> = { collectionIds: [], fileIds: [], ruleFileIds: [] };

interface LimitProps {
    children: ReactNode;
    description: string;
    isOn: boolean;
    label: string;
    onToggle: (isOn: boolean) => void;
}

const Limit: FC<LimitProps> = ({ children, description, isOn, label, onToggle }) => {
    const id = useId();

    return (
        <div className="space-y-2">
            <div className="flex items-center justify-between gap-4">
                <div>
                    <Label htmlFor={id}>{label}</Label>
                    <p className="text-muted-foreground text-xs" id={`${id}-hint`}>
                        {description}
                    </p>
                </div>
                <Switch aria-describedby={`${id}-hint`} checked={isOn} id={id} onCheckedChange={onToggle} />
            </div>
            {isOn && <div className="border-border space-y-3 border-l-2 pl-4">{children}</div>}
        </div>
    );
};

interface PickListProps<T extends string> {
    /** What is said with nothing to pick from. */
    empty: string;
    hasFailed: boolean;
    isLoading: boolean;
    label: string;
    onChange: (picked: T[]) => void;
    options: ReadonlyArray<{ id: T; name: string }>;
    picked: ReadonlyArray<T>;
}

/** Check boxes for one kind of entry. An entry that no longer exists stays picked, reaches nothing, and is counted until it is removed. */
const PickList = <T extends string>({ empty, hasFailed, isLoading, label, onChange, options, picked }: PickListProps<T>) => {
    const { t } = useLingui();
    const isKnown = !isLoading && !hasFailed;
    const gone = isKnown ? picked.filter((id) => options.every((option) => option.id !== id)) : [];
    const list = useRef<HTMLFieldSetElement>(null);

    return (
        <fieldset className="space-y-1 outline-none" ref={list} tabIndex={-1}>
            <legend className="text-xs font-medium">{label}</legend>
            {isLoading && (
                <p className="text-muted-foreground text-xs" role="status">
                    {t`Loading…`}
                </p>
            )}
            {hasFailed && (
                <p className="text-destructive text-xs" role="alert">
                    {t`This list could not be loaded. What you picked before stays.`}
                </p>
            )}
            {isKnown && options.length === 0 && <p className="text-muted-foreground text-xs">{empty}</p>}
            {options.length > 0 && (
                <ul className="border-border max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
                    {options.map(({ id, name }) => (
                        <li key={id}>
                            <Label className="flex cursor-pointer items-center gap-2 font-normal">
                                <Checkbox
                                    checked={picked.includes(id)}
                                    onCheckedChange={(next) => onChange(next ? [...picked, id] : picked.filter((other) => other !== id))}
                                />
                                <span className="truncate">{name}</span>
                            </Label>
                        </li>
                    ))}
                </ul>
            )}
            {gone.length > 0 && (
                <Label className="flex cursor-pointer items-center gap-2 text-xs font-normal">
                    <Checkbox
                        checked
                        onCheckedChange={() => {
                            onChange(picked.filter((id) => !gone.includes(id)));
                            // This box goes away with the entries, so the focus moves to the list it belongs to.
                            list.current?.focus();
                        }}
                    />
                    {t({
                        message: plural(gone.length, {
                            one: "# picked entry is not available here: deleted, switched off, or from another project or organization. Runs get nothing from it.",
                            other: "# picked entries are not available here: deleted, switched off, or from another project or organization. Runs get nothing from them.",
                        }),
                    })}
                </Label>
            )}
        </fieldset>
    );
};

const FilePicks = ({
    files,
    onChange,
    projectId,
}: {
    files: NonNullable<TaskScope["files"]>;
    onChange: (files: NonNullable<TaskScope["files"]>) => void;
    projectId: Id<"projects"> | undefined;
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const collections = useQuery(crpc.knowledge.collections.listCollections.queryOptions({}));
    const knowledge = useQuery(crpc.knowledge.functions.listFiles.queryOptions({}));
    const rules = useQuery(crpc.projects.functions.listProjectRuleFiles.queryOptions(projectId ? { projectId } : skipToken));

    return (
        <>
            <PickList
                empty={t`You have no collections.`}
                hasFailed={collections.isError}
                isLoading={collections.isPending}
                label={t`Collections`}
                onChange={(collectionIds) => onChange({ ...files, collectionIds })}
                options={(collections.data ?? []).map(({ _id, name }) => {
                    return { id: _id, name };
                })}
                picked={files.collectionIds}
            />
            <PickList
                empty={t`You have no knowledge files.`}
                hasFailed={knowledge.isError}
                isLoading={knowledge.isPending}
                label={t`Knowledge files`}
                onChange={(fileIds) => onChange({ ...files, fileIds })}
                options={(knowledge.data ?? []).map(({ _id, name }) => {
                    return { id: _id, name };
                })}
                picked={files.fileIds}
            />
            {(projectId !== undefined || files.ruleFileIds.length > 0) && (
                <PickList
                    empty={t`This project has no rule files.`}
                    hasFailed={rules.isError}
                    isLoading={projectId !== undefined && rules.isPending}
                    label={t`Project rule files`}
                    onChange={(ruleFileIds) => onChange({ ...files, ruleFileIds })}
                    options={(rules.data?.files ?? []).map(({ id, title }) => {
                        return { id, name: title };
                    })}
                    picked={files.ruleFileIds}
                />
            )}
        </>
    );
};

const ToolPicks = ({
    onChange,
    onPendingChange,
    tools,
}: {
    onChange: (tools: string[]) => void;
    onPendingChange: (isPending: boolean) => void;
    tools: string[];
}) => {
    const { t } = useLingui();
    const catalog = useToolCatalog();

    return (
        <SelectorList
            catalog={catalog}
            description={t`A built-in tool by its name, a server's tool as server:tool, or a whole server as server:*.`}
            label={t`Allowed tools`}
            onChange={onChange}
            onPendingChange={onPendingChange}
            values={tools}
        />
    );
};

interface TaskScopeFieldsProps {
    onChange: (scope: TaskScope) => void;
    /** Whether the tool field holds text that was not added to the list. */
    onPendingChange: (isPending: boolean) => void;
    projectId: Id<"projects"> | undefined;
    skills: { hasFailed: boolean; isLoading: boolean; options: ReadonlyArray<{ _id: Id<"skills">; name: string; slug: string }> };
    value: TaskScope;
}

/** What a task's runs may use. Each switch turns on one list, which only ever takes away: switched on and empty, a run gets none of that kind. */
const TaskScopeFields: FC<TaskScopeFieldsProps> = ({ onChange, onPendingChange, projectId, skills, value }) => {
    const { t } = useLingui();
    const headingId = useId();
    // What a switch held when it was turned off, so turning it on again brings the picks back.
    const [switchedOff, setSwitchedOff] = useState<TaskScope>({});
    const toggle = <K extends keyof TaskScope>(kind: K, isOn: boolean, empty: NonNullable<TaskScope[K]>): void => {
        if (!isOn) {
            setSwitchedOff((held) => {
                return { ...held, [kind]: value[kind] };
            });
        }

        onChange({ ...value, [kind]: isOn ? (switchedOff[kind] ?? empty) : undefined });
    };

    return (
        <div aria-labelledby={headingId} className="space-y-4" role="group">
            <div>
                <h3 className="text-sm font-medium" id={headingId}>
                    {t`Limits`}
                </h3>
                <p className="text-muted-foreground text-xs">
                    {t`Every run, repair round and sub-agent of this task is held to these. They never give a run more than it would have.`}
                </p>
            </div>
            <Limit
                description={t`Runs get only the tools you list. With none listed, they get no tools.`}
                isOn={value.tools !== undefined}
                label={t`Limit tools`}
                onToggle={(isOn) => {
                    onPendingChange(false);
                    toggle("tools", isOn, []);
                }}
            >
                <ToolPicks onChange={(tools) => onChange({ ...value, tools })} onPendingChange={onPendingChange} tools={value.tools ?? []} />
            </Limit>
            <Limit
                description={t`Runs read only the knowledge and project files you pick, and no team notes. With none picked, they read none. A collection someone else shares is read only while the task's project has it attached.`}
                isOn={value.files !== undefined}
                label={t`Limit files`}
                onToggle={(isOn) => toggle("files", isOn, NO_FILES)}
            >
                <FilePicks files={value.files ?? NO_FILES} onChange={(files) => onChange({ ...value, files })} projectId={projectId} />
            </Limit>
            <Limit
                description={t`Sub-agents of this task may run only as the skills you pick. The agent above is not affected.`}
                isOn={value.skillIds !== undefined}
                label={t`Limit skills`}
                onToggle={(isOn) => toggle("skillIds", isOn, [])}
            >
                <PickList
                    empty={t`You have no skills switched on.`}
                    hasFailed={skills.hasFailed}
                    isLoading={skills.isLoading}
                    label={t`Skills`}
                    onChange={(skillIds) => onChange({ ...value, skillIds })}
                    options={skills.options.map((skill) => {
                        return { id: skill._id, name: `/${skill.slug} — ${skill.name}` };
                    })}
                    picked={value.skillIds ?? []}
                />
            </Limit>
        </div>
    );
};

export default TaskScopeFields;
