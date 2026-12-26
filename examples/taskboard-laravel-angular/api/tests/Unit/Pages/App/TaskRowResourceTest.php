<?php

declare(strict_types=1);

namespace Tests\Unit\Pages\App;

use App\Pages\App\TaskRowResource;
use App\Tasks\Application\TaskView;
use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;
use DateTimeImmutable;
use Illuminate\Http\Request;
use PHPUnit\Framework\TestCase;

/** Джерело очікувань: колонки таблиці в app/app/page.js оригіналу (назва, пріоритет, термін, статус). */
final class TaskRowResourceTest extends TestCase
{
    public function test_exposes_only_columns_rendered_by_the_table(): void
    {
        $view = new TaskView(3, 'Назва', 'Опис', TaskStatus::Done, TaskPriority::High, '2026-01-15', new DateTimeImmutable('2026-01-01'));

        $this->assertSame(
            ['id' => 3, 'title' => 'Назва', 'priority' => 'high', 'due_date' => '2026-01-15', 'status' => 'done'],
            (new TaskRowResource($view))->toArray(new Request),
        );
    }
}
