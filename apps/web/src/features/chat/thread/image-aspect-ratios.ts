import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { ImageSize } from "@neore/ai/models";

/** The aspect ratios the composer offers; a model supports a subset of them (`aspectRatios`). */
export const ASPECT_RATIOS: { description: MessageDescriptor; label: MessageDescriptor | string; value: ImageSize }[] = [
    { description: msg`Match input`, label: msg`Auto`, value: "auto" },
    { description: msg`Square`, label: "1:1", value: "1:1" },
    { description: msg`Portrait (standard)`, label: "3:4", value: "3:4" },
    { description: msg`Portrait (photo)`, label: "2:3", value: "2:3" },
    { description: msg`Portrait (tall)`, label: "9:16", value: "9:16" },
    { description: msg`Portrait (2x tall)`, label: "1:2", value: "1:2" },
    { description: msg`Portrait (ultra-tall)`, label: "9:19.5", value: "9:19.5" },
    { description: msg`Portrait (mobile)`, label: "9:20", value: "9:20" },
    { description: msg`Landscape (photo)`, label: "3:2", value: "3:2" },
    { description: msg`Landscape (standard)`, label: "4:3", value: "4:3" },
    { description: msg`Cinematic`, label: "16:9", value: "16:9" },
    { description: msg`Landscape (2x wide)`, label: "2:1", value: "2:1" },
    { description: msg`Landscape (ultra-wide)`, label: "19.5:9", value: "19.5:9" },
    { description: msg`Landscape (widescreen)`, label: "20:9", value: "20:9" },
    { description: msg`Cinematic (ultra-wide)`, label: "21:9", value: "21:9" },
];

/** The composer's aspect ratios a model supports (all of them when it lists none): the one list the settings, the clamp and the gallery use. */
export const aspectRatiosFor = (supported: ReadonlyArray<string> | undefined) =>
    supported ? ASPECT_RATIOS.filter((ratio) => supported.includes(ratio.value)) : ASPECT_RATIOS;

/** `current` while the model supports it, else the first ratio it offers: what the composer keeps when the model changes. */
export const clampAspectRatio = (supported: ReadonlyArray<string> | undefined, current: ImageSize): ImageSize => {
    if (!supported || supported.includes(current)) {
        return current;
    }

    return (aspectRatiosFor(supported)[0]?.value ?? supported[0] ?? current) as ImageSize;
};
