'use client';

import Link from 'next/link';
import { useState } from 'react';
import { PRIORITY_LABELS, STATUS_LABELS } from '@/lib/labels.js';

const EMPTY = { title: '', description: '', status: 'open', priority: 'normal', due_date: '' };

/** task відсутній — створення (POST), інакше — редагування (PATCH). */
export function TaskForm({ task }) {
  const [values, setValues] = useState(() =>
    task ? { ...EMPTY, ...task, due_date: task.due_date ?? '' } : EMPTY,
  );
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);

  const bind = (name) => ({
    id: name,
    name,
    value: values[name],
    onChange: (event) => setValues({ ...values, [name]: event.target.value }),
  });

  const fieldError = (name) => errors[name] && <p className="error" role="alert">{errors[name]}</p>;

  async function submit(event) {
    event.preventDefault();
    setErrors({});
    setFailure('');
    setPending(true);
    const { title, description, status, priority, due_date } = values;
    const response = await fetch(task ? `/api/tasks/${task.id}` : '/api/tasks', {
      method: task ? 'PATCH' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, description, status, priority, due_date }),
    }).catch(() => null);
    const data = await response?.json().catch(() => null);
    if (response?.ok) {
      window.location.assign(`/app/tasks/${data.task.id}`);
      return;
    }
    if (response?.status === 401) {
      window.location.assign('/login');
      return;
    }
    if (data?.errors) setErrors(data.errors);
    else setFailure(data?.error ?? 'Не вдалося зберегти');
    setPending(false);
  }

  return (
    <form className="card" method="post" onSubmit={submit} noValidate>
      <label htmlFor="title">Назва</label>
      <input {...bind('title')} type="text" />
      {fieldError('title')}

      <label htmlFor="description">Опис</label>
      <textarea {...bind('description')} rows={5} />
      {fieldError('description')}

      <label htmlFor="priority">Пріоритет</label>
      <select {...bind('priority')}>
        {Object.entries(PRIORITY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {fieldError('priority')}

      <label htmlFor="status">Статус</label>
      <select {...bind('status')}>
        {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {fieldError('status')}

      <label htmlFor="due_date">Термін</label>
      <input {...bind('due_date')} type="date" />
      {fieldError('due_date')}

      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="actions">
        <button type="submit" className="button" disabled={pending}>{task ? 'Зберегти' : 'Створити'}</button>
        <Link className="button secondary" href={task ? `/app/tasks/${task.id}` : '/app'} prefetch={false}>Скасувати</Link>
      </div>
    </form>
  );
}
