<?php

declare(strict_types=1);

namespace App\Tasks\Domain;

enum TaskStatus: string
{
    case Open = 'open';
    case Done = 'done';
}
