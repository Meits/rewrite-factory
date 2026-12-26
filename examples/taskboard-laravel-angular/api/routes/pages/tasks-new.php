<?php

declare(strict_types=1);

use App\Pages\TasksNew\ShowTasksNewPageController;
use Illuminate\Support\Facades\Route;

Route::get('pages/tasks-new', ShowTasksNewPageController::class);
