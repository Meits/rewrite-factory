<?php

declare(strict_types=1);

namespace App\Tasks\Http\Responses;

use Illuminate\Http\JsonResponse;

final class ApiError
{
    /** Кирилиця й слеші без екранування, як у `JSON.stringify` оригіналу. */
    public const JSON_OPTIONS = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS;

    public static function unauthorized(): JsonResponse
    {
        return self::json(['error' => 'Потрібен вхід'], 401);
    }

    public static function notFound(): JsonResponse
    {
        return self::json(['error' => 'Задачу не знайдено'], 404);
    }

    /** @param array<string, string> $errors */
    public static function invalid(array $errors): JsonResponse
    {
        return self::json(['errors' => $errors], 422);
    }

    /** @param array<string, mixed> $body */
    private static function json(array $body, int $status): JsonResponse
    {
        return new JsonResponse($body, $status, [], self::JSON_OPTIONS);
    }
}
