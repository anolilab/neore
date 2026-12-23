import type { Task } from "./task.ts";

export class TaskStore {
  private tasks: Task[] = [];

  add(title: string, tags: string[] = [], due?: string): Task {
    const task: Task = { id: this.tasks.length + 1, title, completed: false, archived: false, tags, due };
    this.tasks.push(task);
    return task;
  }

  get(id: number): Task | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  remove(id: number): boolean {
    this.tasks = this.tasks.filter((task) => task.id !== id);
    return true;
  }

  complete(id: number): Task {
    const task = this.get(id);
    if (task === undefined) throw new Error(`no task ${id}`);
    task.completed = true;
    return task;
  }

  archive(id: number): Task {
    const task = this.get(id);
    if (task === undefined) throw new Error(`no task ${id}`);
    task.archived = true;
    return task;
  }

  list(includeArchived = false): Task[] {
    return this.tasks.filter((task) => includeArchived || !task.archived);
  }
}
