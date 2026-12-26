<?php

declare(strict_types=1);

namespace App\Auth\Http\Rules;

use Closure;
use Illuminate\Contracts\Validation\ValidationRule;

final class NonEmptyString implements ValidationRule
{
    public bool $implicit = true;

    public function __construct(private readonly string $message) {}

    public function validate(string $attribute, mixed $value, Closure $fail): void
    {
        if (! is_string($value) || $value === '') {
            $fail($this->message);
        }
    }
}
