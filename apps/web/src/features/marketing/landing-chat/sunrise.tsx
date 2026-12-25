import type { FC, Ref } from "react";

import grain from "../assets/grain.png?url";

/** How far down the composer the horizon runs. The rest of the composer is as high as the beam, which leaves its side there. */
export const HORIZON = "1.75rem";

/** How high the light reaches, and the room under the words above it: they end where the blue begins, as white on cyan cannot be read. */
export const DAWN_HEIGHT = "[--dawn:17rem] md:[--dawn:clamp(17rem,42dvh,26rem)]";
export const ABOVE_DAWN = "pb-[calc(var(--dawn)*0.64-1.75rem)]";

/**
 * From the ground up: red, orange, yellow, green, cyan, blue, violet, night. The spectrum's own order, and a clear dawn's.
 * What is below the horizon is the page's own ground, so in the dark theme the sun comes up over a dark land.
 */
const DAWN = {
    backgroundImage:
        "radial-gradient(ellipse 88% 100% at 50% 100% in oklab, var(--spectrum-red) 8%, var(--spectrum-orange) 21%, var(--spectrum-yellow) 32%, var(--spectrum-green) 41%, var(--spectrum-cyan) 51%, var(--spectrum-blue) 65%, var(--spectrum-violet) 82%, var(--brand-ink) 100%)",
    maskImage: `url(${grain})`,
    maskSize: "96px",
} as const;

/** The light behind the composer. It ends on the horizon, which is measured from the composer's top, so it stays there when the text grows. */
export const Sunrise: FC<{ skyRef: Ref<HTMLDivElement> }> = ({ skyRef }) => (
    <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 h-(--dawn) bg-(--brand-ink)"
        ref={skyRef}
        style={{ bottom: `calc(100% - ${HORIZON})` }}
    >
        <div className="size-full" style={DAWN} />
    </div>
);
