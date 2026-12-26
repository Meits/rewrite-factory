<?php

declare(strict_types=1);

namespace App\Tasks\Http\Middleware;

use App\Tasks\Application\AccessGate;
use App\Tasks\Http\Responses\ApiError;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

final readonly class RequireSession
{
    public function __construct(private AccessGate $gate) {}

    public function handle(Request $request, Closure $next): Response
    {
        $token = $request->cookie($this->gate->sessionCookieName());
        if (! $this->gate->permits(is_string($token) ? $token : null)) {
            return ApiError::unauthorized();
        }

        /** @var Response */
        return $next($request);
    }
}
