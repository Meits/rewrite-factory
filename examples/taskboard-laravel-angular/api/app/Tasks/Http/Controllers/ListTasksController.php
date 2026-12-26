<?php

declare(strict_types=1);

namespace App\Tasks\Http\Controllers;

use App\Tasks\Application\TaskService;
use App\Tasks\Http\Resources\TaskCollection;

final readonly class ListTasksController
{
    public function __construct(private TaskService $tasks) {}

    public function __invoke(): TaskCollection
    {
        return new TaskCollection($this->tasks->list());
    }
}
