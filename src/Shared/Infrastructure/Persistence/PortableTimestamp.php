<?php

declare(strict_types=1);

namespace App\Shared\Infrastructure\Persistence;

use DateTimeImmutable;
use DateTimeZone;
use Throwable;

use function gmdate;
use function is_int;
use function is_string;

use const DATE_ATOM;

/**
 * Portable UTC timestamp serialization ('Y-m-d H:i:s') compatible with both
 * SQLite DATETIME and PostgreSQL TIMESTAMP columns without dialect functions.
 */
final class PortableTimestamp
{
    public const FORMAT = 'Y-m-d H:i:s';

    public static function toStorage(int $epoch): string
    {
        return gmdate(self::FORMAT, $epoch);
    }

    public static function toNullableStorage(null|int $epoch): null|string
    {
        return $epoch === null ? null : self::toStorage($epoch);
    }

    public static function fromStorage(mixed $value): null|int
    {
        if ($value === null) {
            return null;
        }
        if (is_int($value)) {
            return $value;
        }
        if (!is_string($value) || $value === '') {
            return null;
        }

        $utc = new DateTimeZone('UTC');
        $parsed = DateTimeImmutable::createFromFormat('!' . self::FORMAT, $value, $utc);
        if ($parsed !== false) {
            return $parsed->getTimestamp();
        }

        try {
            return (new DateTimeImmutable($value, $utc))->getTimestamp();
        } catch (Throwable) {
            return null;
        }
    }

    public static function toIso(null|int $epoch): null|string
    {
        return $epoch === null ? null : gmdate(DATE_ATOM, $epoch);
    }
}
