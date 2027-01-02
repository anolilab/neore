/**
 * Prompt-to-Workflow Dialog
 *
 * AI-powered dialog that generates a complete workflow from a natural language
 * description. Uses the `generateWorkflowFromPrompt` Lunora action.
 */
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { CircleNotchIcon, SparkleIcon } from "@phosphor-icons/react";
import { Button } from "@ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@ui/components/responsive-dialog";
import { Textarea } from "@ui/components/textarea";
import { useReactFlow } from "@xyflow/react";
import { useCallback, useState } from "react";

import isImeKey from "@/lib/is-ime-key";
import { useAction } from "@/lib/lunora/crpc";
import { showError, showInfo } from "@/lib/toast";

import { undoWorkflow } from "../stores/history-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent } from "../types";
import { onSameWorkflow } from "../utils/same-project";

/** Shown in the viewer's language; a clicked example becomes the prompt the user sends. */
const EXAMPLE_PROMPTS: MessageDescriptor[] = [
    msg`Generate an image from a text prompt and upscale it to 4x`,
    msg`Take an input image, remove the background, then apply style transfer`,
    msg`Transcribe an audio file, summarize the text with AI, then convert back to speech`,
    msg`Generate 4 images with different models and compare them side by side`,
    msg`Process a text file with AI to extract key points, then generate an image based on the summary`,
];

const PromptToWorkflowDialog = () => {
    const { i18n, t } = useLingui();
    const [isOpen, setIsOpen] = useState(false);
    const [prompt, setPrompt] = useState("");
    const [isGenerating, setIsGenerating] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const importContent = useWorkflowStore((state) => state.importContent);
    const { fitView } = useReactFlow();
    const generateWorkflow = useAction(api.workflow.generate.generateWorkflowFromPrompt);

    const handleGenerate = useCallback(async () => {
        if (!prompt.trim() || isGenerating) return;

        setIsGenerating(true);
        setError(null);

        try {
            const { isSame, result } = await onSameWorkflow(async () => await generateWorkflow({ prompt: prompt.trim() }));

            if (!isSame) {
                showError(t`Another workflow was opened while this one was generated, so the result was not used.`);
                setIsOpen(false);
            } else if (result && result.nodes && result.edges) {
                importContent({
                    edges: result.edges as WorkflowContent["edges"],
                    nodes: result.nodes as WorkflowContent["nodes"],
                    viewport: (result as { viewport?: WorkflowContent["viewport"] }).viewport,
                });
                setIsOpen(false);
                setPrompt("");
                showInfo(t`The canvas was replaced by the generated workflow.`, { action: { label: t`Undo`, onClick: undoWorkflow } });
                requestAnimationFrame(() => {
                    void fitView({ duration: 400, padding: 0.15 });
                });
            }
        } catch (error_) {
            setError(error_ instanceof Error ? error_.message : t`Failed to generate workflow`);
        }

        setIsGenerating(false);
    }, [prompt, isGenerating, generateWorkflow, importContent, fitView, t]);

    const handleExampleClick = (example: string) => {
        setPrompt(example);
    };

    return (
        <Dialog onOpenChange={setIsOpen} open={isOpen}>
            <DialogTrigger
                render={
                    <Button className="gap-2" size="sm" variant="outline">
                        <SparkleIcon className="size-4" />
                        <Trans>AI Generate</Trans>
                    </Button>
                }
            />
            <DialogContent className="max-w-lg max-md:pointer-coarse:[&_button]:min-h-11">
                <DialogHeader>
                    <DialogTitle>
                        <Trans>Generate Workflow with AI</Trans>
                    </DialogTitle>
                    <DialogDescription>
                        <Trans>Describe what you want your workflow to do and AI will generate the nodes and connections for you.</Trans>
                    </DialogDescription>
                </DialogHeader>

                {/* A sheet on a phone: taller than the screen it scrolls, down to the button that generates. */}
                <div className="space-y-4 max-md:min-h-0 max-md:overflow-y-auto max-md:px-4 max-md:pb-4">
                    <div>
                        <Textarea
                            autoFocus
                            disabled={isGenerating}
                            onChange={(e) => setPrompt(e.target.value)}
                            onKeyDown={(e) => {
                                if (!(e.key === "Enter" && (e.metaKey || e.ctrlKey)) || isImeKey(e.nativeEvent)) {
                                    return;
                                }

                                e.preventDefault();
                                void handleGenerate();
                            }}
                            placeholder={t`Describe your workflow... e.g., 'Generate an image from text, upscale it, then remove the background'`}
                            rows={3}
                            value={prompt}
                        />
                    </div>

                    {error && <div className="text-destructive bg-destructive/10 rounded-lg p-2 text-xs">{error}</div>}

                    <div>
                        <p className="text-muted-foreground mb-2 font-mono text-xs">
                            <Trans>Examples:</Trans>
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                            {EXAMPLE_PROMPTS.map((descriptor) => {
                                const example = i18n._(descriptor);

                                return (
                                    <button
                                        className="bg-surface-row hover:bg-surface-row-hover border-border/50 rounded-full border px-2.5 py-1 text-xs transition-colors"
                                        disabled={isGenerating}
                                        key={descriptor.id}
                                        onClick={() => handleExampleClick(example)}
                                        type="button"
                                    >
                                        {example.length > 50 ? `${example.slice(0, 50)}...` : example}
                                    </button>
                                );
                            })}
                        </div>
                    </div>

                    <div className="flex justify-end gap-2">
                        <Button disabled={isGenerating} onClick={() => setIsOpen(false)} variant="ghost">
                            <Trans>Cancel</Trans>
                        </Button>
                        <Button disabled={!prompt.trim() || isGenerating} onClick={handleGenerate}>
                            {isGenerating ? (
                                <>
                                    <CircleNotchIcon className="mr-1.5 size-4 animate-spin" />
                                    <Trans>Generating...</Trans>
                                </>
                            ) : (
                                <>
                                    <SparkleIcon className="mr-1.5 size-4" />
                                    <Trans>Generate</Trans>
                                </>
                            )}
                        </Button>
                    </div>
                </div>
            </DialogContent>
        </Dialog>
    );
};

export default PromptToWorkflowDialog;
