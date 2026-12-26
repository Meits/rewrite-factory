<?php

declare(strict_types=1);

namespace App\Pages\App;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\ResourceCollection;

/** Рядки таблиці в порядку `ORDER BY id`, який дає сервіс задач. */
final class AppPageResource extends ResourceCollection
{
    public static $wrap = 'tasks';

    public $collects = TaskRowResource::class;

    public function withResponse(Request $request, JsonResponse $response): void
    {
        $response->setEncodingOptions(PageError::JSON_OPTIONS);
    }
}
