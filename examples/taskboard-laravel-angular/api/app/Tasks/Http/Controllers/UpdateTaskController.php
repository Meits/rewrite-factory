<?php

declare(strict_types=1);

namespace App\Tasks\Http\Controllers;

use App\Tasks\Application\TaskService;
use App\Tasks\Http\Middleware\ResolveTask;
use App\Tasks\Http\Requests\UpdateTaskRequest;
use App\Tasks\Http\Resources\TaskResource;
use App\Tasks\Http\Responses\ApiError;
use Illuminate\Http\JsonResponse;

final readonly class UpdateTaskController
{
    public function __construct(private TaskService $tasks) {}

    public function __invoke(UpdateTaskRequest $request): TaskResource|JsonResponse
    {
        $task = $this->tasks->update(ResolveTask::idOf($request), $request->changes());

        return $task === null ? ApiError::notFound() : new TaskResource($task);
    }
}
