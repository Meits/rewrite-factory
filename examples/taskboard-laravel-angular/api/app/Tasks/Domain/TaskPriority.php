<?php

declare(strict_types=1);

namespace App\Tasks\Domain;

enum TaskPriority: string
{
    case Low = 'low';
    case Normal = 'normal';
    case High = 'high';
}
