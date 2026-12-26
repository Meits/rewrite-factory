<?php

declare(strict_types=1);

namespace App\Tasks\Application;

use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;
use DateTimeImmutable;

final readonly class TaskView
{
    public function __construct(
        public int $id,
        public string $title,
        public string $description,
        public TaskStatus $status,
        public TaskPriority $priority,
        public ?string $dueDate,
        public DateTimeImmutable $createdAt,
    ) {}
}
