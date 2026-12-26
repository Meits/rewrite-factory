<?php

declare(strict_types=1);

namespace App\Tasks\Http\Resources;

use App\Tasks\Application\TaskView;
use App\Tasks\Http\Responses\ApiError;
use DateTimeZone;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** @property TaskView $resource */
final class TaskResource extends JsonResource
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
            'created_at' => $task->createdAt->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z'),
        ];
    }

    public function withResponse(Request $request, JsonResponse $response): void
    {
        $response->setEncodingOptions(ApiError::JSON_OPTIONS);
    }
}
