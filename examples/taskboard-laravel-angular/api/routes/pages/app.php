<?php

declare(strict_types=1);

use App\Pages\App\ShowAppPageController;
use Illuminate\Support\Facades\Route;

Route::get('pages/app', ShowAppPageController::class);
