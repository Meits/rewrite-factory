<?php

declare(strict_types=1);

namespace App\Tasks\Application;

use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;

/** Часткове оновлення: null означає «поле не передано», крім дати, де null — очищення, якщо $dueDateGiven. */
final readonly class TaskChanges
{
    public function __construct(
        public ?string $title = null,
        public ?string $description = null,
        public ?TaskStatus $status = null,
        public ?TaskPriority $priority = null,
        public ?string $dueDate = null,
        public bool $dueDateGiven = false,
    ) {}

    public function isEmpty(): bool
    {
        return $this->title === null
            && $this->description === null
            && $this->status === null
            && $this->priority === null
            && ! $this->dueDateGiven;
    }
}
