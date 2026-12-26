<?php

declare(strict_types=1);

namespace App\Tasks\Http\Resources;

use App\Tasks\Http\Responses\ApiError;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\ResourceCollection;

final class TaskCollection extends ResourceCollection
{
    public static $wrap = 'tasks';

    public $collects = TaskResource::class;

    public function withResponse(Request $request, JsonResponse $response): void
    {
        $response->setEncodingOptions(ApiError::JSON_OPTIONS);
    }
}
