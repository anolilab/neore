import type { Task } from "./task.ts";

const marks = (priority: number): string => (priority === 1 ? "!! " : priority === 2 ? "! " : "");

export const formatTask = (task: Task): string => `[${task.done ? "x" : " "}] ${marks(task.priority)}${task.id} ${task.title}`;

export const formatList = (tasks: Task[]): string => tasks.map(formatTask).join("\n");
