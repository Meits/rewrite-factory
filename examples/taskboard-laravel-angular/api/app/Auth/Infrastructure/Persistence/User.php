<?php

declare(strict_types=1);

namespace App\Auth\Infrastructure\Persistence;

use Illuminate\Database\Eloquent\Model;

final class User extends Model
{
    protected $table = 'users';

    protected $primaryKey = 'id';

    public $timestamps = false;

    /** @var list<string> */
    protected $guarded = [];
}
