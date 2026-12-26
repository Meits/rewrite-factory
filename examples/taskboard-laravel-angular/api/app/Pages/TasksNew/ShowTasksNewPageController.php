<?php

declare(strict_types=1);

namespace App\Pages\TasksNew;

use App\Auth\Application\ResolveSessionUser;
use App\Auth\Application\SessionTokens;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;

/** Сторінка нової задачі не читає даних: лише `requireUser()` оригіналу, без сесії 401 (вхід). */
final readonly class ShowTasksNewPageController
{
    public function __construct(private ResolveSessionUser $resolveUser) {}

    public function __invoke(Request $request): JsonResponse|Response
    {
        $cookie = $request->cookie(SessionTokens::COOKIE_NAME);
        if (($this->resolveUser)(is_string($cookie) ? $cookie : null) === null) {
            return PageError::unauthorized();
        }

        return new Response(status: 204);
    }
}
