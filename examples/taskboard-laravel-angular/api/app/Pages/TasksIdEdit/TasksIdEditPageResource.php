<?php

declare(strict_types=1);

namespace App\Pages\TasksIdEdit;

use App\Tasks\Application\TaskView;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** @property TaskView $resource */
final class TasksIdEditPageResource extends JsonResource
{
    public static $wrap = 'task';

    /** @return array<string, int|string|null> */
    public function toArray(Request $request): array
    {
        $task = $this->resource;

        return [
            'id' => $task->id,
            'title' => $task->title,
            'description' => $task->description,
            'status' => $task->status->value,
            'priority' => $task->priority->value,
            'due_date' => $task->dueDate,
        ];
    }

    public function withResponse(Request $request, JsonResponse $response): void
    {
        $response->setEncodingOptions(PageError::JSON_OPTIONS);
    }
}
