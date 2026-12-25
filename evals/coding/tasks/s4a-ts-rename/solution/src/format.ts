import type { Task } from "./task.ts";

export const renderTask = (task: Task): string => `[${task.done ? "x" : " "}] ${task.id} ${task.title}`;

export const formatList = (tasks: Task[]): string => tasks.map(renderTask).join("\n");
