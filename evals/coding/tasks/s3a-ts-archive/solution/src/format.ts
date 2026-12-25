import type { Task } from "./task.ts";

export const formatTask = (task: Task): string => `[${task.completed ? "x" : " "}] ${task.id} ${task.title}`;

export const formatList = (tasks: Task[]): string => tasks.map(formatTask).join("\n");
