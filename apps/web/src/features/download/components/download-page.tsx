"use client";

import { useLingui } from "@lingui/react/macro";
import { Button, buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { useMemo, useSyncExternalStore } from "react";

import PublicPage, { HEADING, SECTION } from "@/features/marketing/components/public-page";
import { COLUMN } from "@/features/marketing/landing-chat/column";
import { trackEvent } from "@/lib/analytics";

import type { DesktopArch, DesktopPlatform } from "../lib/detect-platform";
import { detectPlatform, isIosDevice } from "../lib/detect-platform";
import { APP_MANIFEST_HREF } from "../lib/install-prompt-store";
import { useInstallApp } from "../lib/use-install-app";

// Installers are published on the GitHub release created by .github/workflows/desktop.yml.
// A release starts as a draft, which is not visible on the public releases page, so until
// it is published the list below is empty. The URL itself never changes between releases.
const RELEASES_URL = "https://github.com/anolilab/neore/releases";

interface Installer {
    arch: DesktopArch;
    files: string;
    platform: Exclude<DesktopPlatform, "other">;
}

const PLATFORM_NAMES: Record<Exclude<DesktopPlatform, "other">, string> = {
    linux: "Linux",
    macos: "macOS",
    windows: "Windows",
};

const PLATFORMS = ["macos", "windows", "linux"] as const;

const INSTALLERS: Installer[] = [
    { arch: "arm64", files: "Apple Silicon (.dmg)", platform: "macos" },
    { arch: "x64", files: "Intel (.dmg)", platform: "macos" },
    { arch: "x64", files: "x64 (.exe)", platform: "windows" },
    { arch: "arm64", files: "ARM64 (.exe)", platform: "windows" },
    { arch: "x64", files: "x64 (.AppImage, .deb)", platform: "linux" },
    { arch: "arm64", files: "ARM64 (.AppImage, .deb)", platform: "linux" },
];

const noopSubscribe = (): (() => void) => () => {};
const getServerUserAgent = (): string => "";
const getClientUserAgent = (): string => navigator.userAgent;
const getServerTouchPoints = (): number => 0;
const getClientTouchPoints = (): number => navigator.maxTouchPoints;

const DownloadPage = () => {
    const { t } = useLingui();

    // Server render has no UA, so it renders the "other" layout and the client swaps in the
    // detected platform after hydration (useSyncExternalStore keeps the UA a stable string).
    const userAgent = useSyncExternalStore(noopSubscribe, getClientUserAgent, getServerUserAgent);
    const maxTouchPoints = useSyncExternalStore(noopSubscribe, getClientTouchPoints, getServerTouchPoints);
    const detected = useMemo(() => detectPlatform(userAgent, maxTouchPoints), [userAgent, maxTouchPoints]);
    const isIos = useMemo(() => isIosDevice(userAgent, maxTouchPoints), [userAgent, maxTouchPoints]);
    const { canInstall, install, installed } = useInstallApp(APP_MANIFEST_HREF);

    const primaryPlatform = detected.platform === "other" ? null : detected.platform;

    const track = (platform: Exclude<DesktopPlatform, "other">, arch: DesktopArch | undefined) => {
        trackEvent("desktop_download_clicked", { arch: arch ?? "unknown", platform });
    };

    return (
        <PublicPage
            action={
                primaryPlatform && (
                    <a
                        className={cn(buttonVariants({ size: "xl" }))}
                        href={RELEASES_URL}
                        onClick={() => {
                            track(primaryPlatform, detected.arch);
                        }}
                    >
                        {t`Download for ${PLATFORM_NAMES[primaryPlatform]}`}
                    </a>
                )
            }
            ground="download"
            lead={<p>{t`The desktop app gives the assistant the folders you share. It asks before it acts.`}</p>}
            title={t`On your computer`}
        >
            <section aria-label={t`All installers`} className={SECTION}>
                <div className="grid gap-x-8 gap-y-14 md:grid-cols-3">
                    {PLATFORMS.map((platform) => (
                        <div key={platform}>
                            <h2 className={HEADING}>{PLATFORM_NAMES[platform]}</h2>
                            <ul className="border-border mt-6 border-t">
                                {INSTALLERS.filter((installer) => installer.platform === platform).map(({ arch, files }) => (
                                    <li className="border-border flex items-center justify-between gap-4 border-b" key={arch}>
                                        <span>{files}</span>
                                        <a
                                            className="focus-visible:ring-ring shrink-0 rounded-md py-3 underline underline-offset-4 outline-none focus-visible:ring-2"
                                            href={RELEASES_URL}
                                            onClick={() => {
                                                track(platform, arch);
                                            }}
                                        >
                                            {t`Download`}
                                            <span className="sr-only">
                                                {" "}
                                                {PLATFORM_NAMES[platform]} {files}
                                            </span>
                                        </a>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ))}
                </div>
                <div className="text-muted-foreground mt-10 max-w-[70ch] space-y-3 text-pretty">
                    <p>{t`Downloads open the GitHub releases page. If no installers are listed there yet, the desktop release has not been published.`}</p>
                    {primaryPlatform && detected.arch === undefined && (
                        <p>{t`Your browser does not say which processor you have, so choose the matching installer above.`}</p>
                    )}
                </div>
            </section>
            {/* The region exists before its message does, so a screen reader announces the change. */}
            <div className={COLUMN} role="status">
                {installed && <p className="pt-14 text-lg">{t`Neore is installed on this device.`}</p>}
            </div>
            {!installed && canInstall && (
                <section aria-labelledby="install-in-browser" className={SECTION}>
                    <h2 className={HEADING} id="install-in-browser">
                        {t`Or from this browser`}
                    </h2>
                    <p className="text-muted-foreground mt-4 mb-7 max-w-[52ch] text-lg text-pretty">
                        {t`Or install Neore in this browser. It then opens in its own window, like an app.`}
                    </p>
                    <Button
                        onClick={() => {
                            void install();
                        }}
                        size="xl"
                        variant="outline"
                    >
                        {t`Install Neore as an app`}
                    </Button>
                </section>
            )}
            {!installed && !canInstall && isIos && (
                <p className={cn(COLUMN, "pt-14 text-lg text-pretty")}>
                    {t`To install Neore on iPhone or iPad, tap Share in Safari, then Add to Home Screen.`}
                </p>
            )}
        </PublicPage>
    );
};

export default DownloadPage;
