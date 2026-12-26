<?php

declare(strict_types=1);

namespace Tests\Unit\Pages\TasksId;

use App\Pages\TasksId\TasksIdPageResource;
use App\Tasks\Application\TaskView;
use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;
use DateTimeImmutable;
use Illuminate\Http\Request;
use PHPUnit\Framework\TestCase;

/** Джерело очікувань: поля, які виводить app/app/tasks/[id]/page.js оригіналу. */
final class TasksIdPageResourceTest extends TestCase
{
    public function test_exposes_only_fields_rendered_by_the_page(): void
    {
        $view = new TaskView(7, 'Назва', 'Опис', TaskStatus::Open, TaskPriority::Low, null, new DateTimeImmutable('2026-01-01'));

        $this->assertSame(
            ['id' => 7, 'title' => 'Назва', 'description' => 'Опис', 'status' => 'open', 'priority' => 'low', 'due_date' => null],
            (new TasksIdPageResource($view))->toArray(new Request),
        );
    }
}
