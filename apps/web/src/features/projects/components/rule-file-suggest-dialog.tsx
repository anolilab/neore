"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Textarea } from "@neore/ui/components/textarea";
import { useId, useState } from "react";
import { toast } from "sonner";

import { getLocalizedError } from "@/features/auth/lib/utilities";

import { useCreateRuleFileProposal } from "../hooks/use-rule-file-proposals";
import { useStillShown } from "../hooks/use-still-shown";
import { patternsOf } from "../lib/rule-file-import";
import type { RuleFileMode, SuggestedRuleFile } from "../lib/rule-file-proposal";

export type RuleFileSuggestionTarget = { file: SuggestedRuleFile; op: "remove" | "replace" } | { op: "add" };

/** A member's change to one rule file, a new one, or the removal of one, with why. The owner decides. */
const RuleFileSuggestDialog = ({ onClose, projectId, target }: { onClose: () => void; projectId: string; target: RuleFileSuggestionTarget }) => {
    const { t } = useLingui();
    const id = useId();
    const { isPending, mutateAsync } = useCreateRuleFileProposal();
    const existing = target.op === "add" ? undefined : target.file;
    const [title, setTitle] = useState(existing?.title ?? "");
    const [mode, setMode] = useState<RuleFileMode>(existing?.mode ?? "always");
    const [patterns, setPatterns] = useState((existing?.globs ?? []).join("\n"));
    const [description, setDescription] = useState(existing?.description ?? "");
    const [content, setContent] = useState(existing?.content ?? "");
    const [note, setNote] = useState("");
    const [newId] = useState(() => crypto.randomUUID());
    const removing = target.op === "remove";
    const fileId = existing?.id ?? newId;
    const titles = { add: t`Suggest a new rule file`, remove: t`Suggest removing this file`, replace: t`Suggest a change` };
    const shown = useStillShown();

    const send = async () => {
        const file = {
            content,
            ...(mode === "auto" && { description: description.trim() }),
            ...(mode === "glob" && { globs: patternsOf(patterns) }),
            id: fileId,
            mode,
            title: title.trim(),
        };

        try {
            await mutateAsync({
                // The file this change was written from, so one written against an older file is refused.
                ...(existing && { base: existing }),
                ...(!removing && { file }),
                fileId,
                ...(note.trim() && { note: note.trim() }),
                op: target.op,
                projectId: projectId as Id<"projects">,
            });
            toast.success(t`Suggestion sent`);

            if (shown.current) {
                onClose();
            }
        } catch (error) {
            toast.error(getLocalizedError({ error, t }));
        }
    };

    return (
        <Dialog onOpenChange={(open) => !open && onClose()} open>
            <DialogContent className="max-w-2xl">
                <DialogHeader>
                    <DialogTitle>{titles[target.op]}</DialogTitle>
                    <DialogDescription>{t`The project's owner decides whether your change is applied.`}</DialogDescription>
                </DialogHeader>
                <DialogPanel className="max-h-[65vh] min-h-0 flex-1 space-y-3 overflow-y-auto">
                    {removing && <p className="text-sm">{existing?.title}</p>}
                    {!removing && (
                        <>
                            <div className="space-y-1">
                                <Label htmlFor={`${id}-title`}>{t`Name`}</Label>
                                <Input autoComplete="off" id={`${id}-title`} onChange={(event) => setTitle(event.target.value)} value={title} />
                            </div>
                            <div aria-labelledby={`${id}-mode`} className="space-y-1" role="group">
                                <span className="text-sm font-medium" id={`${id}-mode`}>{t`Applies`}</span>
                                <RadioGroup className="flex gap-4" onValueChange={(next) => setMode(next as RuleFileMode)} value={mode}>
                                    <Label className="flex items-center gap-2 font-normal">
                                        <RadioGroupItem value="always" />
                                        {t`Always`}
                                    </Label>
                                    <Label className="flex items-center gap-2 font-normal">
                                        <RadioGroupItem value="glob" />
                                        {t`When files match`}
                                    </Label>
                                    <Label className="flex items-center gap-2 font-normal">
                                        <RadioGroupItem value="auto" />
                                        {t`When needed`}
                                    </Label>
                                </RadioGroup>
                            </div>
                            {mode === "auto" && (
                                <div className="space-y-1">
                                    <Label htmlFor={`${id}-description`}>{t`When to read it`}</Label>
                                    <Input
                                        autoComplete="off"
                                        id={`${id}-description`}
                                        onChange={(event) => setDescription(event.target.value)}
                                        value={description}
                                    />
                                </div>
                            )}
                            {mode === "glob" && (
                                <div className="space-y-1">
                                    <Label htmlFor={`${id}-patterns`}>{t`File patterns, one per line`}</Label>
                                    <Textarea
                                        id={`${id}-patterns`}
                                        onChange={(event) => setPatterns(event.target.value)}
                                        rows={2}
                                        spellCheck={false}
                                        value={patterns}
                                    />
                                </div>
                            )}
                            <div className="space-y-1">
                                <Label htmlFor={`${id}-content`}>{t`Instructions`}</Label>
                                <Textarea id={`${id}-content`} onChange={(event) => setContent(event.target.value)} rows={10} spellCheck value={content} />
                            </div>
                        </>
                    )}
                    <div className="space-y-1">
                        <Label htmlFor={`${id}-note`}>{t`Why this change?`}</Label>
                        <Textarea id={`${id}-note`} onChange={(event) => setNote(event.target.value)} rows={2} spellCheck value={note} />
                        <p className="text-muted-foreground text-xs">{t`Optional. Shown to whoever reviews it.`}</p>
                    </div>
                </DialogPanel>
                <DialogFooter className="border-border/50 border-t" variant="bare">
                    <Button onClick={onClose} type="button" variant="ghost">
                        {t`Cancel`}
                    </Button>
                    <DialogAction disabled={isPending} onClick={async () => await send()} shortcut="mod-enter" type="button">
                        {t`Send suggestion`}
                    </DialogAction>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default RuleFileSuggestDialog;
