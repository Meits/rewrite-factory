<?php

declare(strict_types=1);

namespace Tests\Unit\Tasks;

use App\Tasks\Application\TaskId;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** Джерело очікувань: parseId у lib/tasks.js оригіналу. */
final class TaskIdTest extends TestCase
{
    /** @return array<string, array{?string, ?int}> */
    public static function ids(): array
    {
        return [
            'один' => ['1', 1],
            'максимум int4' => ['2147483647', 2147483647],
            'понад максимум' => ['2147483648', null],
            'величезне' => ['99999999999999999999', null],
            'нуль' => ['0', null],
            'провідний нуль' => ['01', null],
            'мінус' => ['-1', null],
            'дріб' => ['1.5', null],
            'текст' => ['abc', null],
            'порожнє' => ['', null],
            'з переводом рядка' => ["1\n", null],
            'відсутнє' => [null, null],
        ];
    }

    #[DataProvider('ids')]
    public function test_parse(?string $value, ?int $expected): void
    {
        $this->assertSame($expected, TaskId::parse($value));
    }
}
