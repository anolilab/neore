import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { EyeIcon, FlowArrowIcon, GitForkIcon, SparkleIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { Badge } from "@ui/components/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@ui/components/card";

import type { GalleryCategory, GalleryWorkflow } from "../../hooks/use-gallery";

interface GalleryCardProps {
    workflow: GalleryWorkflow;
}

const CATEGORY_COLORS: Record<GalleryCategory, string> = {
    audio: "bg-success/15 text-success-foreground",
    automation: "bg-warning/15 text-foreground",
    image: "bg-primary/15 text-primary-text",
    text: "bg-info/15 text-info-foreground",
    video: "bg-destructive/15 text-destructive",
};

/** Display names for the gallery categories. */
const GALLERY_CATEGORY_LABELS: Record<GalleryCategory, MessageDescriptor> = {
    audio: msg`Audio`,
    automation: msg`Automation`,
    image: msg`Image`,
    text: msg`Text`,
    video: msg`Video`,
};

/** Translatable name of a gallery category, or `undefined` for an unknown/absent one. */
export const getGalleryCategoryLabel = (category: string | null | undefined): MessageDescriptor | undefined =>
    category && Object.hasOwn(GALLERY_CATEGORY_LABELS, category) ? GALLERY_CATEGORY_LABELS[category as GalleryCategory] : undefined;

const formatCount = (count: number): string => {
    if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;

    return String(count);
};

/** A card is a link to the workflow's read-only page: its title is the link, stretched over the whole card. */
const GalleryCard = ({ workflow }: GalleryCardProps) => {
    const { i18n } = useLingui();
    const categoryLabel = getGalleryCategoryLabel(workflow.galleryCategory);
    const categoryColor = workflow.galleryCategory ? CATEGORY_COLORS[workflow.galleryCategory] : CATEGORY_COLORS.automation;

    return (
        <Card className="hover:bg-muted/40 group relative transition-colors">
            {workflow.galleryFeatured && (
                <div className="absolute top-2 right-2">
                    <SparkleIcon aria-hidden="true" className="text-muted-foreground size-4" />
                </div>
            )}

            <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2">
                    <div
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg"
                        style={{
                            backgroundColor: workflow.color ? `${workflow.color}20` : "var(--muted)",
                            color: workflow.color ?? "var(--muted-foreground)",
                        }}
                    >
                        <FlowArrowIcon className="size-4" />
                    </div>
                    <Link
                        className="focus-visible:after:ring-ring truncate text-sm outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset"
                        params={{ workflowId: workflow._id }}
                        to="/workflow/published/$workflowId"
                    >
                        {workflow.title}
                    </Link>
                </CardTitle>
                {workflow.description && <CardDescription className="line-clamp-2 text-xs">{workflow.description}</CardDescription>}
            </CardHeader>

            <CardContent className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                    <Badge className={`px-1.5 py-0 ${categoryColor}`} variant="secondary">
                        {categoryLabel ? i18n._(categoryLabel) : workflow.galleryCategory}
                    </Badge>
                    {workflow.galleryTags.slice(0, 3).map((tag) => (
                        <Badge className="px-1.5 py-0" key={tag} variant="outline">
                            {tag}
                        </Badge>
                    ))}
                </div>

                <div className="text-muted-foreground flex items-center gap-3 text-xs">
                    <span className="flex items-center gap-1">
                        <FlowArrowIcon className="size-3" />
                        <Plural one="# node" other="# nodes" value={workflow.nodeCount} />
                    </span>
                    <span className="flex items-center gap-1">
                        <GitForkIcon className="size-3" />
                        {formatCount(workflow.galleryForkCount)}
                    </span>
                    <span className="flex items-center gap-1">
                        <EyeIcon className="size-3" />
                        {formatCount(workflow.galleryViewCount)}
                    </span>
                </div>
            </CardContent>
        </Card>
    );
};

export default GalleryCard;
