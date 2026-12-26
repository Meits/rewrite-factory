<?php

declare(strict_types=1);

namespace App\Tasks\Application;

final readonly class TaskErrors
{
    /** @param array<string, string> $messages повідомлення за іменем поля, одне на поле */
    public function __construct(public array $messages) {}
}
