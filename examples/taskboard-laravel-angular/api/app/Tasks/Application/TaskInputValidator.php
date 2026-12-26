<?php

declare(strict_types=1);

namespace App\Tasks\Application;

use App\Tasks\Domain\TaskPriority;
use App\Tasks\Domain\TaskStatus;

/** Правила полів задачі: повідомлення й нормалізація збігаються з оригіналом (lib/validation.js). */
final class TaskInputValidator
{
    private const TITLE_MAX = 200;

    private const FIELDS = ['title', 'description', 'status', 'priority', 'due_date'];

    /** Пробіли в розумінні JS String.prototype.trim. */
    private const SPACES = '[\t\n\x0B\f\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]+';

    /** @param array<array-key, mixed> $input */
    public function forCreate(array $input): NewTask|TaskErrors
    {
        $values = [];
        $errors = [];
        foreach (self::FIELDS as $field) {
            $this->collect($field, array_key_exists($field, $input) ? $input[$field] : $this->default($field), $values, $errors);
        }
        if ($errors !== []) {
            return new TaskErrors($errors);
        }

        return new NewTask(
            title: $values['title'] ?? '',
            description: $values['description'] ?? '',
            status: TaskStatus::from($values['status'] ?? ''),
            priority: TaskPriority::from($values['priority'] ?? ''),
            dueDate: $values['due_date'] ?? null,
        );
    }

    /**
     * Перевіряються лише передані поля.
     *
     * @param  array<array-key, mixed>  $input
     */
    public function forUpdate(array $input): TaskChanges|TaskErrors
    {
        $values = [];
        $errors = [];
        foreach (self::FIELDS as $field) {
            if (array_key_exists($field, $input)) {
                $this->collect($field, $input[$field], $values, $errors);
            }
        }
        if ($errors !== []) {
            return new TaskErrors($errors);
        }

        return new TaskChanges(
            title: $values['title'] ?? null,
            description: $values['description'] ?? null,
            status: isset($values['status']) ? TaskStatus::from($values['status']) : null,
            priority: isset($values['priority']) ? TaskPriority::from($values['priority']) : null,
            dueDate: $values['due_date'] ?? null,
            dueDateGiven: array_key_exists('due_date', $values),
        );
    }

    private function default(string $field): ?string
    {
        return match ($field) {
            'status' => TaskStatus::Open->value,
            'priority' => TaskPriority::Normal->value,
            'due_date' => null,
            default => '',
        };
    }

    /**
     * @param  array<string, string|null>  $values
     * @param  array<string, string>  $errors
     */
    private function collect(string $field, mixed $raw, array &$values, array &$errors): void
    {
        $error = null;
        $values[$field] = match ($field) {
            'title' => $this->title($raw, $error),
            'description' => $this->description($raw, $error),
            'status' => $this->enumValue(TaskStatus::tryFrom(...), $raw, 'Невідомий статус', $error),
            'priority' => $this->enumValue(TaskPriority::tryFrom(...), $raw, 'Невідомий пріоритет', $error),
            default => $this->dueDate($raw, $error),
        };
        if ($error !== null) {
            $errors[$field] = $error;
            unset($values[$field]);
        }
    }

    private function title(mixed $raw, ?string &$error): string
    {
        $title = is_string($raw) ? $this->trim($raw) : '';
        if ($title === '') {
            $error = 'Вкажіть назву задачі';
        } elseif ($this->utf16Length($title) > self::TITLE_MAX) {
            $error = 'Назва не довша за 200 символів';
        }

        return $title;
    }

    private function description(mixed $raw, ?string &$error): ?string
    {
        if ($raw === null) {
            return '';
        }
        if (! is_string($raw)) {
            $error = 'Опис має бути текстом';

            return null;
        }

        return $this->trim($raw);
    }

    /** @param callable(string): (TaskStatus|TaskPriority|null) $resolve */
    private function enumValue(callable $resolve, mixed $raw, string $message, ?string &$error): ?string
    {
        $case = is_string($raw) ? $resolve($raw) : null;
        if ($case === null) {
            $error = $message;

            return null;
        }

        return $case->value;
    }

    private function dueDate(mixed $raw, ?string &$error): ?string
    {
        if ($raw === null || $raw === '') {
            return null;
        }
        if (! is_string($raw) || ! $this->isDate($raw)) {
            $error = 'Некоректна дата';

            return null;
        }

        return $raw;
    }

    private function isDate(string $value): bool
    {
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})\z/', $value, $parts) !== 1) {
            return false;
        }

        return checkdate((int) $parts[2], (int) $parts[3], (int) $parts[1]) && strcmp($value, '1000') >= 0;
    }

    private function trim(string $value): string
    {
        return preg_replace('/^'.self::SPACES.'|'.self::SPACES.'\z/u', '', $value) ?? $value;
    }

    /** Довжина в UTF-16-одиницях, як `String.length` у JS. */
    private function utf16Length(string $value): int
    {
        return intdiv(strlen(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8')), 2);
    }
}
