import type { Task } from "./task.ts";

export const formatTask = (task: Task): string => {
  const tags = task.tags.map((tag) => ` #${tag}`).join("");
  return `[${task.done ? "x" : " "}] ${task.id} ${task.title}${tags}`;
};

export const formatList = (tasks: Task[]): string =>
  [...tasks]
    .sort((a, b) => a.id - b.id)
    .map(formatTask)
    .join("\n");
