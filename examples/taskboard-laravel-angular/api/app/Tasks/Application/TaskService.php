<?php

declare(strict_types=1);

namespace App\Tasks\Application;

final readonly class TaskService
{
    public function __construct(private TaskRepository $tasks) {}

    /** @return list<TaskView> */
    public function list(): array
    {
        return $this->tasks->all();
    }

    public function find(int $id): ?TaskView
    {
        return $this->tasks->find($id);
    }

    public function create(NewTask $task): TaskView
    {
        return $this->tasks->create($task);
    }

    public function update(int $id, TaskChanges $changes): ?TaskView
    {
        return $changes->isEmpty() ? $this->tasks->find($id) : $this->tasks->update($id, $changes);
    }
}
