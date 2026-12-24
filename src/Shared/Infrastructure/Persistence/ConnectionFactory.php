<?php

declare(strict_types=1);

namespace App\Shared\Infrastructure\Persistence;

use App\Config\AppConfig;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\DriverManager;
use Doctrine\DBAL\Tools\DsnParser;

use function array_key_exists;
use function dirname;
use function is_dir;
use function is_string;
use function mkdir;
use function str_starts_with;

/**
 * Opens the Doctrine DBAL connection from {@see AppConfig::$databaseUrl}
 * (PostgreSQL by default). Only opens the connection — schema is managed
 * exclusively by Doctrine migrations.
 */
final class ConnectionFactory
{
    public function __construct(private readonly AppConfig $config)
    {
    }

    public function create(): Connection
    {
        $parser = new DsnParser([
            'postgresql' => 'pdo_pgsql',
            'postgres' => 'pdo_pgsql',
            'pgsql' => 'pdo_pgsql',
            'pdo-pgsql' => 'pdo_pgsql',
            'sqlite' => 'sqlite3',
            'sqlite3' => 'sqlite3',
            'pdo-sqlite' => 'pdo_sqlite',
        ]);

        $params = $parser->parse($this->config->databaseUrl);

        $driver = array_key_exists('driver', $params) ? $params['driver'] : null;
        $rawPath = array_key_exists('path', $params) ? $params['path'] : null;
        if (
            ($driver === 'sqlite3' || $driver === 'pdo_sqlite')
            && is_string($rawPath)
            && $rawPath !== ':memory:'
        ) {
            $path = str_starts_with($rawPath, '/')
                ? $rawPath
                : $this->config->projectRoot . '/' . $rawPath;
            $params['path'] = $path;

            $directory = dirname($path);
            if (!is_dir($directory)) {
                mkdir($directory, 0777, true);
            }
        }

        return DriverManager::getConnection($params);
    }
}
