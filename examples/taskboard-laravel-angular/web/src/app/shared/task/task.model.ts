export type TaskStatus = 'open' | 'done';
export type TaskPriority = 'low' | 'normal' | 'high';

/** Значення полів форми задачі; `due_date` — `YYYY-MM-DD` або порожній рядок. */
export interface TaskFormValues {
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  due_date: string;
}

export type TaskFormField = keyof TaskFormValues;

/** Задача, що редагується: ідентифікатор і поля з бази (`due_date` може бути `null`). */
export interface EditableTask extends Omit<TaskFormValues, 'due_date'> {
  readonly id: number;
  readonly due_date: string | null;
}
