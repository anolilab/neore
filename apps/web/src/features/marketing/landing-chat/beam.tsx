import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import grain from "../assets/grain.png?url";
import type { Slat } from "./beam-geometry";
import { branchPath, fallPath, leavePath, railPath, SLATS, turnPath } from "./beam-geometry";
import { HORIZON } from "./sunrise";

/** Speckled like print. A still mask, so scrolling never repaints it. */
const PRINTED = { maskImage: `url(${grain})`, maskSize: "96px" } as const;

const Line: FC<{ path: string; slat: Slat }> = ({ path, slat }) => <path d={path} stroke={slat.colour} strokeMiterlimit={8} strokeWidth={slat.width} />;

const DRAWING = "pointer-events-none absolute rtl:-scale-x-100";
/** From the page's left margin to the right edge of the window. */
const FROM_MARGIN = "inset-y-0 end-0 start-(--page-margin) hidden md:block";

/** The whole beam leaves the composer's side, right under the horizon, and turns down beside the page. It is as wide as the room between the page's margin and the composer. */
export const BeamFromComposer: FC = () => (
    <div
        aria-hidden="true"
        className={cn(DRAWING, "start-(--page-margin) bottom-0 hidden w-[9.5rem] md:block lg:w-[max(9.5rem,calc(50%-var(--page-margin)-23rem))]")}
        style={{ ...PRINTED, top: HORIZON }}
    >
        <svg className="size-full" fill="none">
            {SLATS.map((slat) => (
                <Line key={slat.name} path={turnPath(slat.d, { level: 2 + slat.d, turn: 157 })} slat={slat} />
            ))}
        </svg>
    </div>
);

/** `leaving` is the slat that becomes the line above this answer. The ones to its left run on. */
export const BeamBranch: FC<{ leaving: number }> = ({ leaving }) => {
    const slat = SLATS[leaving];

    if (!slat) {
        return null;
    }

    return (
        <>
            <div aria-hidden="true" className={cn(DRAWING, FROM_MARGIN)} style={PRINTED}>
                <svg className="size-full" fill="none">
                    {SLATS.slice(0, leaving).map((staying) => (
                        <Line key={staying.name} path={railPath(staying.d)} slat={staying} />
                    ))}
                    <Line path={branchPath(slat.d, 16, 64)} slat={slat} />
                </svg>
            </div>
            <div
                aria-hidden="true"
                className="absolute inset-x-0 top-0 md:hidden"
                style={{ ...PRINTED, backgroundColor: slat.colour, height: `${slat.width / 16}rem` }}
            />
        </>
    );
};

/** The seven lines come back from the right and close up into one beam. */
export const BeamEnd: FC = () => (
    <div aria-hidden="true" className={cn(DRAWING, "inset-y-0 end-0 hidden w-90 xl:block")} style={PRINTED}>
        <svg className="size-full" fill="none">
            {SLATS.map((slat, index) => (
                <Line key={slat.name} path={turnPath(slat.d, { level: 24 + index * 44, turn: 400 })} slat={slat} />
            ))}
        </svg>
    </div>
);

/** The beam for narrow windows: level from the right, then out over the left edge. `closing` starts the slats apart, as `BeamEnd` does. */
export const BeamAcross: FC<{ className: string; closing?: boolean }> = ({ className, closing = false }) => (
    <div aria-hidden="true" className={cn("pointer-events-none overflow-hidden rtl:-scale-x-100", closing ? "h-44" : "h-28", className)} style={PRINTED}>
        <svg className="size-full" fill="none">
            <g transform="translate(-112 0) scale(.6)">
                {SLATS.map((slat, index) => (
                    <Line
                        key={slat.name}
                        path={turnPath(slat.d, closing ? { level: 12 + index * 36, turn: 420 } : { level: 20 + slat.d, turn: 330 })}
                        slat={slat}
                    />
                ))}
            </g>
        </svg>
    </div>
);

/** The beam comes out from under the line above, turns left and leaves the page. On a wide window it is where `BeamEnd` went in. */
export const BeamLeave: FC = () => (
    <div aria-hidden="true" className="pointer-events-none h-56 overflow-clip md:h-88 rtl:-scale-x-100" style={PRINTED}>
        <svg className="size-full" fill="none">
            <svg className="overflow-visible" x="100%" y="100%">
                <g className="-translate-x-32 scale-60 md:-translate-x-90 md:scale-100">
                    {SLATS.map((slat) => (
                        <Line key={slat.name} path={leavePath(slat.d, { level: -137, turn: -300 })} slat={slat} />
                    ))}
                </g>
            </svg>
        </svg>
    </div>
);

/** The beam falls past the window from its top right, at the slats' own lean, red first. For a wide page on ink. */
export const BeamFall: FC<{ className?: string }> = ({ className }) => (
    <div aria-hidden="true" className={cn("pointer-events-none absolute inset-0 overflow-clip rtl:-scale-x-100", className)} style={PRINTED}>
        <svg className="size-full" fill="none">
            <svg className="overflow-visible" x="100%">
                {/* As far from the edge at the top as the page's own margin is wide on a common window. */}
                <g transform="translate(-60 0) scale(1.7)">
                    {SLATS.map((slat) => (
                        <Line key={slat.name} path={fallPath(slat.d)} slat={slat} />
                    ))}
                </g>
            </svg>
        </svg>
    </div>
);
