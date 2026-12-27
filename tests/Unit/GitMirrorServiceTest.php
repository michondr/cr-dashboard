<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\Config\RuntimeConfig;
use App\Config\SecretCipher;
use App\Config\SettingsStore;
use App\Review\Infrastructure\Git\GitCommandResult;
use App\Review\Infrastructure\Git\GitCommandRunnerInterface;
use App\Review\Infrastructure\Git\GitDiffParser;
use App\Review\Infrastructure\Git\GitMirrorService;
use App\Review\Infrastructure\Git\ProcessGitCommandRunner;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use InvalidArgumentException;
use PHPUnit\Framework\TestCase;
use RuntimeException;

use function base64_encode;
use function count;
use function file_put_contents;
use function in_array;
use function is_dir;
use function mkdir;
use function rmdir;
use function scandir;
use function sprintf;
use function str_contains;
use function sys_get_temp_dir;
use function trim;
use function uniqid;
use function unlink;

final class GitMirrorServiceTest extends TestCase
{
    private string $tmpDir;
    private ProcessGitCommandRunner $runner;

    protected function setUp(): void
    {
        $this->tmpDir = sys_get_temp_dir() . '/cr-git-mirror-test-' . uniqid('', true);
        mkdir($this->tmpDir, 0775, true);
        $this->runner = new ProcessGitCommandRunner();
    }

    public function testExtractCommitByCommitSquashedTestOrderingAndCommitsBehindTarget(): void
    {
        $workDir = $this->tmpDir . '/work';
        $reposDir = $this->tmpDir . '/repos';
        mkdir($workDir, 0775, true);
        mkdir($reposDir, 0775, true);

        $this->git($workDir, ['init', '-b', 'master']);
        $this->git($workDir, ['config', 'user.name', 'Test Author']);
        $this->git($workDir, ['config', 'user.email', 'test@example.test']);

        mkdir($workDir . '/src', 0775, true);
        mkdir($workDir . '/tests', 0775, true);
        file_put_contents($workDir . '/src/App.php', "<?php\nclass App { public function run(): int { return 1; } }\n");
        $this->git($workDir, ['add', '.']);
        $this->git($workDir, ['commit', '-m', 'chore: initial master']);

        // Create feature branch with 2 commits mixing prod + test files
        $this->git($workDir, ['checkout', '-b', 'feat/review']);
        file_put_contents(
            $workDir . '/tests/AppTest.php',
            "<?php\n// test file\nself::assertSame(2, (new App())->run());\n",
        );
        file_put_contents(
            $workDir . '/src/App.php',
            "<?php\nclass App { public function run(): int { return 2; } }\n",
        );
        $this->git($workDir, ['add', '.']);
        $this->git($workDir, [
            'commit',
            '-m',
            'feat: return 2 and add test',
            '-m',
            "Explain why return value changed.\n\n- Updates App::run()\n- Adds AppTest coverage",
        ]);
        $commit1 = trim($this->git($workDir, ['rev-parse', 'HEAD']));

        file_put_contents($workDir . '/src/Helper.spec.ts', "test('helper', () => expect(true).toBe(true));\n");
        file_put_contents($workDir . '/src/Helper.ts', "export const helper = () => true;\n");
        $this->git($workDir, ['add', '.']);
        $this->git($workDir, ['commit', '-m', 'feat: add helper and spec']);
        $commit2 = trim($this->git($workDir, ['rev-parse', 'HEAD']));

        // Advance master by 2 commits so feature branch is 2 commits behind master
        $this->git($workDir, ['checkout', 'master']);
        file_put_contents($workDir . '/README.md', "# Repo\n");
        $this->git($workDir, ['add', '.']);
        $this->git($workDir, ['commit', '-m', 'docs: add readme']);
        file_put_contents($workDir . '/README.md', "# Repo\nUpdated.\n");
        $this->git($workDir, ['add', '.']);
        $this->git($workDir, ['commit', '-m', 'docs: update readme']);
        $masterHead = trim($this->git($workDir, ['rev-parse', 'HEAD']));

        // Clone into bare mirror at {reposDir}/42.git
        $barePath = $reposDir . '/42.git';
        $this->git($this->tmpDir, ['clone', '--bare', $workDir, $barePath]);

        $config = TestAppConfig::create(null, ['gitReposDir' => $reposDir]);
        $service = new GitMirrorService($config, null, $this->runner);

        self::assertTrue($service->hasMirror(42));
        self::assertSame(2, $service->commitsBehindTarget(42, $commit2, 'master'));
        self::assertSame(0, $service->commitsBehindTarget(42, $masterHead, 'master'));

        // Changed files between commit1 and commit2
        $changed = $service->changedFilesBetween(42, $commit1, $commit2);
        self::assertContains('src/Helper.ts', $changed);
        self::assertContains('src/Helper.spec.ts', $changed);
        self::assertNotContains('src/App.php', $changed);

        // Commit-by-commit diff: verifies production files come strictly before test files
        $commitDiff = $service->extractDiff(42, $commit2, 'master', 'commits');
        self::assertSame('commits', $commitDiff['mode']);
        self::assertSame(2, $commitDiff['total_blocks']);
        self::assertFalse($commitDiff['has_more']);
        self::assertCount(2, $commitDiff['commits']);

        /** @var list<array{path: string, is_test: bool, blob_sha: string}> $c1Files */
        $c1Files = $commitDiff['commits'][0]['files'];
        self::assertSame(['src/App.php', 'tests/AppTest.php'], [$c1Files[0]['path'], $c1Files[1]['path']]);
        self::assertFalse($c1Files[0]['is_test']);
        self::assertTrue($c1Files[1]['is_test']);
        self::assertNotSame('', $c1Files[0]['blob_sha']);

        /** @var list<array{path: string, is_test: bool}> $c2Files */
        $c2Files = $commitDiff['commits'][1]['files'];
        self::assertSame(['src/Helper.ts', 'src/Helper.spec.ts'], [$c2Files[0]['path'], $c2Files[1]['path']]);
        self::assertFalse($c2Files[0]['is_test']);
        self::assertTrue($c2Files[1]['is_test']);

        // Chunked progressive block loading (offset=0, limit=1 -> has_more=true; offset=1, limit=1 -> has_more=false)
        $chunk0 = $service->extractDiff(42, $commit2, 'master', 'commits', 0, 1);
        self::assertCount(1, $chunk0['commits']);
        self::assertTrue($chunk0['has_more']);
        self::assertSame($commit1, $chunk0['commits'][0]['sha']);
        self::assertSame('feat: return 2 and add test', $chunk0['commits'][0]['title']);
        self::assertSame(
            "Explain why return value changed.\n\n- Updates App::run()\n- Adds AppTest coverage",
            $chunk0['commits'][0]['description'],
        );
        self::assertSame($chunk0['commits'][0]['description'], $chunk0['commits'][0]['body']);

        $chunk1 = $service->extractDiff(42, $commit2, 'master', 'commits', 1, 1);
        self::assertCount(1, $chunk1['commits']);
        self::assertFalse($chunk1['has_more']);
        self::assertSame($commit2, $chunk1['commits'][0]['sha']);
        self::assertSame('', $chunk1['commits'][0]['description']);
        self::assertSame('', $chunk1['commits'][0]['body']);

        // Squashed diff: production files strictly before test files
        $squashed = $service->extractDiff(42, $commit2, 'master', 'squashed');
        self::assertSame('squashed', $squashed['mode']);
        self::assertSame(4, $squashed['total_blocks']);
        /** @var list<array{path: string, is_test: bool}> $sqFiles */
        $sqFiles = $squashed['files'];
        self::assertSame(
            ['src/App.php', 'src/Helper.ts', 'src/Helper.spec.ts', 'tests/AppTest.php'],
            [$sqFiles[0]['path'], $sqFiles[1]['path'], $sqFiles[2]['path'], $sqFiles[3]['path']],
        );

        // Manifest-first lazy diff loading (commits mode): returns all 4 file metadata entries WITHOUT hunks,
        // plus full hunks for ONLY the first 2 files!
        $manifestCommits = $service->extractDiffManifest(
            42,
            $commit2,
            'master',
            'commits',
            GitDiffParser::DEFAULT_TEST_PATTERNS,
            2,
        );
        self::assertTrue($manifestCommits['manifest']);
        self::assertSame(4, $manifestCommits['total_files']);
        self::assertCount(2, $manifestCommits['commits']);
        self::assertCount(2, $manifestCommits['initial_files']);
        self::assertSame(
            "Explain why return value changed.\n\n- Updates App::run()\n- Adds AppTest coverage",
            $manifestCommits['commits'][0]['description'],
        );
        self::assertSame($manifestCommits['commits'][0]['description'], $manifestCommits['commits'][0]['body']);
        self::assertSame('', $manifestCommits['commits'][1]['description']);
        /** @var list<array<string, mixed>> $mc0Files */
        $mc0Files = $manifestCommits['commits'][0]['files'];
        self::assertArrayNotHasKey('hunks', $mc0Files[0]);
        self::assertArrayHasKey('estimated_lines', $mc0Files[0]);
        self::assertArrayHasKey($commit1 . '::src/App.php', $manifestCommits['initial_files']);

        // Targeted lazy fetch returns hunks ONLY for the requested file(s) in commit2
        $targetedCommit = $service->extractFileDiffs(42, $commit2, 'master', 'commits', $commit2, ['src/Helper.ts']);
        self::assertCount(1, $targetedCommit['files']);
        self::assertSame('src/Helper.ts', $targetedCommit['files'][0]['path']);
        self::assertNotEmpty($targetedCommit['files'][0]['hunks']);

        // Manifest + targeted fetch in squashed mode
        $manifestSquashed = $service->extractDiffManifest(
            42,
            $commit2,
            'master',
            'squashed',
            GitDiffParser::DEFAULT_TEST_PATTERNS,
            1,
        );
        self::assertSame(4, $manifestSquashed['total_files']);
        self::assertCount(1, $manifestSquashed['initial_files']);
        self::assertArrayHasKey('squashed::src/App.php', $manifestSquashed['initial_files']);
        $targetedSq = $service->extractFileDiffs(42, $commit2, 'master', 'squashed', null, ['tests/AppTest.php']);
        self::assertCount(1, $targetedSq['files']);
        self::assertSame('tests/AppTest.php', $targetedSq['files'][0]['path']);
        self::assertSame(3, $targetedSq['files'][0]['total_lines']);

        // readFileLines slices exact 1-based lines from bare mirror and rejects invalid SHA/path
        $slice = $service->readFileLines(42, $commit1, 'tests/AppTest.php', 2, 3);
        self::assertSame(3, $slice['total_lines']);
        self::assertSame(2, $slice['from']);
        self::assertSame(3, $slice['to']);
        self::assertSame([
            ['line' => 2, 'text' => '// test file'],
            ['line' => 3, 'text' => 'self::assertSame(2, (new App())->run());'],
        ], $slice['lines']);

        try {
            $service->readFileLines(42, 'not-a-sha', 'tests/AppTest.php', 1, 5);
            self::fail('Expected InvalidArgumentException for invalid SHA');
        } catch (InvalidArgumentException) {
            // Expected
        }

        try {
            $service->readFileLines(42, $commit1, '../etc/passwd', 1, 5);
            self::fail('Expected InvalidArgumentException for path traversal');
        } catch (InvalidArgumentException) {
            // Expected
        }
    }

    public function testTokenRedactionNeverLeaksSyncTokenInErrors(): void
    {
        $secret = 'glpat-super-secret-sync-token-999';
        $basicEncoded = base64_encode('oauth2:' . $secret);
        $redacted = GitMirrorService::redactSecrets(
            sprintf(
                'fatal: Authorization: Basic %s and Authorization: Bearer %s and https://oauth2:%s@gitlab.test/r.git',
                $basicEncoded,
                $secret,
                $secret,
            ),
            $secret,
        );
        self::assertFalse(str_contains($redacted, $secret));
        self::assertFalse(str_contains($redacted, $basicEncoded));
        self::assertStringContainsString('[REDACTED]', $redacted);

        // Simulated failing runner echoing token & base64 header in stderr: exception must redact both
        $failingRunner = new class ($secret, $basicEncoded) implements GitCommandRunnerInterface {
            public function __construct(
                private readonly string $secret,
                private readonly string $basicEncoded,
            ) {
            }

            public function run(
                array $args,
                null|string $cwd = null,
                array $env = [],
                int $timeoutSeconds = 60,
            ): GitCommandResult {
                return new GitCommandResult(
                    128,
                    '',
                    'fatal: unable to access with Authorization: Basic ' . $this->basicEncoded . ' ' . $this->secret,
                );
            }
        };

        $config = TestAppConfig::create(null, [
            'gitReposDir' => $this->tmpDir . '/repos-fail',
            'gitlabToken' => $secret,
        ]);
        $service = new GitMirrorService($config, null, $failingRunner);

        try {
            $service->ensureMirrored(99, 'group/private-app');
            self::fail('Expected RuntimeException on failing git clone.');
        } catch (RuntimeException $e) {
            self::assertFalse(str_contains($e->getMessage(), $secret));
            self::assertFalse(str_contains($e->getMessage(), $basicEncoded));
            self::assertStringContainsString('[REDACTED]', $e->getMessage());
        }
    }

    public function testEnsureMirroredUsesLiveRuntimeConfigBasicOauth2HeaderAndFallsBackToPersonalPat(): void
    {
        $sharedToken = 'glpat-db-shared-token-123';
        $personalPat = 'glpat-personal-fallback-456';
        $expectedSharedHeader = 'http.extraHeader=Authorization: Basic ' . base64_encode('oauth2:' . $sharedToken);
        $expectedPatHeader = 'http.extraHeader=Authorization: Basic ' . base64_encode('oauth2:' . $personalPat);

        $config = TestAppConfig::create(null, [
            'gitReposDir' => $this->tmpDir . '/repos-auth',
            'gitlabToken' => 'env-stale-token',
        ]);
        TestSchema::migrate($config);
        $conn = (new ConnectionFactory($config))->create();
        $store = new SettingsStore($conn);
        $runtimeConfig = new RuntimeConfig($config, $store, new SecretCipher('test-secret'));
        $runtimeConfig->saveFromInput([
            'gitlab_url' => 'https://gitlab.example.com',
            'gitlab_token' => $sharedToken,
        ]);

        // Runner rejects shared token on first clone attempt, succeeds on personal PAT fallback
        $recordingRunner = new class ($expectedPatHeader) implements GitCommandRunnerInterface {
            /** @var list<list<string>> */
            public array $calls = [];

            public function __construct(private readonly string $acceptHeader)
            {
            }

            public function run(
                array $args,
                null|string $cwd = null,
                array $env = [],
                int $timeoutSeconds = 60,
            ): GitCommandResult {
                $this->calls[] = $args;
                if (in_array($this->acceptHeader, $args, true)) {
                    return new GitCommandResult(0, '', '');
                }

                return new GitCommandResult(128, '', 'fatal: Authentication failed');
            }
        };

        $service = new GitMirrorService($config, $runtimeConfig, $recordingRunner);
        $path = $service->ensureMirrored(5, 'team/backend', true, $personalPat);

        self::assertSame($this->tmpDir . '/repos-auth/5.git', $path);
        // 2 clone attempts (shared fail -> PAT ok) + 1 refspec config + 2 fetch attempts (shared fail -> PAT ok)
        self::assertCount(5, $recordingRunner->calls);
        // First clone attempt uses live DB shared token with Basic oauth2:<token> (never Bearer)
        self::assertContains($expectedSharedHeader, $recordingRunner->calls[0]);
        self::assertNotContains('http.extraHeader=Authorization: Bearer ' . $sharedToken, $recordingRunner->calls[0]);
        self::assertContains('https://gitlab.example.com/team/backend.git', $recordingRunner->calls[0]);
        // Second clone attempt falls back cleanly to caller's personal PAT
        self::assertContains($expectedPatHeader, $recordingRunner->calls[1]);
        // Fetch attempts follow the exact same Basic oauth2 + fallback order
        self::assertContains($expectedSharedHeader, $recordingRunner->calls[3]);
        self::assertContains($expectedPatHeader, $recordingRunner->calls[4]);
    }

    public function testDefaultTestPatternsMatchExpectedFiles(): void
    {
        self::assertTrue(GitDiffParser::isTestFile('tests/Unit/Foo.php'));
        self::assertTrue(GitDiffParser::isTestFile('src/FooTest.php'));
        self::assertTrue(GitDiffParser::isTestFile('frontend/app.spec.js'));
        self::assertTrue(GitDiffParser::isTestFile('frontend/app.test.mjs'));
        self::assertFalse(GitDiffParser::isTestFile('src/Service/ReviewHandler.php'));
    }

    protected function tearDown(): void
    {
        if (is_dir($this->tmpDir)) {
            $this->removeDir($this->tmpDir);
        }
    }

    /**
     * @param list<string> $args
     */
    private function git(string $cwd, array $args): string
    {
        $res = $this->runner->run($args, $cwd);
        if (!$res->isSuccess()) {
            self::fail('git command failed: ' . $res->stderr . ' ' . $res->stdout);
        }

        return $res->stdout;
    }

    private function removeDir(string $dir): void
    {
        $items = scandir($dir);
        if ($items === false) {
            return;
        }
        foreach ($items as $item) {
            if ($item === '.' || $item === '..') {
                continue;
            }
            $path = $dir . '/' . $item;
            if (is_dir($path)) {
                $this->removeDir($path);
            } else {
                @unlink($path);
            }
        }
        if (count($items) >= 2) {
            @rmdir($dir);
        }
    }
}
