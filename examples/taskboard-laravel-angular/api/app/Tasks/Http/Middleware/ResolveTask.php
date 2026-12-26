<?php

declare(strict_types=1);

namespace App\Tasks\Http\Middleware;

use App\Tasks\Application\TaskId;
use App\Tasks\Application\TaskService;
use App\Tasks\Application\TaskView;
use App\Tasks\Http\Responses\ApiError;
use Closure;
use Illuminate\Http\Request;
use LogicException;
use Symfony\Component\HttpFoundation\Response;

/** 404 для хибного або неіснуючого id до будь-якої валідації тіла; знайдена задача лежить в атрибуті запиту. */
final readonly class ResolveTask
{
    private const ATTRIBUTE = 'tasks.task';

    public function __construct(private TaskService $tasks) {}

    public static function taskOf(Request $request): TaskView
    {
        $task = $request->attributes->get(self::ATTRIBUTE);
        if (! $task instanceof TaskView) {
            throw new LogicException('Маршрут без ResolveTask.');
        }

        return $task;
    }

    public static function idOf(Request $request): int
    {
        return self::taskOf($request)->id;
    }

    public function handle(Request $request, Closure $next): Response
    {
        $routeId = $request->route('id');
        $id = TaskId::parse(is_string($routeId) ? $routeId : null);
        $task = $id === null ? null : $this->tasks->find($id);
        if ($task === null) {
            return ApiError::notFound();
        }
        $request->attributes->set(self::ATTRIBUTE, $task);

        /** @var Response */
        return $next($request);
    }
}
