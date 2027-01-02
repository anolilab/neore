import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
    ArrowsOutSimpleIcon,
    BrainIcon,
    ColumnsIcon,
    EraserIcon,
    FileTextIcon,
    ImageIcon,
    LayoutIcon,
    MagicWandIcon,
    PaletteIcon,
    UserIcon,
    VideoCameraIcon,
} from "@phosphor-icons/react";
import { Badge } from "@ui/components/badge";
import { Button } from "@ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@ui/components/responsive-dialog";
import { ScrollArea } from "@ui/components/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs";
import { useReactFlow } from "@xyflow/react";
import { useState } from "react";

import { showInfo } from "@/lib/toast";

import { undoWorkflow } from "../stores/history-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowTemplate } from "../templates";
import { getTemplatesByCategory, resolveTemplateContent } from "../templates";

const CATEGORY_LABELS: Record<WorkflowTemplate["category"], { icon: React.ReactNode; label: MessageDescriptor }> = {
    audio: { icon: <BrainIcon className="size-4" />, label: msg`Audio` },
    automation: { icon: <BrainIcon className="size-4" />, label: msg`Automation` },
    image: { icon: <ImageIcon className="size-4" />, label: msg`Image` },
    text: { icon: <FileTextIcon className="size-4" />, label: msg`Text` },
    video: { icon: <VideoCameraIcon className="size-4" />, label: msg`Video` },
};

const ICON_MAP: Record<string, React.ReactNode> = {
    Brain: <BrainIcon className="size-5" />,
    Columns: <ColumnsIcon className="size-5" />,
    Eraser: <EraserIcon className="size-5" />,
    Image: <ImageIcon className="size-5" />,
    Maximize2: <ArrowsOutSimpleIcon className="size-5" />,
    Palette: <PaletteIcon className="size-5" />,
    User: <UserIcon className="size-5" />,
    Video: <VideoCameraIcon className="size-5" />,
    Wand2: <MagicWandIcon className="size-5" />,
};

interface TemplateCardProps {
    onSelect: (template: WorkflowTemplate) => void;
    template: WorkflowTemplate;
}

const TemplateCard = ({ onSelect, template }: TemplateCardProps) => {
    const { i18n } = useLingui();
    const icon = ICON_MAP[template.icon] ?? <ImageIcon className="size-5" />;

    return (
        <button
            className="bg-surface-row hover:bg-surface-row-hover border-border/50 flex w-full flex-col gap-3 rounded-xl border p-4 text-left transition-colors"
            onClick={() => onSelect(template)}
            type="button"
        >
            <div className="flex items-center gap-3">
                <div className="bg-primary/10 text-primary-text flex size-10 items-center justify-center rounded-lg">{icon}</div>
                <div className="min-w-0 flex-1">
                    <h3 className="truncate font-medium">{i18n._(template.name)}</h3>
                    <p className="text-muted-foreground truncate text-sm">{i18n._(template.description)}</p>
                </div>
            </div>
            {template.tags && template.tags.length > 0 && (
                <div className="flex flex-wrap gap-1">
                    {template.tags.map((tag) => (
                        <Badge key={tag.id} variant="secondary">
                            {i18n._(tag)}
                        </Badge>
                    ))}
                </div>
            )}
        </button>
    );
};

interface TemplatePickerProps {
    onTemplateSelect?: (template: WorkflowTemplate) => void;
}

const TemplatePicker = ({ onTemplateSelect }: TemplatePickerProps) => {
    const [isOpen, setIsOpen] = useState(false);
    const [activeCategory, setActiveCategory] = useState<WorkflowTemplate["category"]>("image");
    const importContent = useWorkflowStore((state) => state.importContent);
    const { fitView } = useReactFlow();
    const { i18n } = useLingui();

    const handleSelect = (template: WorkflowTemplate) => {
        importContent(resolveTemplateContent(template, i18n));
        showInfo(i18n._(msg`The canvas was replaced by the template.`), { action: { label: i18n._(msg`Undo`), onClick: undoWorkflow } });
        setIsOpen(false);
        // Give React Flow one frame to process the new nodes before fitting
        requestAnimationFrame(() => {
            void fitView({ duration: 400, padding: 0.15 });
        });
        onTemplateSelect?.(template);
    };

    const categories = Object.keys(CATEGORY_LABELS) as WorkflowTemplate["category"][];

    return (
        <Dialog onOpenChange={setIsOpen} open={isOpen}>
            <DialogTrigger
                render={
                    <Button className="gap-2" size="sm" variant="outline">
                        <LayoutIcon className="size-4" />
                        <Trans>Templates</Trans>
                    </Button>
                }
            />
            <DialogContent className="max-h-[80vh] max-w-3xl max-md:pointer-coarse:[&_button]:min-h-11">
                <DialogHeader>
                    <DialogTitle>
                        <Trans>Workflow Templates</Trans>
                    </DialogTitle>
                    <DialogDescription>
                        <Trans>Choose a template to get started quickly. Templates provide pre-configured workflows for common tasks.</Trans>
                    </DialogDescription>
                </DialogHeader>

                <Tabs
                    className="max-md:min-h-0 max-md:overflow-y-auto max-md:px-4 max-md:pb-4"
                    onValueChange={(v) => setActiveCategory(v as WorkflowTemplate["category"])}
                    value={activeCategory}
                >
                    <TabsList className="grid w-full shrink-0 grid-cols-5 max-md:pointer-coarse:h-auto">
                        {categories.map((category) => {
                            const { icon, label } = CATEGORY_LABELS[category];
                            const count = getTemplatesByCategory(category).length;

                            return (
                                <TabsTrigger className="gap-2" disabled={count === 0} key={category} value={category}>
                                    {icon}
                                    <span className="max-sm:sr-only">{i18n._(label)}</span>
                                    {count > 0 && (
                                        <Badge className="ml-1 size-5 justify-center p-0" variant="secondary">
                                            {count}
                                        </Badge>
                                    )}
                                </TabsTrigger>
                            );
                        })}
                    </TabsList>

                    {categories.map((category) => (
                        <TabsContent className="mt-4" key={category} value={category}>
                            <ScrollArea className="h-[400px] pr-4 max-md:h-auto max-md:pr-0">
                                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                    {getTemplatesByCategory(category).map((template) => (
                                        <TemplateCard key={template.id} onSelect={handleSelect} template={template} />
                                    ))}
                                    {getTemplatesByCategory(category).length === 0 && (
                                        <div className="text-muted-foreground col-span-2 flex h-32 items-center justify-center">
                                            <Trans>No templates available for this category yet.</Trans>
                                        </div>
                                    )}
                                </div>
                            </ScrollArea>
                        </TabsContent>
                    ))}
                </Tabs>
            </DialogContent>
        </Dialog>
    );
};

export default TemplatePicker;
