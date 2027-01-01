/** A coding agent's name with the model its chat was started on, so two chats of one agent are told apart. A chat started without one has the agent's name alone. */
export const agentName = (agentLabel: string, modelName: string | undefined): string => (modelName === undefined ? agentLabel : `${agentLabel} (${modelName})`);
