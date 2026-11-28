import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
	normalizeSiteOrigin,
	parseFrontmatter,
	sanitizeTags,
	cleanMarkdownBody,
	buildArticleFromMarkdown,
	buildBlueskyPost,
	buildMastodonStatus,
	syndicateToDevto,
	syndicateToBluesky,
	syndicateToMastodon,
	syndicateArticle,
} from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'posse-syndicate.mjs');

describe('frontmatter & markdown cleaning', () => {
	it('parses inline and multiline YAML tags, normalizes site origin, and absolutizes relative links', () => {
		assert.throws(() => normalizeSiteOrigin(''), /required/i);
		assert.equal(normalizeSiteOrigin('https://example.com/'), 'https://example.com');

		const md = `---
title: "Shipping Zero-Dep Tools"
description: 'Small focused utilities'
pubDate: 2026-01-10
tags:
  - "Node.js"
  - "IndieWeb"
  - "node-js"
  - "POSSE"
  - "CLI"
---
import Chart from '../components/Chart.astro';
{/* hidden comment */}

Read the [architecture guide](/blog/architecture/) and inspect ![Diagram](images/arch.png).

<img src="/assets/hero.jpg" alt="Hero" />

\`\`\`carousel
![Slide 1](/img/1.png)
<!-- slide -->
![Slide 2](/img/2.png)
\`\`\`

\`\`\`js
// Code block links must not be rewritten: [local](/keep-me)
const x = "/keep-me";
\`\`\`
`;

		const parsed = parseFrontmatter(md);
		assert.equal(parsed.title, 'Shipping Zero-Dep Tools');
		assert.equal(parsed.description, 'Small focused utilities');
		assert.equal(parsed.pubDate, '2026-01-10');
		assert.deepEqual(parsed.tags, ['Node.js', 'IndieWeb', 'node-js', 'POSSE', 'CLI']);

		const devtoTags = sanitizeTags(parsed.tags, { max: 4, lowercase: true, alphanumericOnly: true });
		assert.deepEqual(devtoTags, ['nodejs', 'indieweb', 'posse', 'cli']);

		const article = buildArticleFromMarkdown(md, {
			siteOrigin: 'https://example.com/',
			urlPrefix: '/posts',
			slug: 'shipping-zero-dep-tools',
		});

		assert.equal(article.canonicalUrl, 'https://example.com/posts/shipping-zero-dep-tools/');
		assert.equal(article.ogImageUrl, 'https://example.com/og/posts/shipping-zero-dep-tools.jpg');

		const cleaned = cleanMarkdownBody(parsed.body, 'https://example.com');
		assert.ok(!cleaned.includes('import Chart'));
		assert.ok(!cleaned.includes('hidden comment'));
		assert.ok(cleaned.includes('[architecture guide](https://example.com/blog/architecture/)'));
		assert.ok(cleaned.includes('![Diagram](https://example.com/images/arch.png)'));
		assert.ok(cleaned.includes('src="https://example.com/assets/hero.jpg"'));
		assert.ok(cleaned.includes('![Slide 1](https://example.com/img/1.png)\n*Slide 1*'));
		assert.ok(cleaned.includes('[local](/keep-me)'));
	});
});

describe('Bluesky AT Protocol facets & syndication', () => {
	it('computes exact UTF-8 byte offsets when text contains multi-byte punctuation and emojis', () => {
		const article = buildArticleFromMarkdown(
			`---
title: "Zero-Dependency POSSE — Ship Faster 🚀"
description: "Publish once — syndicate everywhere 🚀✨"
pubDate: 2026-01-01
tags: [POSSE, IndieWeb, ATProto]
---
Body text.
`,
			{
				siteOrigin: 'https://example.com',
				slug: 'zero-dep-posse',
			},
		);

		const { text, facets } = buildBlueskyPost(article);
		const utf8 = Buffer.from(text, 'utf8');

		const linkFacet = facets.find((f) => f.features[0].$type === 'app.bsky.richtext.facet#link');
		assert.ok(linkFacet, 'expected link facet');
		assert.equal(
			utf8.subarray(linkFacet.index.byteStart, linkFacet.index.byteEnd).toString('utf8'),
			'https://example.com/blog/zero-dep-posse/',
		);
		// Multi-byte characters before URL must shift byteStart beyond UTF-16 index
		assert.ok(linkFacet.index.byteStart > text.indexOf(article.canonicalUrl));

		for (const tag of ['POSSE', 'IndieWeb', 'ATProto']) {
			const tagFacet = facets.find(
				(f) => f.features[0].$type === 'app.bsky.richtext.facet#tag' && f.features[0].tag === tag,
			);
			assert.ok(tagFacet, `expected tag facet for #${tag}`);
			assert.equal(utf8.subarray(tagFacet.index.byteStart, tagFacet.index.byteEnd).toString('utf8'), `#${tag}`);
		}
	});

	it('skips duplicate URLs from getAuthorFeed and creates record when absent', async () => {
		const article = buildArticleFromMarkdown(
			`---
title: "Test Post"
description: "Short summary"
pubDate: 2026-01-01
tags: [Testing]
---
Hello world.
`,
			{
				siteOrigin: 'https://example.com',
				slug: 'test-post',
			},
		);

		const duplicateFetch = async (url) => {
			if (url.endsWith('/com.atproto.server.createSession')) {
				return new Response(JSON.stringify({ did: 'did:plc:abc', accessJwt: 'jwt', handle: 'alice.bsky.social' }), {
					status: 200,
				});
			}
			if (url.includes('/app.bsky.feed.getAuthorFeed')) {
				return new Response(
					JSON.stringify({
						feed: [{ post: { embed: { external: { uri: 'https://example.com/blog/test-post' } } } }],
					}),
					{ status: 200 },
				);
			}
			throw new Error(`Unexpected fetch URL: ${url}`);
		};

		const skipped = await syndicateToBluesky(article, {
			handle: 'alice.bsky.social',
			appPassword: 'xxxx-xxxx-xxxx-xxxx',
			fetchImpl: duplicateFetch,
		});
		assert.equal(skipped.status, 'skipped');
		assert.equal(skipped.reason, 'already-exists');

		const calls = [];
		const createFetch = async (url, init) => {
			calls.push({ url, method: init?.method || 'GET', body: init?.body });
			if (url.endsWith('/com.atproto.server.createSession')) {
				return new Response(JSON.stringify({ did: 'did:plc:abc', accessJwt: 'jwt', handle: 'alice.bsky.social' }), {
					status: 200,
				});
			}
			if (url.includes('/app.bsky.feed.getAuthorFeed')) {
				return new Response(JSON.stringify({ feed: [] }), { status: 200 });
			}
			if (url.endsWith('/com.atproto.repo.createRecord')) {
				return new Response(
					JSON.stringify({ uri: 'at://did:plc:abc/app.bsky.feed.post/3kxyz', cid: 'bafy123' }),
					{ status: 200 },
				);
			}
			return new Response('not found', { status: 404 });
		};

		const created = await syndicateToBluesky(article, {
			handle: 'alice.bsky.social',
			appPassword: 'xxxx-xxxx-xxxx-xxxx',
			fetchOgImage: false,
			fetchImpl: createFetch,
		});
		assert.equal(created.status, 'created');
		assert.equal(created.url, 'https://bsky.app/profile/alice.bsky.social/post/3kxyz');
		assert.ok(calls.some((c) => c.url.endsWith('/com.atproto.repo.createRecord')));
	});
});

describe('DEV.to syndication', () => {
	const article = buildArticleFromMarkdown(
		`---
title: "DEV.to Idempotency"
description: "Canonical URL matching"
pubDate: 2026-11-25
tags: [devops, astro]
---
Check [my notes](/blog/notes/).
`,
		{
			siteOrigin: 'https://example.com',
			slug: 'devto-idempotency',
		},
	);

	it('enforces minAgeDays quarantine unless forced or dry-run', async () => {
		const now = new Date('2026-11-28T00:00:00Z').getTime();
		const skipped = await syndicateToDevto(article, {
			apiKey: 'devto-secret',
			minAgeDays: 7,
			now,
			fetchImpl: async () => {
				throw new Error('Should not call fetch during quarantine');
			},
		});
		assert.equal(skipped.status, 'skipped');
		assert.equal(skipped.reason, 'min-age-quarantine');

		const dry = await syndicateToDevto(article, {
			minAgeDays: 0,
			dryRun: true,
		});
		assert.equal(dry.status, 'dry-run');
		assert.equal(dry.payload.article.canonical_url, 'https://example.com/blog/devto-idempotency/');
		assert.ok(dry.payload.article.body_markdown.includes('https://example.com/blog/notes/'));
	});

	it('performs PUT update, --skip-existing skip, and POST create idempotently', async () => {
		const requests = [];
		const makeFetch = (existingList) => async (url, init) => {
			requests.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
			if (url.includes('/articles/me/all')) {
				return new Response(JSON.stringify(existingList), { status: 200 });
			}
			if (init?.method === 'PUT') {
				return new Response(
					JSON.stringify({ id: 99, url: 'https://dev.to/user/post-99', canonical_url: article.canonicalUrl }),
					{ status: 200 },
				);
			}
			if (init?.method === 'POST') {
				return new Response(
					JSON.stringify({ id: 100, url: 'https://dev.to/user/post-100', canonical_url: article.canonicalUrl }),
					{ status: 201 },
				);
			}
			throw new Error(`Unexpected URL ${url}`);
		};

		const existing = [{ id: 99, title: 'Old Title', canonical_url: 'https://example.com/blog/devto-idempotency' }];

		const skipped = await syndicateToDevto(article, {
			apiKey: 'key',
			minAgeDays: 0,
			skipExisting: true,
			fetchImpl: makeFetch(existing),
		});
		assert.equal(skipped.status, 'skipped');
		assert.equal(skipped.reason, 'already-exists');

		const updated = await syndicateToDevto(article, {
			apiKey: 'key',
			minAgeDays: 0,
			fetchImpl: makeFetch(existing),
		});
		assert.equal(updated.status, 'updated');
		assert.equal(updated.id, 99);
		assert.equal(requests.at(-1).method, 'PUT');

		const created = await syndicateToDevto(article, {
			apiKey: 'key',
			minAgeDays: 0,
			fetchImpl: makeFetch([]),
		});
		assert.equal(created.status, 'created');
		assert.equal(created.id, 100);
		assert.equal(requests.at(-1).method, 'POST');
	});
});

describe('Mastodon syndication', () => {
	it('enforces 500-char limit and skips duplicate canonical URLs', async () => {
		const longDesc = 'A'.repeat(600);
		const article = buildArticleFromMarkdown(
			`---
title: "Mastodon Limit Check"
description: "${longDesc}"
pubDate: 2026-01-01
tags: [Mastodon, Fediverse, POSSE]
---
Body
`,
			{
				siteOrigin: 'https://example.com',
				slug: 'mastodon-limit-check',
			},
		);

		const { statusText } = buildMastodonStatus(article);
		assert.ok(statusText.length <= 500, `Expected <= 500 chars, got ${statusText.length}`);
		assert.ok(statusText.includes('https://example.com/blog/mastodon-limit-check/'));
		assert.ok(statusText.includes('#Mastodon'));

		const dupFetch = async (url) => {
			if (url.endsWith('/api/v1/accounts/verify_credentials')) {
				return new Response(JSON.stringify({ id: '42', username: 'tester' }), { status: 200 });
			}
			if (url.includes('/api/v1/accounts/42/statuses')) {
				return new Response(
					JSON.stringify([
						{ content: '<p>Check out <a href="https://example.com/blog/mastodon-limit-check/">post</a></p>' },
					]),
					{ status: 200 },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const skipped = await syndicateToMastodon(article, {
			accessToken: 'masto-token',
			fetchImpl: dupFetch,
		});
		assert.equal(skipped.status, 'skipped');
		assert.equal(skipped.reason, 'already-exists');
	});

	it('skips platforms with missing credentials when targeting all in non-strict mode', async () => {
		const article = buildArticleFromMarkdown(
			`---
title: "Unified Dispatch"
description: "Multi-target"
pubDate: 2026-01-01
tags: [POSSE]
---
Body
`,
			{
				siteOrigin: 'https://example.com',
				slug: 'unified-dispatch',
			},
		);

		const summary = await syndicateArticle(article, {
			target: 'all',
			minAgeDays: 0,
			devtoApiKey: 'dev-key',
			fetchImpl: async (url, init) => {
				if (url.includes('/articles/me/all')) return new Response(JSON.stringify([]), { status: 200 });
				if (url.endsWith('/articles') && init?.method === 'POST') {
					return new Response(JSON.stringify({ id: 1, url: 'https://dev.to/a/1' }), { status: 201 });
				}
				throw new Error(`Unexpected fetch ${url}`);
			},
		});

		assert.deepEqual(
			summary.results.map((r) => [r.platform, r.status]),
			[
				['devto', 'created'],
				['bluesky', 'skipped'],
				['mastodon', 'skipped'],
			],
		);
		assert.equal(summary.results[1].reason, 'missing-credentials');
		assert.equal(summary.results[2].reason, 'missing-credentials');
	});
});

describe('posse-syndicate CLI', () => {
	it('prints --help and --version and fails clearly when --site is omitted', () => {
		const helpRes = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
		assert.equal(helpRes.status, 0);
		assert.ok(helpRes.stdout.includes('posse-syndicate'));
		assert.ok(helpRes.stdout.includes('--site'));

		const verRes = spawnSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' });
		assert.equal(verRes.status, 0);
		assert.equal(verRes.stdout.trim(), '1.0.0');

		const noSiteRes = spawnSync(process.execPath, [cliPath, '--dry-run'], {
			encoding: 'utf8',
			env: { ...process.env, POSSE_SITE_URL: '' },
		});
		assert.equal(noSiteRes.status, 1);
		assert.ok(noSiteRes.stderr.includes('POSSE_SITE_URL'));
	});

	it('runs --dry-run cleanly against a temporary markdown fixture', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'posse-syndicate-test-'));
		const mdPath = path.join(tmpDir, '2026-01-15-hello-posse.md');
		fs.writeFileSync(
			mdPath,
			`---
title: "Hello POSSE"
description: "Testing CLI dry-run"
pubDate: 2026-01-15
tags: [POSSE, CLI]
---
Read [more](/blog/other/).
`,
			'utf8',
		);

		try {
			const res = spawnSync(
				process.execPath,
				[cliPath, '--site', 'https://example.org', '--file', mdPath, '--min-age-days', '0', '--dry-run'],
				{ encoding: 'utf8' },
			);
			assert.equal(res.status, 0, res.stderr);
			assert.ok(res.stdout.includes('[posse-syndicate:devto] [DRY RUN]'));
			assert.ok(res.stdout.includes('[posse-syndicate:bluesky] [DRY RUN]'));
			assert.ok(res.stdout.includes('[posse-syndicate:mastodon] [DRY RUN]'));
			assert.ok(res.stdout.includes('https://example.org/blog/2026-01-15-hello-posse/'));
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
