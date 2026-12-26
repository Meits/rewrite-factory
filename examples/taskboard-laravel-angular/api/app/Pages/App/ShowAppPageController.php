<?php

declare(strict_types=1);

namespace App\Pages\App;

use App\Auth\Application\ResolveSessionUser;
use App\Auth\Application\SessionTokens;
use App\Tasks\Application\TaskService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/** Дані списку задач `/app`: без сесії 401 (вхід), як `requireUser()` оригіналу. */
final readonly class ShowAppPageController
{
    public function __construct(
        private ResolveSessionUser $resolveUser,
        private TaskService $tasks,
    ) {}

    public function __invoke(Request $request): JsonResponse|AppPageResource
    {
        $cookie = $request->cookie(SessionTokens::COOKIE_NAME);
        if (($this->resolveUser)(is_string($cookie) ? $cookie : null) === null) {
            return PageError::unauthorized();
        }

        return new AppPageResource($this->tasks->list());
    }
}
