import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

/**
 * What Neore made from the requests on the page: `<who>-<kind>.webp` or `<who>-<kind>.mp4` in `assets/results`, 9:16. A clip needs a
 * picture of the same name for before it plays. Until a file is there, the page shows the drawing.
 */
const FILES = import.meta.glob<string>("../assets/results/*.{mp4,webp}", { eager: true, import: "default", query: "?url" });

const file = (name: string): string | undefined => FILES[`../assets/results/${name}`];

export const hasResult = (name: string): boolean => file(`${name}.webp`) !== undefined;

/** `request` is what was asked for, and so what there is to see. */
export const Result: FC<{ name: string; request: string }> = ({ name, request }) => {
    const { t } = useLingui();
    const clip = file(`${name}.mp4`);
    const picture = file(`${name}.webp`);

    return clip === undefined ? (
        <img alt={request} className="aspect-9/16 w-full object-cover" loading="lazy" src={picture} />
    ) : (
        <video
            aria-label={t`Clip: ${request}`}
            className="aspect-9/16 w-full object-cover"
            controls
            muted
            playsInline
            poster={picture}
            preload="none"
            src={clip}
        />
    );
};
