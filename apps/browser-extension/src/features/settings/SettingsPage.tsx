import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { ModelPickerButton } from "@neore/chat-ui/model-picker/model-picker-button";
import { ArrowLeftIcon, KeyboardIcon, SignOutIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState } from "react";

import { AgentBrowserSection } from "@/agent-browser/AgentBrowserSection";
import type { AgentBrowserView } from "@/agent-browser/use-agent-browser";
import { switchOff } from "@/agent-browser/use-agent-browser";
import { signOut as endSession } from "@/lib/auth-session";
import { APP_URL, LLM_GATEWAY_URL, LUNORA_URL } from "@/lib/env";
import { useSession } from "@/lib/session";
import { browserLanguage, updateSettings, useSettings } from "@/lib/settings";
import { firefoxBrowser, IS_FIREFOX } from "@/lib/target";
import { languageName } from "@/page-context/quick-prompts";

import { useModels } from "../models/use-models";

const TRANSLATE_LANGUAGES = ["ar", "de", "en", "es", "fr", "hi", "it", "ja", "ko", "nl", "pl", "pt", "ru", "sv", "tr", "uk", "zh"];

interface SettingsPageProps {
    agentBrowser: Pick<AgentBrowserView, "available" | "isElsewhere" | "state">;
    onBack: () => void;
}

const sectionTitle = "text-muted-foreground text-xs font-normal";
const row = "border-border flex min-h-12 items-center justify-between gap-3 border-b py-2 text-sm";
const pillButton =
    "border-border hover:bg-accent focus-visible:ring-ring flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-sm font-semibold focus-visible:ring-2 focus-visible:outline-none disabled:opacity-50";

export function SettingsPage({ agentBrowser, onBack }: SettingsPageProps) {
    const { data: session } = useSession();
    const settings = useSettings();
    const models = useModels();
    const [commands, setCommands] = useState<chrome.commands.Command[]>([]);
    const [isSigningOut, setIsSigningOut] = useState(false);
    const [signOutFailed, setSignOutFailed] = useState(false);
    const modelLabelId = useId();
    const languageId = useId();

    useEffect(() => {
        void chrome.commands.getAll().then(setCommands);
    }, []);

    const signOut = async (key: string) => {
        setIsSigningOut(true);
        setSignOutFailed(false);

        try {
            // First, while the session can still tell the backend: this browser is no agent's once its person has left.
            await switchOff();
            await endSession(key);
        } catch {
            setSignOutFailed(true);
        } finally {
            setIsSigningOut(false);
        }
    };

    const uiLanguage = browserLanguage().split("-", 1)[0] ?? "en";
    const languages = TRANSLATE_LANGUAGES.includes(uiLanguage) ? TRANSLATE_LANGUAGES : [uiLanguage, ...TRANSLATE_LANGUAGES];

    return (
        <div className="flex h-full flex-col">
            <header className="border-border flex shrink-0 items-center gap-1 border-b px-2 py-2">
                <button
                    aria-label="Back"
                    className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex size-8 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:outline-none"
                    onClick={onBack}
                    type="button"
                >
                    <ArrowLeftIcon aria-hidden="true" className="size-4" />
                </button>
                <h1 className="ps-1 text-sm font-semibold outline-none" data-initial-focus tabIndex={-1}>
                    Settings
                </h1>
            </header>

            <main className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-4 text-sm">
                <section aria-labelledby="settings-account" className="flex flex-col">
                    <h2 className={sectionTitle} id="settings-account">
                        Account
                    </h2>
                    <div className={row}>
                        <p className="min-w-0 truncate">{session?.user.email}</p>
                        <button
                            className={pillButton}
                            disabled={isSigningOut || !session}
                            onClick={() => {
                                if (session) {
                                    void signOut(session.sessionId);
                                }
                            }}
                            type="button"
                        >
                            <SignOutIcon aria-hidden="true" className="size-4" />
                            {isSigningOut ? "Signing out…" : "Sign out"}
                        </button>
                    </div>
                    {signOutFailed && (
                        <p className="text-destructive pt-2 text-xs" role="alert">
                            Sign-out did not finish: this browser could not forget the account. Try again.
                        </p>
                    )}
                </section>

                <section aria-labelledby="settings-chat" className="flex flex-col">
                    <h2 className={sectionTitle} id="settings-chat">
                        Chat
                    </h2>
                    <div className={row}>
                        <span id={modelLabelId}>Model for new chats</span>
                        <div aria-labelledby={modelLabelId} className="min-w-0" role="group">
                            <ModelPickerButton
                                className="h-8 max-w-[200px] gap-1 px-2 text-sm"
                                modelId={settings?.defaultModelId ?? DEFAULT_CHAT_MODEL}
                                models={models}
                                onSelect={(defaultModelId) => {
                                    void updateSettings({ defaultModelId });
                                }}
                                size="sm"
                                variant="ghost"
                            />
                        </div>
                    </div>
                    <label className={row} htmlFor={languageId}>
                        <span>Translate into</span>
                        <select
                            className="bg-background text-foreground focus-visible:ring-ring h-8 max-w-[200px] rounded-md px-1 text-sm focus-visible:ring-2 focus-visible:outline-none"
                            id={languageId}
                            onChange={(event) => {
                                void updateSettings({ translateLanguage: event.target.value });
                            }}
                            value={settings?.translateLanguage ?? uiLanguage}
                        >
                            {languages.map((tag) => (
                                <option key={tag} value={tag}>
                                    {languageName(tag)}
                                </option>
                            ))}
                        </select>
                    </label>
                </section>

                {session && agentBrowser.state && (agentBrowser.available === true || agentBrowser.state.pairing) && (
                    <AgentBrowserSection isElsewhere={agentBrowser.isElsewhere} state={agentBrowser.state} titleClass={sectionTitle} userId={session.user.id} />
                )}

                <section aria-labelledby="settings-shortcuts" className="flex flex-col">
                    <h2 className={sectionTitle} id="settings-shortcuts">
                        Keyboard shortcuts
                    </h2>
                    <dl>
                        {commands
                            .filter((command) => command.description)
                            .map((command) => (
                                <div className={row} key={command.name}>
                                    <dt>{command.description}</dt>
                                    <dd className="text-muted-foreground shrink-0 text-xs">{command.shortcut || "Not set"}</dd>
                                </div>
                            ))}
                    </dl>
                    <button
                        className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring mt-2 flex h-8 w-fit items-center gap-1.5 rounded-full px-3 text-xs focus-visible:ring-2 focus-visible:outline-none"
                        onClick={() => {
                            if (IS_FIREFOX) {
                                void firefoxBrowser()?.commands?.openShortcutSettings();
                            } else {
                                void chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
                            }
                        }}
                        type="button"
                    >
                        <KeyboardIcon aria-hidden="true" className="size-3.5" />
                        Change shortcuts
                    </button>
                </section>

                <section aria-labelledby="settings-connection" className="flex flex-col">
                    <h2 className={sectionTitle} id="settings-connection">
                        Connection
                    </h2>
                    <dl className="text-xs">
                        {[
                            ["App", APP_URL],
                            ["Backend", LUNORA_URL],
                            ["LLM gateway", LLM_GATEWAY_URL],
                        ].map(([label, value]) => (
                            <div className="border-border flex flex-col gap-0.5 border-b py-2.5" key={label}>
                                <dt className="text-muted-foreground">{label}</dt>
                                <dd className="font-mono break-all">{value || "Not configured"}</dd>
                            </div>
                        ))}
                    </dl>
                </section>
            </main>
        </div>
    );
}
