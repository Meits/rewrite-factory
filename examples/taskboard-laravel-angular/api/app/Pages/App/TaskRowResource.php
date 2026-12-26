<?php

declare(strict_types=1);

namespace App\Pages\App;

use App\Tasks\Application\TaskView;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** @property TaskView $resource */
final class TaskRowResource extends JsonResource
{
    /** @return array<string, int|string|null> */
    public function toArray(Request $request): array
    {
        $task = $this->resource;

        return [
            'id' => $task->id,
            'title' => $task->title,
            'priority' => $task->priority->value,
            'due_date' => $task->dueDate,
            'status' => $task->status->value,
        ];
    }
}
