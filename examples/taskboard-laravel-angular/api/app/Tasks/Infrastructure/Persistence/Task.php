<?php

declare(strict_types=1);

namespace App\Tasks\Infrastructure\Persistence;

use Illuminate\Database\Eloquent\Model;

final class Task extends Model
{
    protected $table = 'tasks';

    protected $primaryKey = 'id';

    public $timestamps = false;

    /** @var list<string> */
    protected $guarded = [];

    /** @var array<string, string> */
    protected $casts = [
        'due_date' => 'date',
        'created_at' => 'datetime',
    ];
}
