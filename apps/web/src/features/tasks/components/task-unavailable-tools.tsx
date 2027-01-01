import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";

/** Tools a run went without because nobody was there to approve them (`tasks/AGENTS.md`). Tool names are the server's own. */
const TaskUnavailableTools = ({ more, names }: { more: number; names: ReadonlyArray<string> }) => {
    const { t } = useLingui();
    const list = names.join(", ");

    return (
        <p className="text-muted-foreground break-words">
            {t`Not available in this run: ${list}. These tools can send or pay, so they need your approval, and nobody was there to give it.`}
            {more > 0 && <> {t({ message: plural(more, { one: "# more tool is not listed.", other: "# more tools are not listed." }) })}</>}
        </p>
    );
};

export default TaskUnavailableTools;
