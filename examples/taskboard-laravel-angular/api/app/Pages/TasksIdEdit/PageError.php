<?php

declare(strict_types=1);

namespace App\Pages\TasksIdEdit;

use Illuminate\Http\JsonResponse;

final class PageError
{
    /** Кирилиця й слеші без екранування, як у `JSON.stringify` оригіналу. */
    public const JSON_OPTIONS = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS;

    public static function unauthorized(): JsonResponse
    {
        return new JsonResponse(['error' => 'Потрібен вхід'], 401, [], self::JSON_OPTIONS);
    }

    public static function notFound(): JsonResponse
    {
        return new JsonResponse(['error' => 'Задачу не знайдено'], 404, [], self::JSON_OPTIONS);
    }
}
