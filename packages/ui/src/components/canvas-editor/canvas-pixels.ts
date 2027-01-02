/**
 * The most pixels one canvas of the editor may hold, 4096 x 4096. Safari on a phone draws nothing at all on a canvas that is too large, and
 * says nothing about it: at three pixels to the point, a design 1080 wide went blank from 300% on. Large ones are slow before that.
 */
const MAX_PIXELS = 4096 * 4096;

/** How finely a canvas of this size is drawn: as the screen shows it, or less where that takes more pixels than a canvas may hold. */
export const pixelRatioFor = ({ height, width }: { height: number; width: number }, screenRatio: number): number =>
    Math.min(screenRatio, Math.sqrt(MAX_PIXELS / (width * height)));
