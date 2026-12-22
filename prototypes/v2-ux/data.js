// Realistic fixture dataset matching cr-dashboard's exact domain, 10 metrics,
// 12 MR table columns, 3-column Kanban states, multi-commit diffs, Cobertura coverage & discussions.

export const TEAM_USERS = [
    { id: 1, name: 'Elena Novak',  username: 'enovak',  initials: 'EN', color: '#589df6', mr_count: 14 },
    { id: 2, name: 'Martin Kral',  username: 'mkral',   initials: 'MK', color: '#629755', mr_count: 11 },
    { id: 3, name: 'Tomas Svoboda',username: 'tsvo',    initials: 'TS', color: '#d19a66', mr_count: 9 },
    { id: 4, name: 'Petra Dvorak', username: 'pdvorak', initials: 'PD', color: '#b388eb', mr_count: 8 },
    { id: 5, name: 'Lukas Benes',  username: 'lbenes',  initials: 'LB', color: '#56b6c2', mr_count: 6 },
];

export const PROJECTS = {
    10: { id: 10, name: 'Core API',      path_with_namespace: 'platform/core-api',      short: 'CA', color: '#589df6' },
    11: { id: 11, name: 'Web Portal',    path_with_namespace: 'platform/web-portal',    short: 'WP', color: '#629755' },
    12: { id: 12, name: 'Billing Sync',  path_with_namespace: 'platform/billing-sync',  short: 'BS', color: '#d19a66' },
    13: { id: 13, name: 'Search Engine', path_with_namespace: 'platform/search-engine', short: 'SE', color: '#b388eb' },
};

export const TABLE_COLUMNS = [
    { key: 'project',   label: 'Project',     defaultWidth: 68,  minWidth: 48,  visible: true },
    { key: 'jira',      label: 'Jira',        defaultWidth: 96,  minWidth: 72,  visible: true },
    { key: 'title',     label: 'Title',       defaultWidth: 310, minWidth: 160, visible: true },
    { key: 'desc',      label: 'Description', defaultWidth: 150, minWidth: 90,  visible: true },
    { key: 'author',    label: 'Author',      defaultWidth: 132, minWidth: 95,  visible: true },
    { key: 'status',    label: 'Status',      defaultWidth: 230, minWidth: 140, visible: true },
    { key: 'age',       label: 'Age',         defaultWidth: 98,  minWidth: 80,  visible: true },
    { key: 'first',     label: '1st App',     defaultWidth: 94,  minWidth: 76,  visible: true },
    { key: 'approvers', label: 'Approvers',   defaultWidth: 96,  minWidth: 72,  visible: true },
    { key: 'pipe',      label: 'Pipe',        defaultWidth: 50,  minWidth: 42,  visible: true },
    { key: 'commits',   label: 'Commits',     defaultWidth: 82,  minWidth: 66,  visible: true },
    { key: 'changes',   label: 'Changes',     defaultWidth: 86,  minWidth: 70,  visible: true },
];

// Existing 10 metrics: 7 directional + 3 neutral (matches MetricCalculator.php)
export const METRICS_META = [
    {
        key: 'coverage',
        title: 'Coverage %',
        category: 'directional',
        kind: 'values',
        unit: 'percent',
        lowerBetter: false,
        directionLabel: 'Higher is better',
        tooltip: 'Share of MRs opened in the rolling 30-day window that this person reviewed (approval or discussion). Higher is better.',
    },
    {
        key: 'time_to_review',
        title: 'Time to review',
        category: 'directional',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        directionLabel: 'Lower is better',
        tooltip: 'Time from MR creation until reviewer first activity (approval or discussion) over trailing 30d. Lower is better.',
    },
    {
        key: 'stale_count',
        title: 'Stale MRs',
        category: 'directional',
        kind: 'values',
        unit: 'count',
        lowerBetter: true,
        directionLabel: 'Lower is better',
        tooltip: 'Author\'s open MRs older than 60 days. Lower is better.',
    },
    {
        key: 'time_to_first_approve',
        title: 'Time to first approve',
        category: 'directional',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        directionLabel: 'Lower is better',
        tooltip: 'Time from MR creation until first approval, owned by first approver (trailing 30d). Lower is better.',
    },
    {
        key: 'time_to_merge',
        title: 'Time to merge',
        category: 'directional',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        directionLabel: 'Lower is better',
        tooltip: 'Time from MR creation until merge per author (trailing 30d). Lower is better.',
    },
    {
        key: 'first_response_time',
        title: 'First response time',
        category: 'directional',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        directionLabel: 'Lower is better',
        tooltip: 'Time from MR creation until reviewer\'s first discussion thread (trailing 30d). Lower is better.',
    },
    {
        key: 'merged_count',
        title: 'Merged MR count',
        category: 'directional',
        kind: 'values',
        unit: 'count',
        lowerBetter: false,
        directionLabel: 'Higher is better',
        tooltip: 'MRs authored by the person merged in the rolling 30-day window. Higher is better.',
    },
    {
        key: 'approvals_given',
        title: 'Approvals given',
        category: 'neutral',
        kind: 'values',
        unit: 'count',
        lowerBetter: null,
        directionLabel: 'Neutral workload',
        tooltip: 'Number of approvals given in the trailing 30-day window. Reflects team review distribution.',
    },
    {
        key: 'discussions_started',
        title: 'Discussions started',
        category: 'neutral',
        kind: 'values',
        unit: 'count',
        lowerBetter: null,
        directionLabel: 'Neutral depth',
        tooltip: 'Discussion threads started in the trailing 30-day window. Measures written review depth.',
    },
    {
        key: 'mr_size',
        title: 'MR size',
        category: 'neutral',
        kind: 'meanmedian',
        unit: 'lines',
        lowerBetter: null,
        directionLabel: 'Neutral size',
        tooltip: 'Sum of additions + deletions across current commits per author (trailing 30d). Smaller MRs are easier to review.',
    },
];

// Deterministic pseudo-random series generator for 14-point 30-day charts
function makeSeries(baseByUser, wobble, floor = 0, ceil = Infinity) {
    const labels = [
        'Nov 24', 'Nov 26', 'Nov 28', 'Nov 30', 'Dec 02', 'Dec 04', 'Dec 06',
        'Dec 08', 'Dec 10', 'Dec 12', 'Dec 14', 'Dec 16', 'Dec 18', 'Dec 22',
    ];
    const persons = {};
    for (const [uid, base] of Object.entries(baseByUser)) {
        const seed = Number(uid) * 31;
        const mean = [];
        const median = [];
        for (let i = 0; i < labels.length; i++) {
            const wave = Math.sin((i + seed) * 0.65) * wobble + Math.cos((i * 1.3 + seed) * 0.4) * (wobble * 0.45);
            const vMean = Math.min(ceil, Math.max(floor, base + wave));
            const vMed = Math.min(ceil, Math.max(floor, vMean * (0.82 + ((seed % 5) * 0.025))));
            mean.push(Math.round(vMean * 10) / 10);
            median.push(Math.round(vMed * 10) / 10);
        }
        persons[uid] = { buckets: labels, mean, median, values: mean };
    }
    return { labels, persons };
}

export const METRICS_DATA = {
    coverage:              makeSeries({ 1: 74, 2: 66, 3: 52, 4: 81, 5: 44 }, 6, 10, 100),
    time_to_review:        makeSeries({ 1: 11400, 2: 18900, 3: 26400, 4: 8200, 5: 31200 }, 2400, 1800),
    stale_count:           makeSeries({ 1: 0, 2: 1, 3: 2, 4: 0, 5: 1 }, 0.4, 0, 5),
    time_to_first_approve: makeSeries({ 1: 14800, 2: 22100, 3: 33400, 4: 10900, 5: 28500 }, 3100, 2400),
    time_to_merge:         makeSeries({ 1: 58200, 2: 89400, 3: 112000, 4: 44600, 5: 95800 }, 11000, 9000),
    first_response_time:   makeSeries({ 1: 7800, 2: 13200, 3: 19600, 4: 6100, 5: 22400 }, 1900, 1200),
    merged_count:          makeSeries({ 1: 14, 2: 11, 3: 9, 4: 12, 5: 7 }, 1.6, 1),
    approvals_given:       makeSeries({ 1: 23, 2: 19, 3: 14, 4: 26, 5: 11 }, 2.5, 2),
    discussions_started:   makeSeries({ 1: 31, 2: 18, 3: 22, 4: 38, 5: 12 }, 3.2, 1),
    mr_size:               makeSeries({ 1: 215, 2: 390, 3: 520, 4: 175, 5: 310 }, 48, 40),
};

// Detailed multi-commit diff payloads for the CR Viewer (production files + test files + coverage + inline discussions)
function createDiffPayload(mrId) {
    if (mrId === 401) {
        return {
            coverageStatus: { available: true, percent: 89.4, pipelineId: 98412, jobName: 'phpunit:coverage' },
            commits: [
                {
                    sha: 'a81f3c2',
                    title: 'feat(webhook): verify HMAC-SHA256 signature with constant-time compare',
                    authorId: 2,
                    committedAt: '2026-12-20T10:14:00Z',
                    additions: 46,
                    deletions: 9,
                    files: [
                        {
                            path: 'src/Billing/WebhookSignatureVerifier.php',
                            status: 'modified',
                            additions: 24,
                            deletions: 6,
                            hunks: [
                                {
                                    header: '@@ -18,14 +18,32 @@ final class WebhookSignatureVerifier',
                                    lines: [
                                        { type: 'ctx', oldNo: 18, newNo: 18, text: '    public function verify(string $payload, string $header, int $now): bool' },
                                        { type: 'ctx', oldNo: 19, newNo: 19, text: '    {' },
                                        { type: 'del', oldNo: 20, newNo: null, text: '        $expected = hash_hmac(\'sha256\', $payload, $this->secret);' },
                                        { type: 'del', oldNo: 21, newNo: null, text: '        return $expected === $header;' },
                                        { type: 'add', oldNo: null, newNo: 20, cov: 'covered', hits: 14, text: '        $parsed = $this->parseHeader($header);' },
                                        { type: 'add', oldNo: null, newNo: 21, cov: 'covered', hits: 14, text: '        if ($parsed === null) {' },
                                        { type: 'add', oldNo: null, newNo: 22, cov: 'covered', hits: 3,  text: '            return false;' },
                                        { type: 'add', oldNo: null, newNo: 23, cov: 'covered', hits: 11, text: '        }' },
                                        { type: 'add', oldNo: null, newNo: 24, cov: 'covered', hits: 11, text: '        if (abs($now - $parsed->timestamp) > self::MAX_SKEW_SECONDS) {' },
                                        { type: 'add', oldNo: null, newNo: 25, cov: 'uncovered', hits: 0, text: '            $this->logger->warning(\'Webhook timestamp outside replay window\');' },
                                        { type: 'add', oldNo: null, newNo: 26, cov: 'covered', hits: 2,  text: '            return false;' },
                                        { type: 'add', oldNo: null, newNo: 27, cov: 'covered', hits: 9,  text: '        }' },
                                        { type: 'add', oldNo: null, newNo: 28, cov: 'covered', hits: 9,  text: '        $signedPayload = $parsed->timestamp . \'.\' . $payload;' },
                                        { type: 'add', oldNo: null, newNo: 29, cov: 'covered', hits: 9,  text: '        $expected = hash_hmac(\'sha256\', $signedPayload, $this->secret);' },
                                        { type: 'add', oldNo: null, newNo: 30, cov: 'covered', hits: 9,  text: '        return hash_equals($expected, $parsed->signature);' },
                                        { type: 'ctx', oldNo: 22, newNo: 31, text: '    }' },
                                    ],
                                },
                            ],
                        },
                        {
                            path: 'src/Billing/WebhookController.php',
                            status: 'modified',
                            additions: 8,
                            deletions: 3,
                            hunks: [
                                {
                                    header: '@@ -41,9 +41,14 @@ final class WebhookController',
                                    lines: [
                                        { type: 'ctx', oldNo: 41, newNo: 41, text: '        $rawBody = $request->getContent();' },
                                        { type: 'del', oldNo: 42, newNo: null, text: '        if (!$this->verifier->verify($rawBody, $sig)) {' },
                                        { type: 'add', oldNo: null, newNo: 42, cov: 'covered', hits: 8, text: '        if (!$this->verifier->verify($rawBody, $sig, $this->clock->now())) {' },
                                        { type: 'add', oldNo: null, newNo: 43, cov: 'covered', hits: 2, text: '            return new JsonResponse([\'error\' => \'invalid_signature\'], 401);' },
                                        { type: 'ctx', oldNo: 44, newNo: 44, text: '        }' },
                                    ],
                                },
                            ],
                        },
                        {
                            path: 'tests/Unit/Billing/WebhookSignatureVerifierTest.php',
                            status: 'modified',
                            additions: 14,
                            deletions: 0,
                            hunks: [
                                {
                                    header: '@@ -30,4 +30,18 @@ final class WebhookSignatureVerifierTest',
                                    lines: [
                                        { type: 'add', oldNo: null, newNo: 31, text: '    public function testRejectsExpiredTimestamp(): void' },
                                        { type: 'add', oldNo: null, newNo: 32, text: '    {' },
                                        { type: 'add', oldNo: null, newNo: 33, text: '        $verifier = new WebhookSignatureVerifier(\'top-secret\');' },
                                        { type: 'add', oldNo: null, newNo: 34, text: '        $staleHeader = \'t=1700000000,v1=\' . hash_hmac(\'sha256\', \'1700000000.{}\', \'top-secret\');' },
                                        { type: 'add', oldNo: null, newNo: 35, text: '        self::assertFalse($verifier->verify(\'{}\', $staleHeader, 1700000900));' },
                                        { type: 'add', oldNo: null, newNo: 36, text: '    }' },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                {
                    sha: 'f4c90b1',
                    title: 'fix(webhook): support dual-secret rotation during key rollover',
                    authorId: 2,
                    committedAt: '2026-12-22T08:15:00Z',
                    additions: 34,
                    deletions: 6,
                    files: [
                        {
                            path: 'src/Billing/WebhookSignatureVerifier.php',
                            status: 'modified',
                            additions: 18,
                            deletions: 4,
                            hunks: [
                                {
                                    header: '@@ -26,8 +26,22 @@ final class WebhookSignatureVerifier',
                                    lines: [
                                        { type: 'ctx', oldNo: 27, newNo: 27, text: '        }' },
                                        { type: 'ctx', oldNo: 28, newNo: 28, text: '        $signedPayload = $parsed->timestamp . \'.\' . $payload;' },
                                        { type: 'del', oldNo: 29, newNo: null, text: '        $expected = hash_hmac(\'sha256\', $signedPayload, $this->secret);' },
                                        { type: 'del', oldNo: 30, newNo: null, text: '        return hash_equals($expected, $parsed->signature);' },
                                        { type: 'add', oldNo: null, newNo: 29, cov: 'covered', hits: 9, text: '        foreach ($this->activeSecrets as $candidateSecret) {' },
                                        { type: 'add', oldNo: null, newNo: 30, cov: 'covered', hits: 11, text: '            $expected = hash_hmac(\'sha256\', $signedPayload, $candidateSecret);' },
                                        { type: 'add', oldNo: null, newNo: 31, cov: 'covered', hits: 11, text: '            if (hash_equals($expected, $parsed->signature)) {' },
                                        { type: 'add', oldNo: null, newNo: 32, cov: 'covered', hits: 7, text: '                return true;' },
                                        { type: 'add', oldNo: null, newNo: 33, cov: 'covered', hits: 4, text: '            }' },
                                        { type: 'add', oldNo: null, newNo: 34, cov: 'covered', hits: 4, text: '        }' },
                                        { type: 'add', oldNo: null, newNo: 35, cov: 'uncovered', hits: 0, text: '        $this->metrics->increment(\'webhook.signature_mismatch\');' },
                                        { type: 'add', oldNo: null, newNo: 36, cov: 'covered', hits: 2, text: '        return false;' },
                                        { type: 'ctx', oldNo: 31, newNo: 37, text: '    }' },
                                    ],
                                },
                            ],
                        },
                        {
                            path: 'tests/Unit/Billing/WebhookSignatureVerifierTest.php',
                            status: 'modified',
                            additions: 16,
                            deletions: 2,
                            hunks: [
                                {
                                    header: '@@ -35,4 +35,18 @@ final class WebhookSignatureVerifierTest',
                                    lines: [
                                        { type: 'add', oldNo: null, newNo: 38, text: '    public function testAcceptsSecondarySecretDuringRotation(): void' },
                                        { type: 'add', oldNo: null, newNo: 39, text: '    {' },
                                        { type: 'add', oldNo: null, newNo: 40, text: '        $verifier = new WebhookSignatureVerifier([\'new-key\', \'prev-key\']);' },
                                        { type: 'add', oldNo: null, newNo: 41, text: '        $hdr = \'t=1700000100,v1=\' . hash_hmac(\'sha256\', \'1700000100.{}\', \'prev-key\');' },
                                        { type: 'add', oldNo: null, newNo: 42, text: '        self::assertTrue($verifier->verify(\'{}\', $hdr, 1700000120));' },
                                        { type: 'add', oldNo: null, newNo: 43, text: '    }' },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
            discussions: [
                {
                    id: 'd-401-1',
                    commitSha: 'a81f3c2',
                    filePath: 'src/Billing/WebhookSignatureVerifier.php',
                    lineNo: 29,
                    resolved: false,
                    notes: [
                        {
                            id: 'n-1',
                            authorId: 1,
                            createdAt: '2026-12-21T14:20:00Z',
                            body: 'Can we support rotating secrets without downtime? If we only accept one `$this->secret`, rollover will drop in-flight webhooks.',
                        },
                        {
                            id: 'n-2',
                            authorId: 2,
                            createdAt: '2026-12-22T08:18:00Z',
                            body: 'Good catch! Added `activeSecrets` list in commit `f4c90b1` + a rotation unit test.',
                        },
                    ],
                },
            ],
        };
    }

    // Generic rich multi-commit payload for all other MRs so clicking ANY MR gives a great CR experience
    const commit1Sha = `c${mrId}a1b`;
    const commit2Sha = `d${mrId}9e4`;
    const missingCov = mrId === 405 || mrId === 406;
    return {
        coverageStatus: missingCov
            ? { available: false, reason: mrId === 405 ? 'Latest pipeline (#98431) is still running — coverage artifact not yet uploaded.' : 'No Cobertura XML artifact was found in the latest pipeline jobs.' }
            : { available: true, percent: 84.2, pipelineId: 98400 + mrId, jobName: 'ci:coverage-cobertura' },
        commits: [
            {
                sha: commit1Sha,
                title: `feat: implement core handler and domain guards for #${mrId}`,
                authorId: (mrId % 5) + 1,
                committedAt: '2026-12-21T09:10:00Z',
                additions: 52,
                deletions: 14,
                files: [
                    {
                        path: `src/Service/Handler${mrId}.php`,
                        status: 'modified',
                        additions: 30,
                        deletions: 10,
                        hunks: [
                            {
                                header: '@@ -12,11 +12,25 @@ final class Handler',
                                lines: [
                                    { type: 'ctx', oldNo: 12, newNo: 12, text: '    public function execute(Command $cmd): Result' },
                                    { type: 'ctx', oldNo: 13, newNo: 13, text: '    {' },
                                    { type: 'del', oldNo: 14, newNo: null, text: '        $batch = $this->repo->findAll();' },
                                    { type: 'add', oldNo: null, newNo: 14, cov: 'covered', hits: 12, text: '        $batch = $this->repo->findPendingBatch($cmd->limit, $cmd->cursor);' },
                                    { type: 'add', oldNo: null, newNo: 15, cov: 'covered', hits: 12, text: '        if ($batch->isEmpty()) {' },
                                    { type: 'add', oldNo: null, newNo: 16, cov: 'covered', hits: 3,  text: '            return Result::empty();' },
                                    { type: 'add', oldNo: null, newNo: 17, cov: 'covered', hits: 9,  text: '        }' },
                                    { type: 'add', oldNo: null, newNo: 18, cov: 'covered', hits: 9,  text: '        $processed = $this->processor->apply($batch, $cmd->idempotencyKey);' },
                                    { type: 'add', oldNo: null, newNo: 19, cov: 'uncovered', hits: 0, text: '        if ($processed->hasPartialFailures()) {' },
                                    { type: 'add', oldNo: null, newNo: 20, cov: 'uncovered', hits: 0, text: '            $this->audit->recordPartialFailure($cmd->id, $processed->errors());' },
                                    { type: 'add', oldNo: null, newNo: 21, cov: 'covered', hits: 9,  text: '        }' },
                                    { type: 'add', oldNo: null, newNo: 22, cov: 'covered', hits: 9,  text: '        return Result::ok($processed->count());' },
                                    { type: 'ctx', oldNo: 16, newNo: 23, text: '    }' },
                                ],
                            },
                        ],
                    },
                    {
                        path: `src/Http/Transformer${mrId}.ts`,
                        status: 'modified',
                        additions: 10,
                        deletions: 4,
                        hunks: [
                            {
                                header: '@@ -4,7 +4,13 @@ export function serializeResponse',
                                lines: [
                                    { type: 'ctx', oldNo: 4, newNo: 4, text: 'export function serializeResponse(payload: RawPayload): ApiDto {' },
                                    { type: 'del', oldNo: 5, newNo: null, text: '  return { items: payload.rows, total: payload.rows.length };' },
                                    { type: 'add', oldNo: null, newNo: 5, cov: 'covered', hits: 6, text: '  const normalized = payload.rows.filter((r) => !r.archived);' },
                                    { type: 'add', oldNo: null, newNo: 6, cov: 'covered', hits: 6, text: '  return { items: normalized, total: normalized.length, nextCursor: payload.cursor ?? null };' },
                                    { type: 'ctx', oldNo: 6, newNo: 7, text: '}' },
                                ],
                            },
                        ],
                    },
                    {
                        path: `tests/Service/Handler${mrId}Test.php`,
                        status: 'added',
                        additions: 12,
                        deletions: 0,
                        hunks: [
                            {
                                header: '@@ -0,0 +1,12 @@',
                                lines: [
                                    { type: 'add', oldNo: null, newNo: 1, text: 'final class HandlerTest extends TestCase {' },
                                    { type: 'add', oldNo: null, newNo: 2, text: '    public function testSkipsEmptyBatchWithoutSideEffects(): void {' },
                                    { type: 'add', oldNo: null, newNo: 3, text: '        $result = $this->handler->execute(new Command(limit: 50));' },
                                    { type: 'add', oldNo: null, newNo: 4, text: '        self::assertTrue($result->isEmpty());' },
                                    { type: 'add', oldNo: null, newNo: 5, text: '    }' },
                                    { type: 'add', oldNo: null, newNo: 6, text: '}' },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                sha: commit2Sha,
                title: `chore: add spec coverage and tighten timeout bounds (#${mrId})`,
                authorId: (mrId % 5) + 1,
                committedAt: '2026-12-22T07:45:00Z',
                additions: 19,
                deletions: 3,
                files: [
                    {
                        path: `src/Service/Handler${mrId}.php`,
                        status: 'modified',
                        additions: 7,
                        deletions: 3,
                        hunks: [
                            {
                                header: '@@ -20,6 +20,10 @@ final class Handler',
                                lines: [
                                    { type: 'ctx', oldNo: 20, newNo: 20, text: '            $this->audit->recordPartialFailure($cmd->id, $processed->errors());' },
                                    { type: 'add', oldNo: null, newNo: 21, cov: 'covered', hits: 4, text: '            $this->notifier->warn($cmd->id, count($processed->errors()));' },
                                    { type: 'ctx', oldNo: 22, newNo: 22, text: '        return Result::ok($processed->count());' },
                                ],
                            },
                        ],
                    },
                    {
                        path: `src/Http/Transformer${mrId}.spec.ts`,
                        status: 'added',
                        additions: 12,
                        deletions: 0,
                        hunks: [
                            {
                                header: '@@ -0,0 +1,12 @@',
                                lines: [
                                    { type: 'add', oldNo: null, newNo: 1, text: 'describe(\'serializeResponse\', () => {' },
                                    { type: 'add', oldNo: null, newNo: 2, text: '  it(\'filters archived rows and forwards cursor\', () => {' },
                                    { type: 'add', oldNo: null, newNo: 3, text: '    const dto = serializeResponse({ rows: [{ id: 1, archived: true }, { id: 2, archived: false }], cursor: \'abc\' });' },
                                    { type: 'add', oldNo: null, newNo: 4, text: '    expect(dto).toEqual({ items: [{ id: 2, archived: false }], total: 1, nextCursor: \'abc\' });' },
                                    { type: 'add', oldNo: null, newNo: 5, text: '  });' },
                                    { type: 'add', oldNo: null, newNo: 6, text: '});' },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
        discussions: mrId === 404 || mrId === 408
            ? [
                {
                    id: `d-${mrId}-1`,
                    commitSha: commit1Sha,
                    filePath: `src/Service/Handler${mrId}.php`,
                    lineNo: 19,
                    resolved: false,
                    notes: [
                        {
                            id: `n-${mrId}-1`,
                            authorId: 1,
                            createdAt: '2026-12-21T16:10:00Z',
                            body: mrId === 408
                                ? 'Minor nit: could we add a follow-up test for the partial-failure audit log? Non-blocking — approving so this can ship today.'
                                : 'Please guard `hasPartialFailures()` with a unit test and avoid swallowing the underlying exception trace.',
                        },
                    ],
                },
            ]
            : [],
    };
}

export function createInitialMrs() {
    // Active reviewer default is Elena Novak (user id = 1).
    // The dataset intentionally covers every Kanban column & edge case for Elena (id=1):
    //  - Returned after changes (pinned top of Needs my review): MR 401, MR 402
    //  - New / untouched in Needs my review: MR 403, MR 405, MR 406 (draft), MR 410 (stale)
    //  - Rejected (waiting for fixes): MR 404, MR 407
    //  - Approved (Standup): MR 408 (approved WITH an open discussion -> proves approval precedence!),
    //                        MR 409 (approved AND already merged -> proves standup retention until Clear approved!)
    //  - Authored by Elena: MR 411
    const base = [
        {
            id: 401,
            iid: 401,
            projectId: 12,
            jira_ticket: 'PAY-842',
            title: 'PAY-842 - Verify webhook HMAC signatures & support dual-secret rollover',
            description: '## Summary\n\nReplaces naive string equality with `hash_equals` + replay timestamp window.\n\n- Enforces 5-minute replay window\n- Supports dual active secrets during rotation\n- Adds unit tests for stale and rolled-over signatures\n\n> Follow-up from security audit item **SEC-19**.',
            authorId: 2,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 175200,
            time_to_first_approval_seconds: null,
            commit_count: 2,
            additions: 80,
            deletions: 15,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [],
            needs_rebase: false,
            unresolved_discussions: 1,
            approved: false,
            ready: false,
            labels: ['security', 'billing'],
            headSha: 'f4c90b1',
            // Reviewer-specific state map (keyed by reviewer userId)
            reviewerSignals: {
                1: { requestedChangesAt: '2026-12-21T14:20:00Z', unresolvedDiscussionAt: '2026-12-21T14:20:00Z', shaAtReview: 'a81f3c2', newCommitsSince: 1, latestCommitAt: '2026-12-22T08:15:00Z' },
            },
        },
        {
            id: 402,
            iid: 402,
            projectId: 10,
            jira_ticket: 'CORE-1190',
            title: 'CORE-1190 - Stream large CSV exports in 500-row cursor chunks',
            description: 'Prevents PHP OOM on exports > 50k rows by streaming cursors directly to `php://output` with backpressure.',
            authorId: 3,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 268400,
            time_to_first_approval_seconds: 91200,
            commit_count: 3,
            additions: 194,
            deletions: 62,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [{ id: 4, approved_at: '2026-12-20T15:00:00Z' }],
            needs_rebase: false,
            unresolved_discussions: 0,
            approved: false,
            ready: false,
            labels: ['performance', 'backend'],
            headSha: 'd4029e4',
            reviewerSignals: {
                1: { requestedChangesAt: '2026-12-21T11:05:00Z', unresolvedDiscussionAt: null, shaAtReview: 'c402a1b', newCommitsSince: 2, latestCommitAt: '2026-12-22T07:45:00Z' },
            },
        },
        {
            id: 403,
            iid: 403,
            projectId: 11,
            jira_ticket: 'WEB-514',
            title: 'WEB-514 - Add keyboard focus trap and Escape handling to filter drawer',
            description: 'Improves accessibility for keyboard-only users and prevents background scroll bleed on laptop touchscreens.',
            authorId: 4,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 42900,
            time_to_first_approval_seconds: 28800,
            commit_count: 2,
            additions: 112,
            deletions: 28,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [{ id: 2, approved_at: '2026-12-22T06:20:00Z' }],
            needs_rebase: false,
            unresolved_discussions: 0,
            approved: false,
            ready: false,
            labels: ['frontend', 'a11y'],
            headSha: 'd4039e4',
            reviewerSignals: {},
        },
        {
            id: 405,
            iid: 405,
            projectId: 13,
            jira_ticket: 'SRCH-308',
            title: 'SRCH-308 - Boost exact SKU matches above fuzzy trigram candidates',
            description: 'Re-weights Elasticsearch `should` clauses so exact SKU hits always rank #1 without hurting typo tolerance.',
            authorId: 5,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 19400,
            time_to_first_approval_seconds: null,
            commit_count: 2,
            additions: 64,
            deletions: 19,
            pipeline: { status: 'running', indicator: 'spinner', tint: 'warn' },
            approvers: [],
            needs_rebase: false,
            unresolved_discussions: 0,
            approved: false,
            ready: false,
            labels: ['search'],
            headSha: 'd4059e4',
            reviewerSignals: {},
        },
        {
            id: 406,
            iid: 406,
            projectId: 11,
            jira_ticket: 'WEB-522',
            title: 'Draft: WEB-522 - Prototype inline diff comment composer',
            description: 'Work in progress — testing keyboard navigation and markdown preview.',
            authorId: 3,
            state: 'opened',
            draft: true,
            stale: false,
            age_seconds: 11200,
            time_to_first_approval_seconds: null,
            commit_count: 2,
            additions: 145,
            deletions: 12,
            pipeline: { status: 'failed', indicator: 'fail', tint: null },
            approvers: [],
            needs_rebase: false,
            unresolved_discussions: 0,
            approved: false,
            ready: false,
            labels: ['frontend', 'wip'],
            headSha: 'd4069e4',
            reviewerSignals: {},
        },
        {
            id: 404,
            iid: 404,
            projectId: 10,
            jira_ticket: 'CORE-1174',
            title: 'CORE-1174 - Retry deadlocked PostgreSQL transactions with jitter',
            description: 'Wraps write repositories in a 3-attempt retry loop on SQLSTATE `40P01` with exponential backoff.',
            authorId: 5,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 312000,
            time_to_first_approval_seconds: null,
            commit_count: 2,
            additions: 138,
            deletions: 31,
            pipeline: { status: 'failed', indicator: 'fail', tint: null },
            approvers: [],
            needs_rebase: true,
            unresolved_discussions: 1,
            approved: false,
            ready: false,
            labels: ['database', 'reliability'],
            headSha: 'd4049e4',
            reviewerSignals: {
                1: { requestedChangesAt: '2026-12-21T16:10:00Z', unresolvedDiscussionAt: '2026-12-21T16:10:00Z', shaAtReview: 'd4049e4', newCommitsSince: 0, latestCommitAt: '2026-12-21T09:10:00Z' },
            },
        },
        {
            id: 407,
            iid: 407,
            projectId: 12,
            jira_ticket: 'PAY-819',
            title: 'PAY-819 - Emit prorated credit-note PDF line items on mid-cycle downgrade',
            description: 'Splits invoice line items when seat count drops mid-billing period.',
            authorId: 3,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 401000,
            time_to_first_approval_seconds: null,
            commit_count: 2,
            additions: 221,
            deletions: 48,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [],
            needs_rebase: false,
            unresolved_discussions: 1,
            approved: false,
            ready: false,
            labels: ['billing'],
            headSha: 'd4079e4',
            reviewerSignals: {
                1: { requestedChangesAt: null, unresolvedDiscussionAt: '2026-12-21T18:40:00Z', shaAtReview: 'd4079e4', newCommitsSince: 0, latestCommitAt: '2026-12-21T09:10:00Z' },
            },
        },
        {
            id: 408,
            iid: 408,
            projectId: 10,
            jira_ticket: 'CORE-1182',
            title: 'CORE-1182 - Cache Mercure presence counts for 5s under burst traffic',
            description: 'Reduces hub subscription API pressure while keeping online count fresh.\n\nNote: has 1 non-blocking open discussion thread, yet stays in **Approved** because approval takes precedence.',
            authorId: 2,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 128000,
            time_to_first_approval_seconds: 32400,
            commit_count: 2,
            additions: 54,
            deletions: 11,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [
                { id: 1, approved_at: '2026-12-21T16:15:00Z' },
                { id: 4, approved_at: '2026-12-21T17:02:00Z' },
            ],
            needs_rebase: false,
            unresolved_discussions: 1,
            approved: true,
            ready: false,
            labels: ['mercure', 'perf'],
            headSha: 'd4089e4',
            reviewerSignals: {
                // Elena started a nit discussion AND approved -> Approval wins!
                1: { requestedChangesAt: null, unresolvedDiscussionAt: '2026-12-21T16:10:00Z', shaAtReview: 'd4089e4', newCommitsSince: 0, latestCommitAt: '2026-12-21T09:10:00Z' },
            },
        },
        {
            id: 409,
            iid: 409,
            projectId: 13,
            jira_ticket: 'SRCH-295',
            title: 'SRCH-295 - Deduplicate synonyms dictionary before index warm-up',
            description: 'Already merged this morning — stays in Approved (Standup) until you click **Clear approved**.',
            authorId: 4,
            state: 'merged',
            draft: false,
            stale: false,
            age_seconds: 76400,
            time_to_first_approval_seconds: 14400,
            commit_count: 2,
            additions: 41,
            deletions: 17,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [
                { id: 1, approved_at: '2026-12-21T19:10:00Z' },
                { id: 2, approved_at: '2026-12-22T07:50:00Z' },
            ],
            needs_rebase: false,
            unresolved_discussions: 0,
            approved: true,
            ready: true,
            labels: ['search', 'cleanup'],
            headSha: 'd4099e4',
            reviewerSignals: {},
        },
        {
            id: 410,
            iid: 410,
            projectId: 12,
            jira_ticket: 'PAY-610',
            title: 'PAY-610 - Legacy XML invoice adapter deprecation prep',
            description: 'Waiting on finance sign-off from external partner before removing v1 XML export.',
            authorId: 5,
            state: 'opened',
            draft: false,
            stale: true,
            age_seconds: 5616000,
            time_to_first_approval_seconds: null,
            commit_count: 2,
            additions: 410,
            deletions: 290,
            pipeline: { status: 'skipped', indicator: 'neutral', tint: null },
            approvers: [],
            needs_rebase: true,
            unresolved_discussions: 0,
            approved: false,
            ready: false,
            labels: ['legacy'],
            headSha: 'd4109e4',
            reviewerSignals: {},
        },
        {
            id: 411,
            iid: 411,
            projectId: 10,
            jira_ticket: 'CORE-1201',
            title: 'CORE-1201 - Add PostgreSQL advisory lock around bare Git mirror fetches',
            description: 'Serializes concurrent `git fetch --prune` calls per project so CR Viewer opens never race nightly syncs.',
            authorId: 1,
            state: 'opened',
            draft: false,
            stale: false,
            age_seconds: 28400,
            time_to_first_approval_seconds: 18200,
            commit_count: 2,
            additions: 118,
            deletions: 24,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [{ id: 4, approved_at: '2026-12-22T08:40:00Z' }],
            needs_rebase: false,
            unresolved_discussions: 0,
            approved: false,
            ready: false,
            labels: ['infra', 'git-mirrors'],
            headSha: 'd4119e4',
            reviewerSignals: {},
        },
    ];

    return base.map((mr) => ({
        ...mr,
        diff: createDiffPayload(mr.id),
    }));
}

export function getUserById(id) {
    return TEAM_USERS.find((u) => u.id === Number(id)) || TEAM_USERS[0];
}

export function getProjectById(id) {
    return PROJECTS[id] || PROJECTS[10];
}

export function formatDuration(seconds) {
    if (seconds == null) return '—';
    const s = Math.max(0, Math.round(seconds));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${String(h).padStart(2, '0')}h`;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${m}m`;
}

export function formatAgeClock(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return `${d}d ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function formatMetricVal(unit, value) {
    if (value == null) return '—';
    if (unit === 'percent') return `${Number(value.toFixed(1))}%`;
    if (unit === 'seconds') return formatDuration(value);
    if (unit === 'lines') return `${Math.round(value)} loc`;
    return String(Math.round(value));
}

export function stripJiraPrefix(title, jira) {
    if (!jira) return title;
    const escaped = jira.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return title.replace(new RegExp(`^(Draft:\\s*)?${escaped}\\s*[-:]?\\s*`, 'i'), '$1');
}

export function isTestFilePath(path, patterns) {
    const list = patterns && patterns.length ? patterns : ['tests/', '*Test.*', '*.spec.*', '*.test.*'];
    return list.some((pat) => {
        const clean = pat.trim();
        if (!clean) return false;
        if (clean.endsWith('/')) {
            return path.startsWith(clean) || path.includes('/' + clean);
        }
        const reStr = '^' + clean
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.') + '$';
        const base = path.split('/').pop() || path;
        return new RegExp(reStr, 'i').test(base) || new RegExp(reStr, 'i').test(path);
    });
}
