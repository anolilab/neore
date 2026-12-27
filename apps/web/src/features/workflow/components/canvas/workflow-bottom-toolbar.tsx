import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
    ArrowsOutIcon,
    ArrowsOutSimpleIcon,
    BrainIcon,
    ChatCircleDotsIcon,
    ChatCircleIcon,
    CodeIcon,
    ColumnsIcon,
    CursorIcon,
    EraserIcon,
    FileIcon,
    GitBranchIcon,
    HandIcon,
    HourglassIcon,
    ImageIcon,
    ListChecksIcon,
    MagicWandIcon,
    MagnifyingGlassIcon,
    MicrophoneIcon,
    MinusIcon,
    MonitorIcon,
    PaletteIcon,
    PenNibIcon,
    PlusIcon,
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
import { Popover, PopoverContent, PopoverTrigger } from "@ui/components/responsive-popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/components/tooltip";
import cn from "@ui/utils/cn";
import { useReactFlow, useViewport } from "@xyflow/react";

import { useWorkflowStore } from "../../stores/workflow-store";
import type { WorkflowNodeType } from "../../types";
import NODE_CONFIGS from "../../types";

interface QuickAddEntry {
    icon: React.ComponentType<{ className?: string }>;
    type: WorkflowNodeType;
}

interface QuickAddGroup {
    items: QuickAddEntry[];
    label: MessageDescriptor;
}

const QUICK_ADD_GROUPS: QuickAddGroup[] = [
    {
        items: [
            { icon: ImageIcon, type: "image" },
            { icon: MagicWandIcon, type: "img2img" },
            { icon: ArrowsOutSimpleIcon, type: "upscale" },
            { icon: EraserIcon, type: "inpaint" },
            { icon: ArrowsOutIcon, type: "outpaint" },
            { icon: ScissorsIcon, type: "background-removal" },
            { icon: PenNibIcon, type: "object-editor" },
            { icon: UserIcon, type: "character-ref" },
            { icon: PaletteIcon, type: "style-ref" },
            { icon: TargetIcon, type: "controlnet" },
            { icon: ColumnsIcon, type: "parallel-compare" },
            { icon: SlidersHorizontalIcon, type: "advanced-controls" },
        ],
        label: msg`Image`,
    },
    {
        items: [
            { icon: VideoCameraIcon, type: "video" },
            { icon: VideoCameraIcon, type: "image-to-video" },
        ],
        label: msg`Video`,
    },
    {
        items: [
            { icon: SpeakerHighIcon, type: "audio" },
            { icon: MicrophoneIcon, type: "transcription" },
        ],
        label: msg`Audio`,
    },
    {
        items: [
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
            { icon: SelectionIcon, type: "group" },
            { icon: ChatCircleIcon, type: "comment" },
        ],
        label: msg`Utility`,
    },
];

const WorkflowBottomToolbar = () => {
    const { getViewport, setViewport, zoomIn, zoomOut } = useReactFlow();
    const { zoom } = useViewport();
    const canvasMode = useWorkflowStore((state) => state.canvasMode);
    const setCanvasMode = useWorkflowStore((state) => state.setCanvasMode);
    const addNode = useWorkflowStore((state) => state.addNode);
    const selectNode = useWorkflowStore((state) => state.selectNode);
    const { i18n, t } = useLingui();

    const handleZoomReset = () => {
        const vp = getViewport();

        void setViewport({ x: vp.x, y: vp.y, zoom: 1 }, { duration: 200 });
    };

    const handleAddNode = (type: WorkflowNodeType) => {
        const vp = getViewport();
        // Place new node near the visible center of the viewport
        const x = -vp.x / vp.zoom + 200;
        const y = -vp.y / vp.zoom + 200;
        const nodeId = addNode(type, { x, y }, { label: i18n._(NODE_CONFIGS[type].defaultLabel) });

        selectNode(nodeId);
    };

    const zoomPercent = Math.round(zoom * 100);

    const iconButton = (active = false) =>
        cn(
            buttonVariants({ size: "icon", variant: "ghost" }),
            "size-8 rounded-lg transition-colors",
            active && "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground",
        );

    return (
        <div className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2">
            <div className="surface-raised flex items-center gap-0.5 rounded-2xl p-1.5">
                {/* Add node */}
                <Popover>
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <PopoverTrigger
                                    render={
                                        <button aria-label={t`Add node`} className={iconButton()} type="button">
                                            <PlusIcon className="size-4" />
                                        </button>
                                    }
                                />
                            }
                        />
                        <TooltipContent side="top">
                            <Trans>Add node</Trans>
                        </TooltipContent>
                    </Tooltip>

                    <PopoverContent align="center" aria-label={t`Add node`} className="w-auto max-w-[320px] p-2" side="top" sideOffset={8}>
                        <div className="space-y-2">
                            {QUICK_ADD_GROUPS.map((group) => (
                                <div key={group.label.id}>
                                    <p className="text-muted-foreground mb-1 px-1 font-mono text-xs">{i18n._(group.label)}</p>
                                    <div className="grid grid-cols-6 gap-0.5">
                                        {group.items.map(({ icon: Icon, type }) => {
                                            const config = NODE_CONFIGS[type];

                                            return (
                                                <Tooltip key={type}>
                                                    <TooltipTrigger
                                                        render={
                                                            <button
                                                                aria-label={i18n._(config.label)}
                                                                className={cn(buttonVariants({ size: "icon", variant: "ghost" }), "size-9 rounded-lg")}
                                                                onClick={() => handleAddNode(type)}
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
                                                    <TooltipContent side="top">
                                                        <p className="text-xs font-medium">{i18n._(config.label)}</p>
                                                    </TooltipContent>
                                                </Tooltip>
                                            );
                                        })}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </PopoverContent>
                </Popover>

                <div className="bg-border/50 mx-0.5 h-5 w-px" />

                {/* Select mode */}
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                aria-label={t`Select mode`}
                                aria-pressed={canvasMode === "select"}
                                className={iconButton(canvasMode === "select")}
                                onClick={() => setCanvasMode("select")}
                                type="button"
                            >
                                <CursorIcon aria-hidden="true" className="size-4" />
                            </button>
                        }
                    />
                    <TooltipContent side="top">
                        <Trans>Select</Trans>
                    </TooltipContent>
                </Tooltip>

                {/* Pan mode */}
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                aria-label={t`Pan mode`}
                                aria-pressed={canvasMode === "pan"}
                                className={iconButton(canvasMode === "pan")}
                                onClick={() => setCanvasMode("pan")}
                                type="button"
                            >
                                <HandIcon aria-hidden="true" className="size-4" />
                            </button>
                        }
                    />
                    <TooltipContent side="top">
                        <Trans>Hand (pan)</Trans>
                    </TooltipContent>
                </Tooltip>

                <div className="bg-border/50 mx-0.5 h-5 w-px" />

                {/* Zoom out */}
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button aria-label={t`Zoom out`} className={iconButton()} onClick={() => zoomOut({ duration: 200 })} type="button">
                                <MinusIcon aria-hidden="true" className="size-4" />
                            </button>
                        }
                    />
                    <TooltipContent side="top">
                        <Trans>Zoom out</Trans>
                    </TooltipContent>
                </Tooltip>

                {/* Zoom display + reset */}
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                // Named by the figure it shows first, so a speech-input user can say what they see.
                                aria-label={`${zoomPercent}%, ${t`Reset zoom`}`}
                                className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 min-w-[3.75rem] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium tabular-nums transition-colors"
                                onClick={handleZoomReset}
                                type="button"
                            >
                                <MagnifyingGlassIcon aria-hidden="true" className="size-3.5 shrink-0" />
                                {zoomPercent}%
                            </button>
                        }
                    />
                    <TooltipContent side="top">
                        <Trans>Reset zoom (100%)</Trans>
                    </TooltipContent>
                </Tooltip>

                {/* Zoom in */}
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button aria-label={t`Zoom in`} className={iconButton()} onClick={() => zoomIn({ duration: 200 })} type="button">
                                <PlusIcon aria-hidden="true" className="size-4" />
                            </button>
                        }
                    />
                    <TooltipContent side="top">
                        <Trans>Zoom in</Trans>
                    </TooltipContent>
                </Tooltip>
            </div>
        </div>
    );
};

export default WorkflowBottomToolbar;
