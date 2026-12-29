/**
 * A page whose certificate the system does not trust. Electron refuses it as before, so the page that led there is gone; then the panel's
 * controls say what is wrong, and the person may open that one address, with that one certificate, until they quit. Only the page of the
 * person's own tab asks: whatever a page loads, a redirect and an agent's tab are refused without a question.
 */
import type { WebContents } from "electron";

import type { RefusedCertificate, UntrustedCertificate } from "./certificate.js";
import { judgeCertificate, secureAddress } from "./certificate.js";
import { PERSON_PROFILE } from "./profile.js";
import type { Questions } from "./questions.js";
import { insistsOnTrust } from "./session.js";
import { siteAccess } from "./site-access.js";

interface Refusal {
    address: string;
    isRedirect: boolean;
    judgement: RefusedCertificate | UntrustedCertificate;
    url: string;
}

const CHANGED = "It is not the certificate you accepted for this address before.";

/** Answers whether the tab stands at a page that was refused for its certificate. `tell` says something in place of the page. */
export const routeCertificates = (contents: WebContents, profile: string, questions: Questions, tell: (text: string) => void): (() => boolean) => {
    const page: { isRedirect: boolean; refusal?: Refusal } = { isRedirect: false };

    const warn = async (refusal: Refusal, certificate: UntrustedCertificate): Promise<void> => {
        const { address, url } = refusal;
        const { session } = contents;
        const isCurrent = (): boolean => page.refusal === refusal && !contents.isDestroyed();

        // Electron does not say that a site has told browsers never to go on, and would go on.
        if (await insistsOnTrust(session, new URL(url).hostname)) {
            if (isCurrent()) {
                tell(`${address} was not opened. Its certificate is not trusted, and this site has asked browsers never to open it then.`);
            }

            return;
        }

        if (!isCurrent()) {
            return;
        }

        const before = siteAccess.certificateOf(profile, address);
        const problems = before === undefined ? certificate.problems : [CHANGED, ...certificate.problems];
        const { allow } = await questions.ask({ ...certificate, kind: "certificate", problems, site: address });

        if (!allow || !isCurrent()) {
            return;
        }

        siteAccess.trustCertificate(profile, address, certificate.fingerprint);
        // Chromium would hand the logins it holds to a server nobody has checked.
        await session.clearAuthCache();

        if (isCurrent()) {
            await contents.loadURL(url);
        }
    };

    const explain = async (refusal: Refusal): Promise<void> => {
        const { address, isRedirect, judgement } = refusal;

        if ("reason" in judgement) {
            tell(`${address} was not opened. ${judgement.reason}`);
        } else if (profile !== PERSON_PROFILE) {
            tell(`${address} was not opened: its certificate is not trusted. You can look at it in a tab of your own; an agent cannot use it.`);
        } else if (isRedirect) {
            tell(`${address} was not opened: its certificate is not trusted, and another page sent this tab there. Enter the address yourself to decide.`);
        } else {
            tell(`${address} was not opened: its certificate is not trusted.`);
            await warn(refusal, judgement);
        }
    };

    contents.on("certificate-error", (event, url, error, { data }, callback, isMainFrame) => {
        const address = secureAddress(url);
        const judgement = judgeCertificate({ data, error, now: Date.now(), url });

        if (address !== undefined && "fingerprint" in judgement && siteAccess.certificateOf(profile, address) === judgement.fingerprint) {
            event.preventDefault();
            // Never inside the event: Electron 45 crashes the app then, for anything but the tab's page. Without an answer it refuses by itself.
            setImmediate(() => callback(true));
        } else if (isMainFrame && address !== undefined) {
            page.refusal = { address, isRedirect: page.isRedirect, judgement, url };
        }
    });
    contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
        if (!isMainFrame || isSameDocument) {
            return;
        }

        page.isRedirect = false;
        page.refusal = undefined;
    });
    contents.on("will-redirect", ({ isMainFrame }) => {
        page.isRedirect ||= isMainFrame;
    });
    contents.on("did-fail-load", (_event, _code, _description, url, isMainFrame) => {
        if (isMainFrame && page.refusal?.url === url) {
            // eslint-disable-next-line unicorn/prefer-await -- the event does not wait; a load that fails again comes back here
            explain(page.refusal).catch(() => {});
        }
    });

    return () => page.refusal !== undefined;
};
