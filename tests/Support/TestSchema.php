<?php

declare(strict_types=1);

namespace App\Tests\Support;

use App\Config\AppConfig;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Platforms\PostgreSQLPlatform;
use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;
use DoctrineMigrations\Version20261222000001;
use DoctrineMigrations\Version20261222000002;
use DoctrineMigrations\Version20261222000003;
use DoctrineMigrations\Version20261224000001;
use DoctrineMigrations\Version20261227000001;
use DoctrineMigrations\Version20261227000002;
use DoctrineMigrations\Version20261230000001;
use Psr\Log\NullLogger;
use RuntimeException;

use function array_is_list;

/**
 * Resets the test database schema and applies the PostgreSQL-native baseline
 * Doctrine migration so integration tests run against the exact same schema
 * production uses.
 */
final class TestSchema
{
    public static function reset(Connection $connection): void
    {
        $platform = $connection->getDatabasePlatform();
        if ($platform instanceof PostgreSQLPlatform) {
            $connection->executeStatement('DROP SCHEMA IF EXISTS public CASCADE');
            $connection->executeStatement('CREATE SCHEMA public');

            return;
        }

        $schemaManager = $connection->createSchemaManager();
        foreach ($schemaManager->listTableNames() as $table) {
            $connection->executeStatement($platform->getDropTableSQL($table));
        }
    }

    public static function migrate(AppConfig $config): void
    {
        $connection = (new ConnectionFactory($config))->create();
        self::reset($connection);

        $baseline = new Version20261222000001($connection, new NullLogger());
        $baseline->up(new Schema());
        self::executeQueries($connection, $baseline);

        $watchers = new Version20261222000002($connection, new NullLogger());
        $watchers->up(new Schema());
        self::executeQueries($connection, $watchers);

        $pgEnhancements = new Version20261222000003($connection, new NullLogger());
        $pgEnhancements->up(new Schema());
        self::executeQueries($connection, $pgEnhancements);

        $pipelineWebUrl = new Version20261224000001($connection, new NullLogger());
        $pipelineWebUrl->up(new Schema());
        self::executeQueries($connection, $pipelineWebUrl);

        $cronErrorDismissed = new Version20261227000001($connection, new NullLogger());
        $cronErrorDismissed->up(new Schema());
        self::executeQueries($connection, $cronErrorDismissed);

        $projectDefaultBranch = new Version20261227000002($connection, new NullLogger());
        $projectDefaultBranch->up(new Schema());
        self::executeQueries($connection, $projectDefaultBranch);

        $kanbanMergedClear = new Version20261230000001($connection, new NullLogger());
        $kanbanMergedClear->up(new Schema());
        self::executeQueries($connection, $kanbanMergedClear);

        $connection->close();
    }

    private static function executeQueries(Connection $connection, AbstractMigration $migration): void
    {
        foreach ($migration->getSql() as $query) {
            $params = $query->getParameters();
            if (!array_is_list($params)) {
                throw new RuntimeException('Migration query parameters must be a positional list.');
            }

            $connection->executeStatement($query->getStatement(), $params);
        }
    }
}
