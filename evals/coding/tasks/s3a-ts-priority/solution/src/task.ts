export interface Task {
  id: number;
  title: string;
  done: boolean;
  tags: string[];
  due?: string;
  priority: number;
}
