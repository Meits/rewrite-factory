<?php

declare(strict_types=1);

namespace App\Tasks\Application;

use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;

final readonly class NewTask
{
    public function __construct(
        public string $title,
        public string $description,
        public TaskStatus $status,
        public TaskPriority $priority,
        public ?string $dueDate,
    ) {}
}
