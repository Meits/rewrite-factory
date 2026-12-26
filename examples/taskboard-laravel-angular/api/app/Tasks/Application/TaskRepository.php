<?php

declare(strict_types=1);

namespace App\Tasks\Application;

interface TaskRepository
{
    /** @return list<TaskView> усі задачі за зростанням id */
    public function all(): array;

    public function find(int $id): ?TaskView;

    public function create(NewTask $task): TaskView;

    public function update(int $id, TaskChanges $changes): ?TaskView;
}
