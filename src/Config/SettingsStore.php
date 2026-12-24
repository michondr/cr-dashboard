<?php

declare(strict_types=1);

namespace App\Config;

use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Exception\TableNotFoundException;

use function is_string;
use function time;

/**
 * Portable DBAL key/value persistence on `app_settings`. Uses standard
 * SELECT / INSERT / UPDATE / DELETE statements so SQLite and PostgreSQL behave
 * identically without dialect-specific upsert clauses.
 */
final class SettingsStore
{
    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * @return array<string, string>
     */
    public function all(): array
    {
        try {
            $rows = $this->connection->fetchAllAssociative(
                'SELECT setting_key, setting_value FROM app_settings',
            );
        } catch (TableNotFoundException) {
            return [];
        }

        $result = [];
        foreach ($rows as $row) {
            $key = $row['setting_key'] ?? null;
            $value = $row['setting_value'] ?? null;
            if (is_string($key) && is_string($value)) {
                $result[$key] = $value;
            }
        }

        return $result;
    }

    public function get(string $key): null|string
    {
        try {
            $value = $this->connection->fetchOne(
                'SELECT setting_value FROM app_settings WHERE setting_key = ?',
                [$key],
            );
        } catch (TableNotFoundException) {
            return null;
        }

        return is_string($value) ? $value : null;
    }

    public function set(string $key, string $value, null|int $now = null): void
    {
        $timestamp = PortableTimestamp::toStorage($now ?? time());

        $updated = $this->connection->executeStatement(
            'UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?',
            [$value, $timestamp, $key],
        );

        if ($updated === 0) {
            $this->connection->insert('app_settings', [
                'setting_key' => $key,
                'setting_value' => $value,
                'updated_at' => $timestamp,
            ]);
        }
    }

    /**
     * @param array<string, string> $values
     */
    public function setMany(array $values, null|int $now = null): void
    {
        $at = $now ?? time();
        $this->connection->transactional(function () use ($values, $at): void {
            foreach ($values as $key => $value) {
                $this->set($key, $value, $at);
            }
        });
    }

    public function delete(string $key): void
    {
        $this->connection->executeStatement(
            'DELETE FROM app_settings WHERE setting_key = ?',
            [$key],
        );
    }
}
