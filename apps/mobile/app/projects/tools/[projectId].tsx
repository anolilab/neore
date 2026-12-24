import { Stack, useLocalSearchParams } from "expo-router";

import { toolChoiceText } from "@/projects/tool-choice/text";
import { ToolChoiceView } from "@/projects/tool-choice/tool-choice-view";

/** A project's "Servers and apps": which MCP servers and connected apps its chats use, as the signed-in person chooses. */
const ProjectToolsScreen = () => {
    const { projectId } = useLocalSearchParams<{ projectId: string }>();

    return (
        <>
            <Stack.Screen options={{ title: toolChoiceText().title }} />
            <ToolChoiceView key={projectId} projectId={projectId} />
        </>
    );
};

export default ProjectToolsScreen;
