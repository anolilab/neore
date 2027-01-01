import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { GlobeIcon, LockIcon, XIcon } from "@phosphor-icons/react";
import { Badge } from "@ui/components/badge";
import { Button } from "@ui/components/button";
import { DialogAction } from "@ui/components/dialog-action";
import { Input } from "@ui/components/input";
import { Label } from "@ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@ui/components/responsive-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui/components/select";
import { Textarea } from "@ui/components/textarea";
import { memo, useCallback, useId, useState } from "react";

import CopyButton from "@/components/copy-button";
import isImeKey from "@/lib/is-ime-key";
import { showError } from "@/lib/toast";

import type { GalleryCategory } from "../../hooks/use-gallery";
import { usePublishWorkflow, useUnpublishWorkflow, useUpdateGalleryMeta } from "../../hooks/use-gallery";

interface PublishDialogProps {
    currentCategory?: GalleryCategory;
    currentDescription?: string;
    currentTags?: string[];
    isPublished: boolean;
    projectId: string;
    trigger?: React.ReactElement;
}

const CATEGORIES: { label: MessageDescriptor; value: GalleryCategory }[] = [
    { label: msg`Image generation`, value: "image" },
    { label: msg`Text & AI`, value: "text" },
    { label: msg`Video`, value: "video" },
    { label: msg`Audio`, value: "audio" },
    { label: msg`Automation`, value: "automation" },
];

const EMPTY_TAGS: string[] = [];

const PublishDialogComponent = ({
    currentCategory,
    currentDescription = "",
    currentTags = EMPTY_TAGS,
    isPublished,
    projectId,
    trigger,
}: PublishDialogProps) => {
    const { i18n, t } = useLingui();
    const [open, setOpen] = useState(false);
    const categoryId = useId();
    const [category, setCategory] = useState<GalleryCategory>(currentCategory ?? "image");
    const [tags, setTags] = useState<string[]>(currentTags);
    const [tagInput, setTagInput] = useState("");
    const [description, setDescription] = useState(currentDescription);
    // The live `isPublished` catches up a moment after a publish: until it does, the dialog already shows the published state.
    const [justPublished, setJustPublished] = useState(false);

    const publishWorkflow = usePublishWorkflow();
    const unpublishWorkflow = useUnpublishWorkflow();
    const updateMeta = useUpdateGalleryMeta();

    // The `projectId` prop is threaded down from the `/workflow/$workflowId` route
    // param, so it is a plain string that is always a real project id.
    const brandedProjectId = projectId as Id<"projects">;

    // Reset state to props on the open transition, during render rather than in
    // an effect. Keying off `open` alone also stops the reset from firing on
    // every parent redraw — `currentTags` defaults to a fresh `[]`, so an
    // effect that depends on it wiped tags the user had just typed.
    const [wasOpen, setWasOpen] = useState(open);

    if (open !== wasOpen) {
        setWasOpen(open);

        if (open) {
            setCategory(currentCategory ?? "image");
            setTags(currentTags);
            setDescription(currentDescription);
            setTagInput("");
            setJustPublished(false);
        }
    }

    const handleAddTag = useCallback(() => {
        const trimmed = tagInput.trim().toLowerCase();

        if (trimmed && !tags.includes(trimmed) && tags.length < 10) {
            setTags([...tags, trimmed]);
            setTagInput("");
        }
    }, [tagInput, tags]);

    const handleRemoveTag = useCallback(
        (tag: string) => {
            setTags(tags.filter((existing) => existing !== tag));
        },
        [tags],
    );

    const handleTagKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            // With a modifier the key publishes (`DialogAction`).
            if (e.key !== "Enter" || e.metaKey || e.ctrlKey || isImeKey(e.nativeEvent)) {
                return;
            }

            e.preventDefault();
            handleAddTag();
        },
        [handleAddTag],
    );

    const handlePublish = useCallback(async () => {
        await publishWorkflow.mutateAsync({
            category,
            projectId: brandedProjectId,
            tags,
        });
        // The dialog stays open on its published state, which shows the link.
        setJustPublished(true);

        if (description) {
            // The workflow is published either way: a failed save is shown, and the link stays on screen.
            await updateMeta
                .mutateAsync({ description, projectId: brandedProjectId })
                .catch((error: unknown) => showError(error instanceof Error ? error : t`Something went wrong`));
        }
    }, [brandedProjectId, category, tags, description, publishWorkflow, t, updateMeta]);

    const handleUnpublish = useCallback(async () => {
        await unpublishWorkflow.mutateAsync({ projectId: brandedProjectId });
        setJustPublished(false);
        setOpen(false);
    }, [brandedProjectId, unpublishWorkflow]);

    const handleUpdateMeta = useCallback(async () => {
        await updateMeta.mutateAsync({
            category,
            description,
            projectId: brandedProjectId,
            tags,
        });
        setOpen(false);
    }, [brandedProjectId, category, tags, description, updateMeta]);

    const isPending = publishWorkflow.isPending || unpublishWorkflow.isPending || updateMeta.isPending;
    const published = isPublished || justPublished;
    const linkId = useId();
    const link = typeof window === "undefined" ? "" : `${globalThis.location.origin}/workflow/published/${projectId}`;

    return (
        <Dialog onOpenChange={setOpen} open={open}>
            <DialogTrigger
                render={
                    trigger ?? (
                        <Button className="max-md:pointer-coarse:min-h-11" size="sm" variant={published ? "outline" : "default"}>
                            {published ? (
                                <>
                                    <GlobeIcon className="mr-1.5 size-4" />
                                    <Trans>Published</Trans>
                                </>
                            ) : (
                                <>
                                    <GlobeIcon className="mr-1.5 size-4" />
                                    <Trans>Publish</Trans>
                                </>
                            )}
                        </Button>
                    )
                }
            />

            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>{published ? <Trans>Manage Publication</Trans> : <Trans>Publish to Gallery</Trans>}</DialogTitle>
                    <DialogDescription>
                        {published ? (
                            <Trans>Update your workflow&apos;s gallery settings or unpublish it.</Trans>
                        ) : (
                            <Trans>Share your workflow with the community. Anyone can browse and view it; people who are signed in can fork it.</Trans>
                        )}
                    </DialogDescription>
                </DialogHeader>

                <div className="border-border/50 divide-border/50 divide-y rounded-xl border max-md:mx-4 max-md:min-h-0 max-md:overflow-y-auto">
                    {published && (
                        <div className="space-y-2 p-3">
                            <Label htmlFor={linkId}>
                                <Trans>Link to this workflow</Trans>
                            </Label>
                            <div className="flex items-center gap-1 max-md:pointer-coarse:[&_button]:min-h-11 max-md:pointer-coarse:[&_button]:min-w-11">
                                <Input id={linkId} readOnly value={link} />
                                <CopyButton textToCopy={link} />
                            </div>
                            <p className="text-muted-foreground text-xs">
                                <Trans>Anyone with the link can view it. Unpublishing closes the link; publishing again opens the same one.</Trans>
                            </p>
                        </div>
                    )}

                    <div className="space-y-2 p-3">
                        <Label>
                            <Trans>Description</Trans>
                        </Label>
                        <Textarea
                            className="resize-none"
                            onChange={(e) => setDescription(e.target.value)}
                            placeholder={t`Describe what this workflow does...`}
                            rows={3}
                            value={description}
                        />
                    </div>

                    <div className="space-y-2 p-3">
                        <Label htmlFor={categoryId}>
                            <Trans>Category</Trans>
                        </Label>
                        <Select
                            items={CATEGORIES.map((cat) => {
                                return { label: i18n._(cat.label), value: cat.value };
                            })}
                            onValueChange={(v) => setCategory(v as GalleryCategory)}
                            value={category}
                        >
                            <SelectTrigger className="max-md:pointer-coarse:min-h-11" id={categoryId}>
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {CATEGORIES.map((cat) => (
                                    <SelectItem key={cat.value} value={cat.value}>
                                        {i18n._(cat.label)}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>

                    <div className="space-y-2 p-3">
                        <Label htmlFor="publish-tag-input">
                            <Trans>Tags (up to 10)</Trans>
                        </Label>
                        <div className="flex gap-2">
                            <Input
                                className="flex-1"
                                disabled={tags.length >= 10}
                                id="publish-tag-input"
                                onChange={(e) => setTagInput(e.target.value)}
                                onKeyDown={handleTagKeyDown}
                                placeholder={t`Add a tag...`}
                                value={tagInput}
                            />
                            <Button
                                className="max-md:pointer-coarse:min-h-11"
                                disabled={!tagInput.trim() || tags.length >= 10}
                                onClick={handleAddTag}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                <Trans>Add</Trans>
                            </Button>
                        </div>
                        {tags.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                                {tags.map((tag) => (
                                    <Badge className="gap-1 pr-1" key={tag} variant="secondary">
                                        {tag}
                                        <button
                                            aria-label={t`Remove tag ${tag}`}
                                            className="hover:bg-muted-foreground/20 rounded-full p-0.5"
                                            onClick={() => handleRemoveTag(tag)}
                                            type="button"
                                        >
                                            <XIcon aria-hidden="true" className="size-3" />
                                        </button>
                                    </Badge>
                                ))}
                            </div>
                        )}
                    </div>
                </div>

                <DialogFooter className="flex gap-2 max-md:pointer-coarse:[&_button]:min-h-11">
                    {published ? (
                        <>
                            <DialogAction disabled={isPending} onClick={handleUnpublish} shortcut="none" size="sm" variant="destructive">
                                <LockIcon className="mr-1.5 size-4" />
                                <Trans>Unpublish</Trans>
                            </DialogAction>
                            <DialogAction disabled={isPending} onClick={handleUpdateMeta} shortcut="mod-enter" size="sm">
                                <Trans>Save Changes</Trans>
                            </DialogAction>
                        </>
                    ) : (
                        <DialogAction disabled={isPending} onClick={handlePublish} shortcut="mod-enter">
                            <GlobeIcon className="mr-1.5 size-4" />
                            {isPending ? <Trans>Publishing...</Trans> : <Trans>Publish to Gallery</Trans>}
                        </DialogAction>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

const PublishDialog = memo(PublishDialogComponent);

export default PublishDialog;
