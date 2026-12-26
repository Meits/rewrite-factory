<?php

declare(strict_types=1);

namespace App\Tasks\Http\Controllers;

use App\Tasks\Application\TaskService;
use App\Tasks\Http\Requests\CreateTaskRequest;
use App\Tasks\Http\Resources\TaskResource;
use Illuminate\Http\JsonResponse;

final readonly class CreateTaskController
{
    public function __construct(private TaskService $tasks) {}

    public function __invoke(CreateTaskRequest $request): JsonResponse
    {
        $task = $this->tasks->create($request->task());

        return (new TaskResource($task))->response()->setStatusCode(201);
    }
}
