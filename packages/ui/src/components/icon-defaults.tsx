import type { IconProps } from "@phosphor-icons/react";
import { IconContext } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";

/**
 * An icon says nothing to a screen reader unless it is given a name (then with `aria-hidden={false}`), and one without a size class is 24px.
 * The regular weight is a hairline at 12 to 16px, where most of our icons are: a stroke of 5 on the 256 grid gives it the weight of the text
 * beside it, without the paths of a second weight.
 */
const DEFAULTS: IconProps = { "aria-hidden": true, size: 24, stroke: "currentColor", strokeWidth: 5, weight: "regular" };

/** What every icon of the app starts from. Once, at the root of a React tree. */
const IconDefaults: FC<{ children: ReactNode }> = ({ children }) => <IconContext value={DEFAULTS}>{children}</IconContext>;

export default IconDefaults;
