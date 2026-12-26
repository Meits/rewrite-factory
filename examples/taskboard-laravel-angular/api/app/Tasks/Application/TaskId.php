<?php

declare(strict_types=1);

namespace App\Tasks\Application;

final class TaskId
{
    private const MAX = 2147483647;

    /** Додатне ціле без провідних нулів у межах int4; будь-що інше — не id. */
    public static function parse(?string $value): ?int
    {
        if ($value === null || preg_match('/^[1-9]\d*\z/', $value) !== 1) {
            return null;
        }
        $id = (int) $value;

        return $id <= self::MAX && (string) $id === $value ? $id : null;
    }
}
