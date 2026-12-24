import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import grain from "@/features/marketing/assets/grain.png?url";
import { LEAN } from "@/features/marketing/landing-chat/beam-geometry";

/** Speckled like print, as the beam is. */
const PRINTED = { maskImage: `url(${grain})`, maskSize: "96px" } as const;
/** Longer than any window; the drawing clips it. */
const FAR = 4000;

type Slat = readonly [colour: string, from: number, to: number];

/** The slats on each side of the gate, measured from where the two sides meet, at half the height of the page. */
const LEFT: ReadonlyArray<Slat> = [
    ["violet", -2 * FAR, -370],
    ["blue", -370, -190],
    ["cyan", -190, -70],
    ["green", -70, 0],
];
const RIGHT: ReadonlyArray<Slat> = [
    ["yellow", 0, 90],
    ["orange", 90, 250],
    ["red", 250, 2 * FAR],
];
/** Closed and in a row, for the strip on a phone, measured from the left edge at the top. */
const STRIP: ReadonlyArray<Slat> = [
    ["violet", -FAR, 150],
    ["blue", 150, 230],
    ["cyan", 230, 290],
    ["green", 290, 340],
    ["yellow", 340, 390],
    ["orange", 390, 440],
    ["red", 440, FAR],
];

/** Each slat reaches a little under the next, so no light shows between them. */
const Slats: FC<{ slats: ReadonlyArray<Slat> }> = ({ slats }) =>
    slats.map(([colour, from, to]) => (
        <polygon
            fill={`var(--spectrum-${colour})`}
            key={colour}
            points={`${from - 1 + LEAN * FAR},${-FAR} ${to + LEAN * FAR},${-FAR} ${to - LEAN * FAR},${FAR} ${from - 1 - LEAN * FAR},${FAR}`}
        />
    ));

export type GateState = "open" | "shut" | "wide";

const MOVE = "transition-transform duration-[900ms] ease-[cubic-bezier(0.77,0,0.175,1)] motion-reduce:transition-none";
const LEFT_AT: Record<GateState, string> = { open: "-translate-x-[32rem]", shut: "starting:-translate-x-[32rem]", wide: "-translate-x-[36rem]" };
const RIGHT_AT: Record<GateState, string> = { open: "translate-x-[32rem]", shut: "starting:translate-x-[32rem]", wide: "translate-x-[36rem]" };

/**
 * The spectrum across the window, open in the middle for the form: it shuts when someone signs out and opens when they come
 * back. The gap leans with the slats, so it is wide enough that no line of the form reaches them, and it grows with the size of
 * the text; `wide` is for longer pages.
 */
export const Gate: FC<{ state: GateState }> = ({ state }) => (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 hidden overflow-clip md:block rtl:-scale-x-100" style={PRINTED}>
        <svg className="size-full">
            <svg className="overflow-visible" x="50%" y="50%">
                <g className={cn(MOVE, LEFT_AT[state])}>
                    <Slats slats={LEFT} />
                </g>
                <g className={cn(MOVE, RIGHT_AT[state])}>
                    <Slats slats={RIGHT} />
                </g>
            </svg>
        </svg>
    </div>
);

/** A phone has no room beside the form: the shut gate, as a strip above it. */
export const GateStrip: FC = () => (
    <div aria-hidden="true" className="pointer-events-none h-36 shrink-0 overflow-clip md:hidden rtl:-scale-x-100" style={PRINTED}>
        <svg className="size-full">
            <Slats slats={STRIP} />
        </svg>
    </div>
);
