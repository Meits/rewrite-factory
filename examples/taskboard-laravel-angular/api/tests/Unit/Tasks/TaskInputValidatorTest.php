<?php

declare(strict_types=1);

namespace Tests\Unit\Tasks;

use App\Tasks\Application\NewTask;
use App\Tasks\Application\TaskChanges;
use App\Tasks\Application\TaskErrors;
use App\Tasks\Application\TaskInputValidator;
use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** Джерело очікувань: lib/validation.js оригіналу. */
final class TaskInputValidatorTest extends TestCase
{
    private TaskInputValidator $validator;

    protected function setUp(): void
    {
        $this->validator = new TaskInputValidator;
    }

    public function test_create_fills_defaults(): void
    {
        $task = $this->validator->forCreate(['title' => 'Т']);

        $this->assertInstanceOf(NewTask::class, $task);
        $this->assertSame('', $task->description);
        $this->assertSame(TaskStatus::Open, $task->status);
        $this->assertSame(TaskPriority::Normal, $task->priority);
        $this->assertNull($task->dueDate);
    }

    public function test_create_without_title_fails_on_default_empty_title(): void
    {
        $result = $this->validator->forCreate([]);

        $this->assertInstanceOf(TaskErrors::class, $result);
        $this->assertSame(['title' => 'Вкажіть назву задачі'], $result->messages);
    }

    public function test_explicit_null_is_not_the_default(): void
    {
        $result = $this->validator->forCreate(['title' => 'Т', 'status' => null, 'priority' => null, 'description' => null, 'due_date' => null]);

        $this->assertInstanceOf(TaskErrors::class, $result);
        $this->assertSame(['status' => 'Невідомий статус', 'priority' => 'Невідомий пріоритет'], $result->messages);
    }

    /** @return array<string, array{mixed, bool}> */
    public static function titles(): array
    {
        return [
            'рівно 200' => [str_repeat('я', 200), true],
            '201' => [str_repeat('я', 201), false],
            'пробіли не рахуються' => [' '.str_repeat('я', 200).' ', true],
            'емодзі = 2 одиниці UTF-16' => [str_repeat('😀', 101), false],
            '100 емодзі = 200' => [str_repeat('😀', 100), true],
            'тільки nbsp' => ["\u{A0}\u{FEFF}", false],
            'число' => [5, false],
            'null' => [null, false],
        ];
    }

    #[DataProvider('titles')]
    public function test_title_rules(mixed $title, bool $valid): void
    {
        $this->assertSame($valid, $this->validator->forCreate(['title' => $title]) instanceof NewTask);
    }

    public function test_title_is_trimmed_like_js(): void
    {
        $task = $this->validator->forCreate(['title' => "\u{3000}\u{FEFF} Назва \t\n"]);

        $this->assertInstanceOf(NewTask::class, $task);
        $this->assertSame('Назва', $task->title);
    }

    /** @return array<string, array{mixed, bool}> */
    public static function dates(): array
    {
        return [
            'звичайна' => ['2026-01-15', true],
            'високосний день' => ['2024-02-29', true],
            'не високосний' => ['2026-02-29', false],
            '30 лютого' => ['2026-02-30', false],
            'місяць 13' => ['2026-13-01', false],
            'день 00' => ['2026-01-00', false],
            'рік до 1000' => ['0999-12-31', false],
            'рік 1000' => ['1000-01-01', true],
            'без нулів' => ['2026-1-5', false],
            'з часом' => ['2026-01-15T10:00', false],
            'з переводом рядка' => ["2026-01-15\n", false],
            'число' => [20260115, false],
        ];
    }

    #[DataProvider('dates')]
    public function test_due_date_rules(mixed $date, bool $valid): void
    {
        $this->assertSame($valid, $this->validator->forCreate(['title' => 'Т', 'due_date' => $date]) instanceof NewTask);
    }

    public function test_empty_string_due_date_means_none(): void
    {
        $task = $this->validator->forCreate(['title' => 'Т', 'due_date' => '']);

        $this->assertInstanceOf(NewTask::class, $task);
        $this->assertNull($task->dueDate);
    }

    public function test_update_checks_only_given_fields(): void
    {
        $changes = $this->validator->forUpdate(['status' => 'done']);

        $this->assertInstanceOf(TaskChanges::class, $changes);
        $this->assertSame(TaskStatus::Done, $changes->status);
        $this->assertNull($changes->title);
        $this->assertFalse($changes->dueDateGiven);
        $this->assertFalse($changes->isEmpty());
    }

    public function test_update_distinguishes_cleared_date_from_absent(): void
    {
        $changes = $this->validator->forUpdate(['due_date' => null]);

        $this->assertInstanceOf(TaskChanges::class, $changes);
        $this->assertTrue($changes->dueDateGiven);
        $this->assertNull($changes->dueDate);
        $this->assertFalse($changes->isEmpty());
    }

    public function test_update_with_nothing_is_empty(): void
    {
        $changes = $this->validator->forUpdate(['unknown' => 1]);

        $this->assertInstanceOf(TaskChanges::class, $changes);
        $this->assertTrue($changes->isEmpty());
    }

    public function test_update_null_description_becomes_empty_text(): void
    {
        $changes = $this->validator->forUpdate(['description' => null]);

        $this->assertInstanceOf(TaskChanges::class, $changes);
        $this->assertSame('', $changes->description);
    }
}
