/**
 * A page whose certificate the system does not trust. Electron refuses it as before, so the page that led there is gone; then the panel's
 * controls say what is wrong, and the person may open that one address, with that one certificate, until they quit. Only the page of the
 * person's own tab asks: whatever a page loads, a redirect and an agent's tab are refused without a question. After a no, a page gets no
 * further question by sending a tab somewhere: only the person's own next step in the panel asks again.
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
    /** The person sent the tab there, and no page did. */
    isPersons: boolean;
    isRedirect: boolean;
    judgement: RefusedCertificate | UntrustedCertificate;
    url: string;
}

/** A tab, the tabs opened from it, and from those: each can send the others somewhere, so a no in one is a no to all. */
export class TabFamily {
    /** The tabs that ask because a page sent them there. */
    public readonly asking = new Set<Questions>();

    private isQuiet = false;

    /** The person said no, and has done nothing in these tabs since. */
    public get isSilenced(): boolean {
        return this.isQuiet;
    }

    public silence(): void {
        this.isQuiet = true;

        for (const questions of this.asking) {
            questions.withdraw("certificate");
        }
    }

    public personActed(): void {
        this.isQuiet = false;
    }
}

export interface CertificateTab {
    /** Ends what runs in the other tabs of an address: they may hold a camera it no longer has. */
    endOthers: (address: string) => void;
    family: TabFamily;
    profile: string;
    questions: Questions;
    /** Says something in place of the page. */
    tell: (text: string) => void;
}

export interface CertificateGuard {
    /** The person sends the tab to this address: the next navigation there is theirs. */
    announce: (url: string) => void;
    /** Whether the tab stands at a page that was refused for its certificate. */
    isRefused: () => boolean;
}

const CHANGED = "It is not the certificate you accepted for this address before.";

export const routeCertificates = (contents: WebContents, { endOthers, family, profile, questions, tell }: CertificateTab): CertificateGuard => {
    const page: { announced?: string; isPersons: boolean; isRedirect: boolean; refusal?: Refusal } = { isPersons: false, isRedirect: false };

    const refuse = (refusal: Refusal, fingerprint: string): void => {
        siteAccess.refuseCertificate(profile, refusal.address, fingerprint);

        // The person went elsewhere instead: they have just acted, and that is no answer to the page they go to.
        if (page.refusal !== refusal && page.isPersons) {
            return;
        }

        family.silence();
    };

    const warn = async (refusal: Refusal, certificate: UntrustedCertificate): Promise<void> => {
        const { address, isPersons, url } = refusal;
        const { fingerprint } = certificate;
        const { session } = contents;
        const isCurrent = (): boolean => page.refusal === refusal && !contents.isDestroyed();
        const isSilenced = (): boolean => !isPersons && (family.isSilenced || siteAccess.isCertificateRefused(profile, address, fingerprint));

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

        if (isSilenced()) {
            tell(`${address} was not opened: its certificate is not trusted. You said no, so no page can ask again. Reload to decide about this address.`);

            return;
        }

        if (!isPersons) {
            family.asking.add(questions);
        }

        const before = siteAccess.certificateOf(profile, address);
        const problems = before === undefined ? certificate.problems : [CHANGED, ...certificate.problems];
        const { allow } = await questions.ask({ ...certificate, kind: "certificate", problems, site: address });

        family.asking.delete(questions);

        if (!allow) {
            refuse(refusal, fingerprint);

            return;
        }

        if (!isCurrent()) {
            return;
        }

        const { camera, microphone } = siteAccess.mediaOf(profile, address);

        siteAccess.trustCertificate(profile, address, fingerprint);

        if (camera || microphone) {
            endOthers(address);
        }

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
            page.refusal = { address, isPersons: page.isPersons, isRedirect: page.isRedirect, judgement, url };
        }
    });
    contents.on("did-start-navigation", ({ initiator, isMainFrame, isSameDocument, url }) => {
        if (!isMainFrame) {
            return;
        }

        // Electron names no initiator for the panel's own navigations, but for some of a page's neither: only one that was announced is the person's.
        const isPersons = page.announced === url && (initiator ?? undefined) === undefined;

        page.announced = undefined;

        if (isSameDocument) {
            return;
        }

        page.isPersons = isPersons;
        page.isRedirect = false;
        page.refusal = undefined;

        if (isPersons) {
            family.personActed();
        }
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

    return {
        announce: (url) => {
            page.announced = url;
        },
        isRefused: () => page.refusal !== undefined,
    };
};
