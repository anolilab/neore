"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";

import type { TaskScope } from "../lib/task-board";

/** What a task's runs are limited to, in counts: the form lists the entries. */
const TaskScopeSummary = ({ scope }: { scope: TaskScope }) => {
    const { t } = useLingui();
    const files = scope.files && scope.files.collectionIds.length + scope.files.fileIds.length + scope.files.ruleFileIds.length;

    return (
        <div>
            <dt className="text-xs font-medium">{t`Runs may use only`}</dt>
            <dd className="text-muted-foreground">
                <ul className="list-disc pl-4">
                    {scope.tools && <li>{t({ message: plural(scope.tools.length, { 0: "no tools", one: "# listed tool", other: "# listed tools" }) })}</li>}
                    {files !== undefined && (
                        <li>{t({ message: plural(files, { 0: "no files", one: "# file or collection", other: "# files or collections" }) })}</li>
                    )}
                    {scope.skillIds && (
                        <li>
                            {t({
                                message: plural(scope.skillIds.length, {
                                    0: "no skills for sub-agents",
                                    one: "# skill for sub-agents",
                                    other: "# skills for sub-agents",
                                }),
                            })}
                        </li>
                    )}
                </ul>
            </dd>
        </div>
    );
};

export default TaskScopeSummary;
