import { PlusIcon } from "@phosphor-icons/react";
import type { FC } from "react";

/** The longest side of the shape, in rem: it leaves a margin inside the frame on a phone too. */
const LONGEST = 4;
const RATIO = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;

/** The picture to come, drawn in the shape that was picked. It fills the composer's attachment button in image and video mode. */
const ComposerShapeFrame: FC<{ ratio: string | undefined }> = ({ ratio }) => {
    // "auto" follows the attached picture; until there is one it is drawn as a wide clip.
    const [width = 16, height = 9] = RATIO.test(ratio ?? "") ? (ratio as string).split(":").map(Number) : [];
    const scale = LONGEST / Math.max(width, height);

    return (
        <span
            aria-hidden="true"
            className="border-input group-hover/frame:border-foreground grid place-items-center rounded-md border-[1.5px] border-dashed max-sm:scale-90"
            data-testid="shape"
            style={{ height: `${height * scale}rem`, width: `${width * scale}rem` }}
        >
            <PlusIcon className="text-foreground size-4" />
        </span>
    );
};

export default ComposerShapeFrame;
