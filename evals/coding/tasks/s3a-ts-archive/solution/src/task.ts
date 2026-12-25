export interface Task {
  id: number;
  title: string;
  completed: boolean;
  archived: boolean;
  tags: string[];
  due?: string;
}
