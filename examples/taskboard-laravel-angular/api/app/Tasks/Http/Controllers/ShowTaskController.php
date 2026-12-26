<?php

declare(strict_types=1);

namespace App\Tasks\Http\Controllers;

use App\Tasks\Http\Middleware\ResolveTask;
use App\Tasks\Http\Resources\TaskResource;
use Illuminate\Http\Request;

final class ShowTaskController
{
    public function __invoke(Request $request): TaskResource
    {
        return new TaskResource(ResolveTask::taskOf($request));
    }
}
