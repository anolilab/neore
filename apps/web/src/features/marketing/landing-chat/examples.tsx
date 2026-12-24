import { Trans } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";

/** Examples drawn in type and flat shapes. They are pictures, so screen readers skip them, and every size follows the width they are given. */
const Example: FC<{ children: ReactNode; className: string }> = ({ children, className }) => (
    <div aria-hidden="true" className="@container w-full select-none">
        <div className={cn("relative overflow-hidden text-start", className)}>{children}</div>
    </div>
);

export const BakeryPoster: FC = () => (
    <Example className="aspect-9/16 bg-(--spectrum-yellow) text-(--brand-ink)">
        <span className="absolute -end-[22cqi] top-[62cqi] size-[88cqi] rounded-full bg-(--brand-ink)" />
        <span className="absolute start-[9cqi] top-[104cqi] h-[80cqi] w-[60cqi] bg-white" />
        <p className="absolute start-[8cqi] top-[8cqi] text-[29cqi] leading-[0.82] font-semibold tracking-[-0.07em]">
            <Trans>
                1<br />
                March
            </Trans>
        </p>
        <p className="absolute start-[14cqi] bottom-[9cqi] w-[50cqi] text-[11cqi] leading-[0.95] font-semibold tracking-[-0.05em]">
            <Trans>
                The
                <br />
                second
                <br />
                oven.
            </Trans>
        </p>
    </Example>
);

export const ReleasePicture: FC = () => (
    <Example className="aspect-9/16 bg-(--spectrum-green) text-(--brand-ink)">
        <span className="absolute inset-x-0 bottom-0 h-[70cqi] bg-(--brand-ink)" />
        <span className="absolute end-[10cqi] bottom-[42cqi] size-[56cqi] rounded-full bg-(--spectrum-orange)" />
        <p className="absolute start-[6cqi] top-[10cqi] text-[58cqi] leading-[0.8] font-semibold tracking-[-0.08em]">2.0</p>
        <p className="absolute start-[8cqi] bottom-[9cqi] w-[80cqi] text-[11cqi] leading-[0.95] font-semibold tracking-[-0.05em] text-white">
            <Trans>
                Pay in
                <br />
                one step.
            </Trans>
        </p>
    </Example>
);

/** The bar and the time under a clip. */
const Player: FC = () => (
    <>
        <span className="absolute inset-x-[8cqi] bottom-[24cqi] h-[1.6cqi] bg-white/30" />
        <span className="absolute start-[8cqi] bottom-[24cqi] h-[1.6cqi] w-[50cqi] bg-white" />
        <p className="absolute start-[8cqi] bottom-[8cqi] text-[9cqi] leading-none tabular-nums">0:03 / 0:05</p>
    </>
);

const CRUST = "absolute h-[21cqi] w-[3cqi] rotate-[33deg] bg-(--brand-ink)";

export const LoafClip: FC = () => (
    <Example className="aspect-9/16 bg-[#23262b] text-white">
        <span className="absolute inset-x-0 top-0 h-[118cqi] bg-(--spectrum-red)" />
        <span className="absolute start-[10cqi] top-[71cqi] h-[47cqi] w-[80cqi] rounded-t-full bg-(--spectrum-orange)" />
        <span className={cn(CRUST, "start-[31cqi] top-[83cqi]")} />
        <span className={cn(CRUST, "start-[48cqi] top-[78cqi]")} />
        <span className={cn(CRUST, "start-[65cqi] top-[83cqi]")} />
        <Player />
    </Example>
);

export const CheckoutClip: FC = () => (
    <Example className="aspect-9/16 bg-[#23262b] text-white">
        <span className="absolute inset-x-0 top-0 h-[136cqi] bg-(--spectrum-violet)" />
        <span className="absolute start-[25cqi] top-[18cqi] h-[118cqi] w-[50cqi] rounded-t-[8cqi] bg-white" />
        <span className="absolute start-[34cqi] top-[46cqi] flex size-[32cqi] items-center justify-center rounded-full bg-(--spectrum-green)">
            <span className="mb-[3cqi] h-[16cqi] w-[8cqi] rotate-45 border-e-[3cqi] border-b-[3cqi] border-(--brand-ink)" />
        </span>
        <span className="absolute start-[34cqi] top-[90cqi] h-[4cqi] w-[32cqi] bg-[#dcdcd9]" />
        <span className="absolute start-[34cqi] top-[99cqi] h-[4cqi] w-[20cqi] bg-[#dcdcd9]" />
        <Player />
    </Example>
);

/** A changed file. Each line starts with its mark: added, removed or neither. */
const Change: FC<{ file: string; lines: ReadonlyArray<string> }> = ({ file, lines }) => (
    <Example className="aspect-4/3 bg-[#16181b] py-[6cqi] font-mono text-[4.5cqi] leading-[1.8] whitespace-pre text-[#f4f4f2]">
        <div dir="ltr" translate="no">
            <p className="mb-[2cqi] px-[5cqi] text-[#a6a8ad]">{file}</p>
            {lines.map((line) => (
                <p className={cn("px-[5cqi]", line.startsWith("+") && "bg-(--spectrum-green)/25", line.startsWith("-") && "bg-(--spectrum-red)/35")} key={line}>
                    {line}
                </p>
            ))}
        </div>
    </Example>
);

export const HoursChange: FC = () => (
    <Change file="site/bakeries.ts" lines={["  harbour: {", "-   open: false,", "+   open: true,", "+   from: 5,", "+   to: 18,", "  },"]} />
);

export const CheckoutChange: FC = () => (
    <Change
        file="shop/checkout.ts"
        lines={["  const rate = taxes[country];", "  const net = sum(items);", "", "- return net * rate;", "+ return round(net * (1 + rate));", "};"]}
    />
);
