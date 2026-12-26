<?php

declare(strict_types=1);

use Illuminate\Support\Facades\Route;

/** @var array<string, mixed> $handlers */
$handlers = config('route-handlers', []);

/** @var list<array{path: string, methods: list<string>}> $map */
$map = config('route-map', []);

foreach ($map as $entry) {
    foreach ($entry['methods'] as $method) {
        $handler = $handlers[$method.' '.$entry['path']] ?? static fn () => response()->json(['error' => 'not implemented'], 501);
        Route::match([$method], $entry['path'], $handler);
    }
}
