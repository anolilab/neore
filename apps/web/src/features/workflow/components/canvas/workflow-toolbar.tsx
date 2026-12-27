import { Trans, useLingui } from "@lingui/react/macro";
import {
    ArrowsOutIcon,
    ArrowsOutSimpleIcon,
    BrainIcon,
    CaretDownIcon,
    CaretRightIcon,
    ChatCircleDotsIcon,
    CodeIcon,
    ColumnsIcon,
    EraserIcon,
    FileIcon,
    GitBranchIcon,
    HourglassIcon,
    ImageIcon,
    ListChecksIcon,
    MagicWandIcon,
    MicrophoneIcon,
    MonitorIcon,
    PaletteIcon,
    PenNibIcon,
    RobotIcon,
    ScissorsIcon,
    SelectionIcon,
    SlidersHorizontalIcon,
    SpeakerHighIcon,
    TargetIcon,
    TextTIcon,
    UserIcon,
    VideoCameraIcon,
} from "@phosphor-icons/react";
import { buttonVariants } from "@ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/components/tooltip";
import cn from "@ui/utils/cn";
import { useState } from "react";

import type { WorkflowNodeType } from "../../types";
import NODE_CONFIGS from "../../types";

interface ToolbarNodeItem {
    icon: React.ComponentType<{ className?: string }>;
    type: WorkflowNodeType;
}

interface ToolbarGroup {
    children: ToolbarNodeItem[];
    icon: React.ComponentType<{ className?: string }>;
    type: WorkflowNodeType;
}

type ToolbarEntry = ToolbarGroup | ToolbarNodeItem;

const isGroup = (entry: ToolbarEntry): entry is ToolbarGroup => "children" in entry && (entry as ToolbarGroup).children.length > 0;

const TOOLBAR_ENTRIES: ToolbarEntry[] = [
    // Grouped base nodes with their compatible operations
    {
        children: [
            { icon: MagicWandIcon, type: "img2img" },
            { icon: ArrowsOutSimpleIcon, type: "upscale" },
            { icon: EraserIcon, type: "inpaint" },
            { icon: ArrowsOutIcon, type: "outpaint" },
            { icon: ScissorsIcon, type: "background-removal" },
            { icon: PenNibIcon, type: "object-editor" },
            { icon: UserIcon, type: "character-ref" },
            { icon: PaletteIcon, type: "style-ref" },
            { icon: ColumnsIcon, type: "parallel-compare" },
            { icon: TargetIcon, type: "controlnet" },
            { icon: SlidersHorizontalIcon, type: "advanced-controls" },
        ],
        icon: ImageIcon,
        type: "image",
    },
    {
        children: [{ icon: VideoCameraIcon, type: "image-to-video" }],
        icon: VideoCameraIcon,
        type: "video",
    },
    {
        children: [{ icon: MicrophoneIcon, type: "transcription" }],
        icon: SpeakerHighIcon,
        type: "audio",
    },
    // Standalone utility nodes
    { icon: TextTIcon, type: "text" },
    { icon: ListChecksIcon, type: "input" },
    { icon: BrainIcon, type: "ai" },
    { icon: RobotIcon, type: "agent" },
    { icon: ChatCircleDotsIcon, type: "ask" },
    { icon: HourglassIcon, type: "wait" },
    { icon: CodeIcon, type: "code" },
    { icon: FileIcon, type: "file" },
    { icon: MonitorIcon, type: "output" },
    { icon: GitBranchIcon, type: "branch" },
    // Layout / organization
    { icon: SelectionIcon, type: "group" },
];

const NodeButton = ({
    icon: Icon,
    indented = false,
    onDragStart,
    type,
}: ToolbarNodeItem & { indented?: boolean; onDragStart: (e: React.DragEvent, type: WorkflowNodeType) => void }) => {
    const { i18n } = useLingui();
    const config = NODE_CONFIGS[type];

    return (
        <Tooltip>
            <TooltipTrigger
                render={
                    <button
                        aria-label={i18n._(config.label)}
                        className={cn(buttonVariants({ size: "icon", variant: "ghost" }), "size-9 cursor-grab active:cursor-grabbing", indented && "ml-2")}
                        draggable
                        onDragStart={(e) => onDragStart(e, type)}
                        type="button"
                    >
                        <div
                            className="flex size-5 items-center justify-center rounded"
                            style={{
                                backgroundColor: `${config.color}20`,
                                color: config.color,
                            }}
                        >
                            <Icon aria-hidden="true" className="size-3.5" />
                        </div>
                    </button>
                }
            />
            <TooltipContent side="right">
                <p className="font-medium">{i18n._(config.label)}</p>
                <p className="text-muted-foreground text-xs">{i18n._(config.description)}</p>
            </TooltipContent>
        </Tooltip>
    );
};

const WorkflowToolbar = () => {
    const { i18n, t } = useLingui();
    const [expandedGroups, setExpandedGroups] = useState<Set<WorkflowNodeType>>(new Set());

    const onDragStart = (event: React.DragEvent, nodeType: WorkflowNodeType) => {
        const { dataTransfer } = event;

        dataTransfer.setData("application/workflow-node", nodeType);
        dataTransfer.effectAllowed = "move";
    };

    const toggleGroup = (type: WorkflowNodeType) => {
        setExpandedGroups((previous) => {
            const next = new Set(previous);

            if (next.has(type)) {
                next.delete(type);
            } else {
                next.add(type);
            }

            return next;
        });
    };

    // Separate grouped from standalone for the divider
    const grouped = TOOLBAR_ENTRIES.filter(isGroup);
    const standalone = TOOLBAR_ENTRIES.filter((e) => !isGroup(e)) as ToolbarNodeItem[];

    return (
        <div className="absolute top-1/2 left-4 z-10 -translate-y-1/2">
            <div className="surface-raised flex flex-col gap-0.5 rounded-xl p-1.5">
                {/* Grouped base nodes */}
                {grouped.map((group) => {
                    const config = NODE_CONFIGS[group.type];
                    const isExpanded = expandedGroups.has(group.type);
                    const GroupIcon = group.icon;
                    const Chevron = isExpanded ? CaretDownIcon : CaretRightIcon;
                    const groupLabel = i18n._(config.label);

                    return (
                        <div key={group.type}>
                            {/* Group header row */}
                            <div className="flex items-center gap-0.5">
                                <NodeButton icon={GroupIcon} onDragStart={onDragStart} type={group.type} />
                                <Tooltip>
                                    <TooltipTrigger
                                        render={
                                            <button
                                                aria-expanded={isExpanded}
                                                aria-label={isExpanded ? t`Collapse ${groupLabel} operations` : t`Expand ${groupLabel} operations`}
                                                className={cn(
                                                    buttonVariants({ variant: "ghost" }),
                                                    "h-5 w-5 rounded p-0",
                                                    isExpanded && "text-foreground",
                                                    !isExpanded && "text-muted-foreground",
                                                )}
                                                onClick={() => toggleGroup(group.type)}
                                                type="button"
                                            >
                                                <Chevron aria-hidden="true" className="size-3" />
                                            </button>
                                        }
                                    />
                                    <TooltipContent side="right">
                                        <p className="text-xs">{isExpanded ? <Trans>Collapse</Trans> : <Trans>Expand {groupLabel} operations</Trans>}</p>
                                    </TooltipContent>
                                </Tooltip>
                            </div>

                            {/* Expanded children */}
                            {isExpanded && (
                                <div className="mt-0.5 mb-1 ml-4 flex flex-col gap-0.5 border-l pl-0.5" style={{ borderColor: `${config.color}40` }}>
                                    {group.children.map(({ icon, type }) => (
                                        <NodeButton icon={icon} indented key={type} onDragStart={onDragStart} type={type} />
                                    ))}
                                </div>
                            )}
                        </div>
                    );
                })}

                {/* Divider */}
                <div className="border-border/50 my-1 border-t" />

                {/* Standalone utility nodes */}
                {standalone.map(({ icon, type }) => (
                    <NodeButton icon={icon} key={type} onDragStart={onDragStart} type={type} />
                ))}
            </div>
        </div>
    );
};

export default WorkflowToolbar;
