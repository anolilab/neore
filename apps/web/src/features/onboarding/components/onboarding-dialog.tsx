"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import cn from "@neore/ui/utils/cn";
import type { OnboardingError } from "@onboardjs/react";
import { OnboardingErrorBoundary, OnboardingProvider, useOnboarding } from "@onboardjs/react";
import {
    ArrowLeftIcon,
    ArrowRightIcon,
    BrainIcon,
    ChatCircleIcon,
    CheckIcon,
    CircleNotchIcon,
    FileTextIcon,
    ImageIcon,
    MagnifyingGlassIcon,
    RepeatIcon,
    SparkleIcon,
    TerminalIcon,
} from "@phosphor-icons/react";
import { AnimatePresence, motion, MotionConfig } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import GitHostStep from "@/features/code/components/git-host-step";
import { useCodeModeEnabled } from "@/features/code/hooks/use-code-mode-enabled";
import { useUserPreferences } from "@/features/layout/hooks/use-ui-state";
import { handOffLandingMessage } from "@/features/marketing/stores/landing-store";
import { trackEvent } from "@/lib/analytics";

import { useGaveUpAfter } from "../hooks/use-gave-up-after";
import useOnboardingPlugins from "../hooks/use-onboarding-plugins";
import { shouldShowOnboarding } from "../should-show-onboarding";
import type { NeoreOnboardingPayload, OnboardingPath } from "../steps";
import { ONBOARDING_FLOW_ID, ONBOARDING_PATH_STEPS, ONBOARDING_PERSISTENCE_KEY, onboardingSteps } from "../steps";
import SetupChecklist from "./setup-checklist";

/** How long Next on the first step waits for the Code check before it goes on without it. */
const CODE_CHECK_WAIT_MS = 1500;

const STEP_ICONS: Record<NeoreOnboardingPayload["icon"], React.ReactNode> = {
    "brain-circuit": <BrainIcon aria-hidden="true" className="size-8" />,
    "file-text": <FileTextIcon aria-hidden="true" className="size-8" />,
    "message-square": <ChatCircleIcon aria-hidden="true" className="size-8" />,
    repeat: <RepeatIcon aria-hidden="true" className="size-8" />,
    sparkles: <SparkleIcon aria-hidden="true" className="size-8" />,
    terminal: <TerminalIcon aria-hidden="true" className="size-8" />,
};

const useStepTranslations = () => {
    const { t } = useLingui();

    return useMemo(() => {
        return {
            "canvas-editor-description": t`Write long-form content in a side-by-side canvas editor. Go from chat to finished document without switching tools.`,
            "canvas-title": t`Built-in Canvas Editor`,
            "media-generation-description": t`Generate images and videos with leading image and video models, all from the same chat.`,
            "media-title": t`Create Images and Videos`,
            "code-setup-description": t`Here is what coding agents need. Skip any step and finish it later on the Code page.`,
            "code-setup-title": t`Set up coding`,
            "models-title": t`30+ Models, One Chat`,
            "multi-model-description": t`Use models from many providers in a single conversation. Switch models mid-chat to compare answers.`,
            "one-workspace-description": t`One workspace for chat, images, video, documents, and code. 30+ AI models, one subscription.`,
            "start-chatting-description": t`Pick a starting point or jump straight into chat.`,
            "start-title": t`Start Your First Chat`,
            "welcome-title": t`Welcome to Neore`,
        };
    }, [t]);
};

/** Template cards shown on the final step to drive activation */
interface PromptTemplate {
    icon: React.ReactNode;
    label: string;
    prompt: string;
}

const usePromptTemplates = (): PromptTemplate[] => {
    const { t } = useLingui();

    return [
        {
            icon: <ChatCircleIcon aria-hidden="true" className="size-4" />,
            label: t`Write something`,
            prompt: t`Help me write a professional email to introduce myself to a new team.`,
        },
        {
            icon: <ImageIcon aria-hidden="true" className="size-4" />,
            label: t`Generate an image`,
            prompt: t`Generate an image of a cozy reading nook with warm lighting and plants.`,
        },
        {
            icon: <RepeatIcon aria-hidden="true" className="size-4" />,
            label: t`Compare models`,
            prompt: t`Compare how different AI models explain quantum computing to a beginner.`,
        },
        {
            icon: <MagnifyingGlassIcon aria-hidden="true" className="size-4" />,
            label: t`Research a topic`,
            prompt: t`Research the latest developments in renewable energy storage technology.`,
        },
    ];
};

const TemplatePicker: React.FC<{
    onSelectTemplate: (prompt: string) => void;
}> = ({ onSelectTemplate }) => {
    const templates = usePromptTemplates();

    return (
        <div className="mt-2 grid w-full max-w-sm grid-cols-2 gap-2">
            {templates.map((template) => (
                <button
                    className="border-border hover:border-primary/50 hover:bg-primary/5 flex items-center gap-2 rounded-lg border p-3 text-left text-xs transition-colors"
                    key={template.label}
                    onClick={() => onSelectTemplate(template.prompt)}
                    type="button"
                >
                    <span className="text-primary-text shrink-0">{template.icon}</span>
                    <span className="font-medium">{template.label}</span>
                </button>
            ))}
        </div>
    );
};

/** Navigate to /chat with a template's prompt pre-filled, marked: the person picked it, they did not type it. */
const navigateToChatWithPrompt = (prompt: string): void => {
    try {
        handOffLandingMessage(prompt, "suggestion");
    } catch {
        // sessionStorage unavailable — will navigate without pre-fill
    }

    globalThis.location.assign("/chat?initialMessage=true");
};

/** The first step's two ways in: the tour of what chat can do, or the setup for coding agents. */
const PathPicker: React.FC<{ onChange: (path: OnboardingPath) => void; value: OnboardingPath }> = ({ onChange, value }) => {
    const { t } = useLingui();
    const options: { description: string; icon: React.ReactNode; id: OnboardingPath; label: string }[] = [
        {
            description: t`Talk to any model and make images and documents.`,
            icon: <ChatCircleIcon aria-hidden="true" className="size-4" />,
            id: "chat",
            label: t`Chat`,
        },
        {
            description: t`Set up coding agents on your computers.`,
            icon: <TerminalIcon aria-hidden="true" className="size-4" />,
            id: "code",
            label: t`Code`,
        },
    ];

    return (
        <div aria-label={t`How do you want to start?`} className="mt-2 grid w-full max-w-sm grid-cols-2 gap-2" role="group">
            {options.map((option) => (
                <button
                    aria-pressed={value === option.id}
                    className={cn(
                        "flex flex-col items-start gap-1 rounded-lg border p-3 text-left text-xs transition-colors",
                        value === option.id ? "border-primary bg-primary/5" : "border-border hover:border-primary/50 hover:bg-primary/5",
                    )}
                    key={option.id}
                    onClick={() => onChange(option.id)}
                    type="button"
                >
                    <span className="flex items-center gap-2 text-sm font-medium">
                        <span className="text-primary-text shrink-0">{option.icon}</span>
                        {option.label}
                    </span>
                    <span className="text-muted-foreground">{option.description}</span>
                </button>
            ))}
        </div>
    );
};

/** `codeEnabled` is `undefined` while the check runs. */
const OnboardingContent = ({ codeEnabled, onComplete }: { codeEnabled: boolean | undefined; onComplete: () => void }) => {
    const { t } = useLingui();
    const { currentStep, goToStep, loading, next, previous, skip } = useOnboarding();
    const translations = useStepTranslations();
    const contentRef = useRef<HTMLDivElement>(null);
    const [direction, setDirection] = useState(1); // 1 = forward, -1 = backward
    const [showSuccess, setShowSuccess] = useState(false);

    // The first step's choice decides which steps follow; the later steps belong to one path each.
    const [choice, setChoice] = useState<OnboardingPath>("chat");
    // The Code path counts only while Code mode is on; a choice left from before it was withdrawn falls back to the tour.
    const path: OnboardingPath = currentStep?.id === "code" || (choice === "code" && codeEnabled === true) ? "code" : "chat";

    // A tour restored on the Code step never saw the picker: remember the choice, so Back or a progress dot to the welcome
    // step and then Next return here.
    useEffect(() => {
        if (currentStep?.id === "code") {
            setChoice("code");
        }
    }, [currentStep?.id]);

    // A tour saved on the Code step, reopened once Code mode is no longer offered, starts over at the welcome step.
    useEffect(() => {
        if (codeEnabled === false && currentStep?.id === "code") {
            void goToStep("welcome");
        }
    }, [codeEnabled, currentStep?.id, goToStep]);
    const pathSteps = onboardingSteps.filter((step) => ONBOARDING_PATH_STEPS[path].includes(String(step.id)));
    const currentIndex = Math.max(
        0,
        pathSteps.findIndex((step) => step.id === currentStep?.id),
    );
    const isFirstStep = currentStep?.id === "welcome";
    const isLastStep = currentIndex === pathSteps.length - 1;
    const totalSteps = pathSteps.length;
    const progressPercentage = ((currentIndex + 1) / totalSteps) * 100;

    const payload = currentStep?.payload as NeoreOnboardingPayload | undefined;

    // Track onboarding start on mount
    const hasTrackedStart = useRef(false);

    useEffect(() => {
        if (hasTrackedStart.current) {
            return;
        }

        hasTrackedStart.current = true;
        trackEvent("onboarding_started", {});
    }, []);

    // Focus management: move focus to content when step changes
    useEffect(() => {
        if (contentRef.current) {
            contentRef.current.focus({ preventScroll: true });
        }
    }, [currentIndex]);

    const finishOnboarding = useCallback(
        (prompt?: string, destination = "/chat") => {
            setShowSuccess(true);

            // Brief success state before navigating
            setTimeout(() => {
                onComplete();
                void next();

                if (prompt) {
                    navigateToChatWithPrompt(prompt);
                } else {
                    globalThis.location.assign(destination);
                }
            }, 800);
        },
        [onComplete, next],
    );

    // On the first step Next waits for the Code check: an early click would skip the choice it offers.
    // It waits a moment at most: a blocked flag script answers only after its retries give up, and nobody should wait on that.
    const codeCheckGaveUp = useGaveUpAfter(CODE_CHECK_WAIT_MS);
    const waitsForCodeCheck = isFirstStep && codeEnabled === undefined && !codeCheckGaveUp;
    const handleNext = useCallback(async () => {
        if (waitsForCodeCheck) {
            return;
        }

        setDirection(1);

        if (isLastStep) {
            trackEvent("onboarding_completed", { path });
            finishOnboarding(undefined, path === "code" ? "/code" : "/chat");

            return;
        }

        trackEvent("onboarding_step_completed", {
            path,
            step_id: String(currentStep?.id ?? "unknown"),
            step_index: currentIndex,
        });

        // The coding path is not in the tour's chain of steps, so it is entered by name.
        await (isFirstStep && path === "code" ? goToStep("code") : next());
    }, [waitsForCodeCheck, isLastStep, isFirstStep, path, goToStep, next, finishOnboarding, currentStep?.id, currentIndex]);

    const handlePrevious = useCallback(async () => {
        setDirection(-1);

        await (currentStep?.id === "code" ? goToStep("welcome") : previous());
    }, [currentStep?.id, goToStep, previous]);

    const handleSkip = useCallback(() => {
        trackEvent("onboarding_skipped", { at_step: String(currentStep?.id ?? "unknown") });
        onComplete();
        void skip();
    }, [onComplete, skip, currentStep?.id]);

    const handleGoToStep = useCallback(
        async (stepId: string, index: number) => {
            // The dots wait for the Code check as Next does: one tapped early would skip the choice it offers.
            if (waitsForCodeCheck) {
                return;
            }

            setDirection(index > currentIndex ? 1 : -1);
            await goToStep(stepId);
        },
        [waitsForCodeCheck, goToStep, currentIndex],
    );

    // Keyboard navigation
    const handleKeyDown = useCallback(
        (event: React.KeyboardEvent) => {
            // The keys step the tour only from the wizard itself: on a control inside it (the Chat/Code choice, a checklist
            // button) the arrows and Enter are that control's own.
            if (event.target !== event.currentTarget && event.key !== "Escape") {
                return;
            }

            switch (event.key) {
                case "ArrowLeft": {
                    if (!isFirstStep) {
                        event.preventDefault();
                        void handlePrevious();
                    }

                    break;
                }
                case "ArrowRight":
                case "Enter": {
                    if (!isLastStep || event.key === "Enter") {
                        event.preventDefault();
                        void handleNext();
                    }

                    break;
                }

                case "Escape": {
                    event.preventDefault();
                    handleSkip();
                    break;
                }

                default: {
                    break;
                }
            }
        },
        [isFirstStep, isLastStep, handleNext, handlePrevious, handleSkip],
    );

    // Success state after completing the flow
    if (showSuccess) {
        return (
            <Dialog open>
                <DialogPopup className="w-full max-w-md overflow-hidden" showCloseButton={false}>
                    <DialogTitle className="sr-only">{t`Onboarding complete`}</DialogTitle>
                    <div className="flex min-h-[280px] flex-col items-center justify-center gap-4 px-8 py-12">
                        <motion.div
                            animate={{ opacity: 1, scale: 1 }}
                            className="bg-primary/10 text-primary-text flex size-16 items-center justify-center rounded-full"
                            initial={{ opacity: 0, scale: 0.5 }}
                            transition={{ duration: 0.3, ease: "easeOut" }}
                        >
                            <CheckIcon aria-hidden="true" className="size-8" />
                        </motion.div>
                        <motion.p
                            animate={{ opacity: 1 }}
                            className="font-heading text-xl font-semibold"
                            initial={{ opacity: 0 }}
                            transition={{ delay: 0.15, duration: 0.2 }}
                        >
                            {t`You're all set!`}
                        </motion.p>
                        <span className="sr-only" role="status">
                            {path === "code" ? t`Onboarding complete. Redirecting to Code.` : t`Onboarding complete. Redirecting to chat.`}
                        </span>
                    </div>
                </DialogPopup>
            </Dialog>
        );
    }

    // Show loading spinner while engine is hydrating
    if (loading.isHydrating) {
        return (
            <Dialog open>
                <DialogPopup className="w-full max-w-md overflow-hidden" showCloseButton={false}>
                    <DialogTitle className="sr-only">{t`Loading onboarding`}</DialogTitle>
                    <div className="flex min-h-[300px] items-center justify-center">
                        <CircleNotchIcon aria-hidden="true" className="text-muted-foreground size-6 animate-spin" />
                        <span className="sr-only">{t`Loading onboarding`}</span>
                    </div>
                </DialogPopup>
            </Dialog>
        );
    }

    if (!payload) {
        return null;
    }

    const title = translations[payload.title as keyof typeof translations] ?? payload.title;
    const description = translations[payload.description as keyof typeof translations] ?? payload.description;

    const motionVariants = {
        animate: { opacity: 1, x: 0 },
        exit: { opacity: 0, x: direction > 0 ? -40 : 40 },
        initial: { opacity: 0, x: direction > 0 ? 40 : -40 },
    };

    const isCodeStep = currentStep?.id === "code";
    const finishLabel = path === "code" ? t`Open Code` : t`Just start chatting`;

    return (
        <Dialog open>
            <DialogPopup className={cn("w-full overflow-hidden", isCodeStep ? "max-w-xl" : "max-w-md")} showCloseButton={false}>
                <DialogTitle className="sr-only">{t`Welcome to Neore`}</DialogTitle>
                <div
                    aria-label={t`Onboarding wizard`}
                    // Capped to the screen and scrolling as a whole, so a short phone screen still reaches the actions at the bottom.
                    className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-y-auto"
                    onKeyDown={handleKeyDown}
                    ref={contentRef}
                    role="region"
                    tabIndex={-1}
                >
                    {/* Progress bar */}
                    <div className="bg-muted h-1 w-full">
                        <div
                            aria-label={t`Onboarding progress`}
                            aria-valuemax={100}
                            aria-valuemin={0}
                            aria-valuenow={Math.round(progressPercentage)}
                            className="bg-primary h-full transition-[width] duration-300 ease-out"
                            role="progressbar"
                            style={{ width: `${progressPercentage}%` }}
                        />
                    </div>

                    {/* Step content with animation */}
                    <div
                        className={cn(
                            "relative flex items-center justify-center overflow-hidden px-8 pt-8 pb-6",
                            currentStep?.id === "start" ? "min-h-[340px]" : "min-h-[280px]",
                            isCodeStep && "items-start",
                        )}
                    >
                        <AnimatePresence initial={false} mode="wait">
                            <motion.div
                                animate={motionVariants.animate}
                                className={cn("flex flex-col items-center gap-4 text-center", isCodeStep && "w-full")}
                                exit={motionVariants.exit}
                                initial={motionVariants.initial}
                                key={currentStep?.id}
                                transition={{ duration: 0.2, ease: "easeOut" }}
                            >
                                <div className="bg-primary/10 text-primary-text flex size-16 items-center justify-center rounded-2xl">
                                    {STEP_ICONS[payload.icon]}
                                </div>
                                <h2 className="font-heading text-xl font-semibold">{title}</h2>
                                <p className="text-muted-foreground max-w-sm text-sm leading-relaxed">{description}</p>
                                {isFirstStep && codeEnabled === true && <PathPicker onChange={setChoice} value={choice} />}
                                {currentStep?.id === "start" && <TemplatePicker onSelectTemplate={(prompt: string) => finishOnboarding(prompt)} />}
                                {isCodeStep && (
                                    <div className="max-h-[min(50vh,360px)] w-full overflow-y-auto text-left">
                                        <SetupChecklist extra={<GitHostStep withAction={false} />} serverFormShown={false} surface="dialog" />
                                    </div>
                                )}
                            </motion.div>
                        </AnimatePresence>
                    </div>

                    {/* Live region for screen readers */}
                    <div aria-live="polite" className="sr-only" role="status">
                        {t`Step ${currentIndex + 1} of ${totalSteps}: ${title}`}
                    </div>

                    {/* Progress dots — clickable, with adequate touch targets */}
                    <nav aria-label={t`Onboarding steps`} className="flex items-center justify-center gap-1 pb-6">
                        {pathSteps.map((step, index) => (
                            <button
                                aria-current={index === currentIndex ? "step" : undefined}
                                aria-label={t`Go to step ${index + 1}`}
                                className="flex items-center justify-center p-2"
                                key={step.id}
                                onClick={() => {
                                    void handleGoToStep(String(step.id), index);
                                }}
                                type="button"
                            >
                                <span
                                    className={cn(
                                        "block h-1.5 rounded-full transition-[width,background-color] duration-300",
                                        index === currentIndex ? "bg-primary w-6" : "bg-muted-foreground/30 group-hover:bg-muted-foreground/50 w-1.5",
                                    )}
                                />
                            </button>
                        ))}
                    </nav>

                    {/* Actions */}
                    <div className="border-t px-8 py-4">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                {!isFirstStep && (
                                    <Button
                                        className="text-muted-foreground"
                                        onClick={() => {
                                            void handlePrevious();
                                        }}
                                        size="sm"
                                        variant="ghost"
                                    >
                                        <ArrowLeftIcon aria-hidden="true" className="mr-1 size-4" />
                                        {t`Back`}
                                    </Button>
                                )}
                                {isFirstStep ? (
                                    <Button className="text-muted-foreground" onClick={handleSkip} size="sm" variant="ghost">
                                        {t`Skip tour`}
                                        <ArrowRightIcon aria-hidden="true" className="ml-1 size-4" />
                                    </Button>
                                ) : (
                                    <Button className="text-muted-foreground" onClick={handleSkip} size="sm" variant="ghost">
                                        {t`Skip`}
                                    </Button>
                                )}
                            </div>
                            <Button
                                disabled={loading.isEngineProcessing || waitsForCodeCheck}
                                onClick={() => {
                                    void handleNext();
                                }}
                                size="sm"
                            >
                                {loading.isEngineProcessing ? <CircleNotchIcon aria-hidden="true" className="mr-1 size-4 animate-spin" /> : null}
                                {isLastStep ? finishLabel : t`Next`}
                                {!isLastStep && <ArrowRightIcon aria-hidden="true" className="ml-1 size-4" />}
                            </Button>
                        </div>
                    </div>
                </div>
            </DialogPopup>
        </Dialog>
    );
};

const OnboardingDialog = () => {
    const { onboardingCompleted, setOnboardingCompleted } = useUserPreferences();
    const { data: settings } = useUserSettings();
    // The Code path is only offered where Code mode is: it ends on a page that is not there otherwise.
    const codeEnabled = useCodeModeEnabled();
    const { user } = useIsAnonymous();
    // Saving the end takes a moment, and an answer of the settings from before it can still arrive meanwhile.
    const [isEnding, setIsEnding] = useState(false);

    const endTour = async () => {
        setIsEnding(true);
        await setOnboardingCompleted(true);
        setIsEnding(false);
    };

    const handleFlowComplete = () => {
        void endTour();

        try {
            localStorage.removeItem(ONBOARDING_PERSISTENCE_KEY);
        } catch {
            // Ignore storage errors
        }
    };

    const plugins = useOnboardingPlugins();

    // Until the account's settings are read, `onboardingCompleted` is this browser's default, `false` for a returning person too. A new
    // account has none, which reads as `null`.
    if (settings === undefined || isEnding || !shouldShowOnboarding({ onboardingCompleted, user })) {
        return null;
    }

    return (
        <OnboardingErrorBoundary
            fallback={null}
            onError={(error: OnboardingError) => {
                console.warn("[Onboarding] Error boundary caught:", error.originalError);
                // Mark as completed so user isn't stuck
                void endTour();
            }}
        >
            <MotionConfig reducedMotion="user">
                <OnboardingProvider
                    flowId={ONBOARDING_FLOW_ID}
                    localStoragePersistence={{
                        key: ONBOARDING_PERSISTENCE_KEY,
                        ttl: 7 * 24 * 60 * 60 * 1000, // 7 days
                    }}
                    onFlowComplete={handleFlowComplete}
                    plugins={plugins}
                    steps={onboardingSteps}
                >
                    <OnboardingContent codeEnabled={codeEnabled} onComplete={handleFlowComplete} />
                </OnboardingProvider>
            </MotionConfig>
        </OnboardingErrorBoundary>
    );
};

export default OnboardingDialog;
