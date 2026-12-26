<?php

declare(strict_types=1);

namespace App\Auth\Infrastructure\Security;

use App\Auth\Application\SessionTokens;
use Illuminate\Support\Carbon;

/** Токен: `<userId>.<expires>.<hmac-sha256 hex>`. */
final readonly class HmacSessionTokens implements SessionTokens
{
    public function __construct(private string $secret) {}

    public function issue(int $userId): string
    {
        $payload = $userId.'.'.(Carbon::now()->getTimestamp() + self::TTL_SECONDS);

        return $payload.'.'.$this->sign($payload);
    }

    public function userIdFrom(?string $token): ?int
    {
        $parts = explode('.', (string) $token);
        if (count($parts) < 3) {
            return null;
        }
        [$userId, $expires, $signature] = $parts;
        if ($signature === '' || ! hash_equals($this->sign($userId.'.'.$expires), $signature)) {
            return null;
        }
        if (! ctype_digit($userId) || ! ctype_digit($expires) || (int) $expires <= Carbon::now()->getTimestamp()) {
            return null;
        }

        return (int) $userId;
    }

    private function sign(string $payload): string
    {
        return hash_hmac('sha256', $payload, $this->secret);
    }
}
