<?php

declare(strict_types=1);

namespace App\Auth\Http\Resources;

use App\Auth\Application\AuthenticatedUser;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** @property AuthenticatedUser $resource */
final class UserResource extends JsonResource
{
    public static $wrap = 'user';

    /** @return array{id: int, email: string, name: string} */
    public function toArray(Request $request): array
    {
        return [
            'id' => $this->resource->id,
            'email' => $this->resource->email,
            'name' => $this->resource->name,
        ];
    }
}
