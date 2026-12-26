<?php

declare(strict_types=1);

// Кожен модуль кладе свої маршрути у власний файл; спільний перелік модулі правити не можуть, тому файли підхоплюються самі.
$routeFiles = array_merge(
    glob(app_path('*/Http/routes.php')) ?: [],
    glob(base_path('routes/contexts/*.php')) ?: [],
    glob(base_path('routes/pages/*.php')) ?: [],
);
sort($routeFiles);
foreach ($routeFiles as $routeFile) {
    require $routeFile;
}
