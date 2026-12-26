<?php

declare(strict_types=1);

return [
    [
        'path' => '/api/auth/login',
        'methods' => [
            'POST',
        ],
    ],
    [
        'path' => '/api/auth/logout',
        'methods' => [
            'POST',
        ],
    ],
    [
        'path' => '/api/me',
        'methods' => [
            'GET',
        ],
    ],
    [
        'path' => '/api/tasks',
        'methods' => [
            'GET',
            'POST',
        ],
    ],
    [
        'path' => '/api/tasks/{id}',
        'methods' => [
            'GET',
            'PATCH',
        ],
    ],
];
