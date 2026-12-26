<?php

declare(strict_types=1);

namespace App\Pages\TasksIdEdit;

use App\Auth\Application\ResolveSessionUser;
use App\Auth\Application\SessionTokens;
use App\Tasks\Application\TaskId;
use App\Tasks\Application\TaskService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/** Дані форми редагування: без сесії 401 (вхід), хибний або неіснуючий id — 404, як `notFound()` оригіналу. */
final readonly class ShowTasksIdEditPageController
{
    public function __construct(
        private ResolveSessionUser $resolveUser,
        private TaskService $tasks,
    ) {}

    public function __invoke(Request $request, string $id): JsonResponse|TasksIdEditPageResource
    {
        $cookie = $request->cookie(SessionTokens::COOKIE_NAME);
        if (($this->resolveUser)(is_string($cookie) ? $cookie : null) === null) {
            return PageError::unauthorized();
        }

        $taskId = TaskId::parse($id);
        $task = $taskId === null ? null : $this->tasks->find($taskId);

        return $task === null ? PageError::notFound() : new TasksIdEditPageResource($task);
    }
}
