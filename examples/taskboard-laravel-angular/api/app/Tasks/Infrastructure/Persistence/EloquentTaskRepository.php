<?php

declare(strict_types=1);

namespace App\Tasks\Infrastructure\Persistence;

use App\Tasks\Application\NewTask;
use App\Tasks\Application\TaskChanges;
use App\Tasks\Application\TaskRepository;
use App\Tasks\Application\TaskView;
use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;
use DateTimeImmutable;
use RuntimeException;
use stdClass;
use UnexpectedValueException;

/**
 * Читає сирі рядки без касту моделі: дата лишається рядком YYYY-MM-DD, як у оригіналі.
 */
final class EloquentTaskRepository implements TaskRepository
{
    private const COLUMNS = ['id', 'title', 'description', 'status', 'priority', 'due_date', 'created_at'];

    public function all(): array
    {
        $views = [];
        foreach (Task::query()->toBase()->select(self::COLUMNS)->orderBy('id')->get() as $row) {
            $views[] = $this->view($row);
        }

        return $views;
    }

    public function find(int $id): ?TaskView
    {
        $row = Task::query()->toBase()->select(self::COLUMNS)->where('id', $id)->first();

        return $row instanceof stdClass ? $this->view($row) : null;
    }

    public function create(NewTask $task): TaskView
    {
        $id = Task::query()->insertGetId([
            'title' => $task->title,
            'description' => $task->description,
            'status' => $task->status->value,
            'priority' => $task->priority->value,
            'due_date' => $task->dueDate,
        ]);

        return $this->find((int) $id) ?? throw new RuntimeException('Створена задача не знайдена.');
    }

    public function update(int $id, TaskChanges $changes): ?TaskView
    {
        $columns = array_filter([
            'title' => $changes->title,
            'description' => $changes->description,
            'status' => $changes->status?->value,
            'priority' => $changes->priority?->value,
        ], static fn (?string $value): bool => $value !== null);
        if ($changes->dueDateGiven) {
            $columns['due_date'] = $changes->dueDate;
        }
        Task::query()->whereKey($id)->update($columns);

        return $this->find($id);
    }

    private function view(stdClass $row): TaskView
    {
        $dueDate = $row->due_date;

        return new TaskView(
            id: $this->integer($row->id),
            title: $this->text($row->title),
            description: $this->text($row->description),
            status: TaskStatus::from($this->text($row->status)),
            priority: TaskPriority::from($this->text($row->priority)),
            dueDate: $dueDate === null ? null : substr($this->text($dueDate), 0, 10),
            createdAt: new DateTimeImmutable($this->text($row->created_at)),
        );
    }

    private function integer(mixed $value): int
    {
        return is_int($value) ? $value : throw new UnexpectedValueException('Колонка очікується цілою.');
    }

    private function text(mixed $value): string
    {
        return is_string($value) ? $value : throw new UnexpectedValueException('Колонка очікується текстом.');
    }
}
