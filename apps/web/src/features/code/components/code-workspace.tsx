import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@neore/ui/components/resizable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import cn from "@neore/ui/utils/cn";
import { ColumnsIcon, XIcon } from "@phosphor-icons/react";
import type { FC, MouseEvent } from "react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import CodeSetup from "@/features/code/components/code-setup";
import type { CodeHost } from "@/features/code/components/host-details";
import HostDetails from "@/features/code/components/host-details";
import type { CodeSetupState } from "@/features/code/hooks/use-code-setup";
import type { Pane } from "@/features/code/lib/layout";
import { hostTabId, MAX_PANES } from "@/features/code/lib/layout";
import { useCodeLayoutStore } from "@/features/code/stores/code-layout-store";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import { TOUCH_TARGET } from "@/lib/touch-target";

const DESKTOP_QUERY = "(min-width: 768px)";

const subscribeDesktop = (notify: () => void): (() => void) => {
    const media = globalThis.matchMedia(DESKTOP_QUERY);

    media.addEventListener("change", notify);

    return () => media.removeEventListener("change", notify);
};

const useIsDesktop = (): boolean =>
    useSyncExternalStore(
        subscribeDesktop,
        () => globalThis.matchMedia(DESKTOP_QUERY).matches,
        () => true,
    );

const runOnMiddleClick = (event: MouseEvent, action: () => void): void => {
    if (event.button !== 1) {
        return;
    }

    event.preventDefault();
    action();
};

const EmptyPane: FC = () => {
    const { requestNoun } = useRequestWords();

    return (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center">
            <h2 className="text-sm font-semibold">
                <Trans>Pick a host or a {requestNoun}</Trans>
            </h2>
            <p className="text-muted-foreground text-sm">
                <Trans>Choose one on the left to start.</Trans>
            </p>
        </div>
    );
};

type PaneViewProps = {
    canClose: boolean;
    canSplit: boolean;
    /** The device list could not be read and none is cached: the pane shows the setup checklist, which says so and offers a retry, over its tabs. */
    devicesFailed: boolean;
    hosts: Map<string, CodeHost>;
    index: number;
    loaded: boolean;
    now: number;
    pane: Pane;
    setup: CodeSetupState;
    /** Another pane on the page already shows the setup steps: one list on the page, so this one shows the empty state. */
    setupElsewhere?: boolean;
};

const PaneView: FC<PaneViewProps> = ({ canClose, canSplit, devicesFailed, hosts, index, loaded, now, pane, setup, setupElsewhere = false }) => {
    const { t } = useLingui();
    const dispatch = useCodeLayoutStore((state) => state.dispatch);
    const focus = () => dispatch({ paneIndex: index, type: "focus" });
    // Once shown, the steps stay while the pane stays empty: skipping the last one must not pull the list (and the focused
    // button, its announcement and a failed save's message) out from under the user.
    const [setupShown, setSetupShown] = useState(false);
    // With no device list at all, saved tabs (perhaps another account's) cannot be told apart from this account's hosts: they
    // stay in the layout, out of view, and the retry is reachable. Once a read answers, the list prunes them as usual. A failed
    // refresh over a list already read keeps the tabs.
    const empty = pane.tabs.length === 0 || devicesFailed;

    if (setup === "needed" && !setupShown && empty && !setupElsewhere) {
        setSetupShown(true);
    }

    // A tab opened ends that: once it closes again, a finished setup gives way to the host prompt.
    if (setupShown && (!empty || setupElsewhere)) {
        setSetupShown(false);
    }

    const showSetup = !setupElsewhere && (setup === "needed" || (setupShown && setup === "ready"));

    if (empty) {
        return (
            <section aria-label={t`Pane ${index + 1}`} className="flex h-full min-w-0 flex-col" onFocusCapture={focus} onPointerDownCapture={focus}>
                {canClose && (
                    <div className="border-border/50 flex justify-end border-b p-1">
                        <Button
                            aria-label={t`Close pane`}
                            className={TOUCH_TARGET}
                            onClick={() => dispatch({ paneIndex: index, type: "closePane" })}
                            size="icon-sm"
                            variant="ghost"
                        >
                            <XIcon aria-hidden="true" />
                        </Button>
                    </div>
                )}
                {setup === "loading" && !setupElsewhere && (
                    <p className="text-muted-foreground flex flex-1 items-center justify-center p-6 text-sm">{t`Loading…`}</p>
                )}
                {showSetup && <CodeSetup devices={[...hosts.values()]} />}
                {/* The host prompt only once setup has answered: while it loads, the pane showing the steps says so and this one waits. */}
                {setup !== "loading" && (setup === "ready" || setupElsewhere) && !showSetup && <EmptyPane />}
            </section>
        );
    }

    const titleOf = (tabId: string): string => {
        const host = hosts.get(tabId);

        if (host) {
            return t`Host: ${host.name}`;
        }

        return loaded ? tabId : t`Loading…`;
    };
    const onMiddleClick = (event: MouseEvent, tabId: string) => runOnMiddleClick(event, () => dispatch({ paneIndex: index, tabId, type: "close" }));

    return (
        <section aria-label={t`Pane ${index + 1}`} className="flex h-full min-w-0 flex-col" onFocusCapture={focus} onPointerDownCapture={focus}>
            <Tabs
                className="min-h-0 flex-1 gap-0"
                onValueChange={(value) => typeof value === "string" && dispatch({ paneIndex: index, tabId: value, type: "activate" })}
                value={pane.active ?? null}
            >
                <div className="border-border/50 flex items-center border-b">
                    <TabsList aria-label={t`Open tabs`} className="min-w-0 flex-1 justify-start overflow-x-auto rounded-none bg-transparent p-0" variant="line">
                        {pane.tabs.map((tabId) => (
                            <div
                                className="flex shrink-0 items-center"
                                key={tabId}
                                onAuxClick={(event) => onMiddleClick(event, tabId)}
                                onMouseDown={(event) => event.button === 1 && event.preventDefault()}
                                role="presentation"
                            >
                                <TabsTrigger
                                    className="min-h-11 flex-none gap-1 px-2 md:min-h-8"
                                    onKeyDown={(event) =>
                                        (event.key === "Delete" || event.key === "Backspace") && dispatch({ paneIndex: index, tabId, type: "close" })
                                    }
                                    value={tabId}
                                >
                                    {titleOf(tabId)}
                                </TabsTrigger>
                                <button
                                    aria-label={t`Close ${titleOf(tabId)}`}
                                    className="hover:bg-muted focus-visible:ring-ring/50 text-muted-foreground flex size-8 items-center justify-center rounded-md outline-none focus-visible:ring-2 md:size-6"
                                    onClick={() => dispatch({ paneIndex: index, tabId, type: "close" })}
                                    tabIndex={-1}
                                    type="button"
                                >
                                    <XIcon aria-hidden="true" className="size-3.5" />
                                </button>
                            </div>
                        ))}
                    </TabsList>
                    <div className="flex shrink-0 items-center gap-0.5 px-1">
                        {canSplit && (
                            <Button
                                aria-label={t`Split right`}
                                className={cn("hidden md:inline-flex", TOUCH_TARGET)}
                                onClick={() => dispatch({ paneIndex: index, type: "split" })}
                                size="icon-sm"
                                title={t`Split right`}
                                variant="ghost"
                            >
                                <ColumnsIcon aria-hidden="true" />
                            </Button>
                        )}
                        {canClose && (
                            <Button
                                aria-label={t`Close pane`}
                                className={TOUCH_TARGET}
                                onClick={() => dispatch({ paneIndex: index, type: "closePane" })}
                                size="icon-sm"
                                title={t`Close pane`}
                                variant="ghost"
                            >
                                <XIcon aria-hidden="true" />
                            </Button>
                        )}
                    </div>
                </div>
                {pane.tabs.map((tabId) => {
                    const host = hosts.get(tabId);

                    return (
                        <TabsContent className="min-h-0 overflow-y-auto" key={tabId} value={tabId}>
                            {host ? <HostDetails host={host} now={now} /> : <EmptyPane />}
                        </TabsContent>
                    );
                })}
            </Tabs>
        </section>
    );
};

type CodeWorkspaceProps = {
    className?: string;
    /** The devices the shell already loaded; nothing here subscribes again. `undefined` while loading. */
    devices: CodeHost[] | undefined;
    /** The device list's last read failed. */
    devicesFailed?: boolean;
    now: number;
    /** Whether the coding setup still has an open step: an empty pane then shows the steps, not the "pick a host" message. */
    setup?: CodeSetupState;
};

/** The main area of /code: one or two panes side by side, each with its own tab strip. */
const CodeWorkspace: FC<CodeWorkspaceProps> = ({ className, devices, devicesFailed = false, now, setup = "ready" }) => {
    const { t } = useLingui();
    const layout = useCodeLayoutStore((state) => state.layout);
    const dispatch = useCodeLayoutStore((state) => state.dispatch);
    const isDesktop = useIsDesktop();
    const [hydrated, setHydrated] = useState(false);

    useEffect(() => {
        void Promise.resolve(useCodeLayoutStore.persist.rehydrate()).then(() => setHydrated(true));
    }, []);

    useEffect(() => {
        if (!(hydrated && devices)) {
            return;
        }

        const known = new Set(devices.map((device) => hostTabId(device._id)));

        dispatch({ isValid: (tabId) => known.has(tabId), type: "prune" });
    }, [devices, dispatch, hydrated]);

    const onLayoutChanged = useCallback(
        (sizes: Record<string, number>) => {
            const first = sizes["pane-0"];

            if (first !== undefined) {
                dispatch({ split: first, type: "resize" });
            }
        },
        [dispatch],
    );

    const hosts = new Map((devices ?? []).map((device) => [hostTabId(device._id), device]));
    // Only a failure with nothing read: a failed refresh over a cached list keeps the tabs it can name.
    const unreadable = devicesFailed && devices === undefined;
    const visible = isDesktop ? layout.panes : [layout.panes[layout.activePane] ?? layout.panes[0]!];
    const canSplit = isDesktop && layout.panes.length < MAX_PANES;

    return (
        <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}>
            <h1 className="sr-only">
                <Trans>Code</Trans>
            </h1>
            {visible.length === 1 ? (
                <PaneView
                    canClose={isDesktop && layout.panes.length > 1}
                    canSplit={canSplit}
                    devicesFailed={unreadable}
                    hosts={hosts}
                    index={isDesktop ? 0 : layout.activePane}
                    loaded={devices !== undefined}
                    now={now}
                    pane={visible[0]!}
                    setup={setup}
                />
            ) : (
                <ResizablePanelGroup
                    className="min-h-0 flex-1"
                    defaultLayout={{ "pane-0": layout.split, "pane-1": 100 - layout.split }}
                    key={String(hydrated)}
                    onLayoutChanged={onLayoutChanged}
                >
                    <ResizablePanel id="pane-0" minSize="20%">
                        <PaneView
                            canClose
                            canSplit={false}
                            devicesFailed={unreadable}
                            hosts={hosts}
                            index={0}
                            loaded={devices !== undefined}
                            now={now}
                            pane={visible[0]!}
                            setup={setup}
                        />
                    </ResizablePanel>
                    <ResizableHandle aria-label={t`Resize panes`} withHandle />
                    <ResizablePanel id="pane-1" minSize="20%">
                        <PaneView
                            canClose
                            canSplit={false}
                            devicesFailed={unreadable}
                            hosts={hosts}
                            index={1}
                            loaded={devices !== undefined}
                            now={now}
                            pane={visible[1]!}
                            // One setup list on the page: with the first pane empty too, it is already there.
                            setup={setup}
                            setupElsewhere={visible[0]!.tabs.length === 0 || unreadable}
                        />
                    </ResizablePanel>
                </ResizablePanelGroup>
            )}
        </div>
    );
};

export default CodeWorkspace;
