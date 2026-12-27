import { Trans } from "@lingui/react/macro";
import { CodeIcon } from "@phosphor-icons/react";
import { Label } from "@ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui/components/select";
import type { Node, NodeProps } from "@xyflow/react";
import { memo } from "react";

import { useWorkflowStore } from "../../stores/workflow-store";
import type { CodeNodeData } from "../../types";
import NODE_CONFIGS from "../../types";
import CodemirrorCompact from "../codemirror-compact";
import BaseNode from "./base-node";
import PoolSelect from "./pool-select";
import ResultTypeSection from "./result-type-section";

const LANGUAGES = [
    { label: "JavaScript", value: "javascript" },
    { label: "Python", value: "python" },
] as const;

const CodeNodeComponent = (props: NodeProps<Node<CodeNodeData>>) => {
    const { data, id } = props;
    const updateNode = useWorkflowStore((state) => state.updateNode);
    const config = NODE_CONFIGS.code;

    const handleLanguageChange = (language: string | null) => {
        if (language === null) {
            return;
        }

        updateNode(id, { language: language as CodeNodeData["language"] });
    };

    const handleCodeChange = (value: string) => {
        updateNode(id, { code: value });
    };

    return (
        <BaseNode {...props} color={config.color} icon={<CodeIcon className="size-4" />} inputs={config.handles.inputs} outputs={config.handles.outputs}>
            <div className="space-y-3">
                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs" htmlFor={`${id}-language`}>
                        <Trans>Language</Trans>
                    </Label>
                    <Select items={LANGUAGES} onValueChange={handleLanguageChange} value={data.language === "python" ? "python" : "javascript"}>
                        <SelectTrigger className="nodrag h-8 text-sm" id={`${id}-language`}>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {LANGUAGES.map((lang) => (
                                <SelectItem key={lang.value} value={lang.value}>
                                    {lang.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <p className="text-muted-foreground text-xs">
                        {data.language === "python" ? (
                            <Trans>
                                Runs in an isolated sandbox. Read <code>input</code> and set <code>output</code> to the result.
                            </Trans>
                        ) : (
                            <Trans>
                                Runs in an isolated sandbox. Read <code>input</code> and <code>return</code> the result.
                            </Trans>
                        )}
                    </p>
                </div>

                <div className="space-y-1.5">
                    <Label className="text-muted-foreground text-xs" id={`${id}-code-label`}>
                        <Trans>Code</Trans>
                    </Label>
                    <div className="nodrag">
                        <CodemirrorCompact
                            ariaLabelledBy={`${id}-code-label`}
                            height="120px"
                            language={data.language}
                            onChange={handleCodeChange}
                            showLineNumbers
                            value={data.code}
                        />
                    </div>
                </div>
                <ResultTypeSection
                    hint={<Trans>The code must return these fields.</Trans>}
                    onChange={(outputSchema) => {
                        updateNode(id, { outputSchema });
                    }}
                    schema={data.outputSchema}
                />
                <PoolSelect
                    onChange={(pool) => {
                        updateNode(id, { pool });
                    }}
                    pool={data.pool}
                />
            </div>
        </BaseNode>
    );
};

const CodeNode = memo(CodeNodeComponent);

export default CodeNode;
