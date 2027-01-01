import AmpMark from "@lobehub/icons/es/Amp/components/Mono";
import ClaudeMark from "@lobehub/icons/es/Claude/components/Mono";
import CodexMark from "@lobehub/icons/es/Codex/components/Mono";
import CursorMark from "@lobehub/icons/es/Cursor/components/Mono";
import GeminiMark from "@lobehub/icons/es/Gemini/components/Mono";
import CopilotMark from "@lobehub/icons/es/GithubCopilot/components/Mono";
import GooseMark from "@lobehub/icons/es/Goose/components/Mono";
import GrokMark from "@lobehub/icons/es/Grok/components/Mono";
import OpenCodeMark from "@lobehub/icons/es/OpenCode/components/Mono";
import PiMark from "@lobehub/icons/es/Pi/components/Mono";
import QwenMark from "@lobehub/icons/es/Qwen/components/Mono";
import cn from "@neore/ui/utils/cn";
import { RobotIcon } from "@phosphor-icons/react";
import type { ComponentType } from "react";

interface Mark {
    /** Its colour, for a maker whose mark has one: the maker's chart colour, as on the usage page. The others are ink. */
    className?: string;
    icon: ComponentType<{ "aria-hidden"?: boolean | "true"; className?: string; size?: number | string }>;
    /** What the agent's key or name says when it is this one. */
    name: RegExp;
}

const MARKS: ReadonlyArray<Mark> = [
    { className: "text-chart-2", icon: ClaudeMark, name: /claude/iu },
    { icon: CodexMark, name: /codex/iu },
    { icon: OpenCodeMark, name: /open-?code/iu },
    { className: "text-chart-1", icon: GeminiMark, name: /gemini/iu },
    { icon: CursorMark, name: /cursor/iu },
    { icon: CopilotMark, name: /copilot/iu },
    { icon: GrokMark, name: /grok/iu },
    { icon: QwenMark, name: /qwen/iu },
    { icon: GooseMark, name: /\bgoose\b/iu },
    { icon: AmpMark, name: /\bamp\b/iu },
    { icon: PiMark, name: /\bpi\b/iu },
];

/**
 * The mark of a coding agent, with its name for a screen reader and on hover, unless that stands beside it (`isNamed`). An agent we have no mark for gets a
 * robot.
 */
const AgentMark = ({ agentKey, className, isNamed = false, label }: { agentKey: string; className?: string; isNamed?: boolean; label: string }) => {
    const mark = MARKS.find(({ name }) => name.test(agentKey) || name.test(label));
    const Icon = mark?.icon ?? RobotIcon;

    return (
        <span
            className={cn("inline-flex shrink-0", mark === undefined ? "text-muted-foreground" : (mark.className ?? "text-foreground"), className)}
            title={isNamed ? undefined : label}
        >
            <Icon aria-hidden="true" size={14} />
            {!isNamed && <span className="sr-only">{label}</span>}
        </span>
    );
};

export default AgentMark;
