import { sanitizeTags } from './frontmatter.js';

const DEFAULT_DEVTO_API_BASE = 'https://dev.to/api';
const DEFAULT_USER_AGENT = 'posse-syndicate/1.0';

/**
 * Syndicate a normalized article to DEV.to idempotently using `canonical_url`.
 *
 * @param {import('./index.d.ts').Article} article
 * @param {import('./index.d.ts').DevtoOptions} [options]
 * @returns {Promise<import('./index.d.ts').PlatformResult>}
 */
export async function syndicateToDevto(article, options = {}) {
	const {
		apiKey,
		minAgeDays = 7,
		draft = false,
		skipExisting = false,
		force = false,
		dryRun = false,
		fetchImpl = globalThis.fetch,
		apiBase = DEFAULT_DEVTO_API_BASE,
		userAgent = DEFAULT_USER_AGENT,
		author,
		now = Date.now(),
		existingArticles: providedExistingArticles,
		canonicalBanner = true,
	} = options;

	if (!article || !article.canonicalUrl) {
		throw new Error('Article with canonicalUrl is required for DEV.to syndication.');
	}

	// Publication age quarantine check (ensures search engines index canonical origin first)
	if (article.pubDate && minAgeDays > 0 && !force) {
		const pubDate = new Date(article.pubDate);
		if (!Number.isNaN(pubDate.getTime())) {
			const ageDays = (now - pubDate.getTime()) / (1000 * 60 * 60 * 24);
			if (ageDays < minAgeDays) {
				return {
					platform: 'devto',
					status: 'skipped',
					reason: 'min-age-quarantine',
					ageDays,
					minAgeDays,
					canonicalUrl: article.canonicalUrl,
				};
			}
		}
	}

	const devtoTags = sanitizeTags(article.tags, {
		max: 4,
		lowercase: true,
		alphanumericOnly: true,
		fallback: ['blog'],
	});

	let banner = '';
	if (canonicalBanner) {
		const parsedUrl = new URL(article.canonicalUrl);
		const authorName = author || article.author;
		const authorSuffix = authorName ? ` by ${authorName}` : '';
		banner = `\n\n---\n\n*Originally published at [${parsedUrl.host}${parsedUrl.pathname}](${article.canonicalUrl})${authorSuffix}.*`;
	}

	const bodyMarkdown = (article.cleanedBody ?? article.rawBody ?? '') + banner;

	const payload = {
		article: {
			title: article.title,
			body_markdown: bodyMarkdown,
			published: !draft,
			canonical_url: article.canonicalUrl,
			description: article.description || '',
			tags: devtoTags,
		},
	};

	if (dryRun) {
		return {
			platform: 'devto',
			status: 'dry-run',
			canonicalUrl: article.canonicalUrl,
			payload,
		};
	}

	if (!apiKey) {
		throw new Error('DEV.to API key (apiKey / DEVTO_API_KEY) is required.');
	}
	if (typeof fetchImpl !== 'function') {
		throw new Error('A valid fetch implementation is required.');
	}

	const base = apiBase.replace(/\/+$/, '');
	let existingArticles = providedExistingArticles;

	if (!Array.isArray(existingArticles)) {
		const listRes = await fetchImpl(`${base}/articles/me/all?per_page=100`, {
			headers: {
				'api-key': apiKey,
				'User-Agent': userAgent,
			},
		});
		if (!listRes.ok) {
			const errText = await listRes.text();
			throw new Error(`Failed to fetch existing DEV.to articles (${listRes.status}): ${errText}`);
		}
		existingArticles = await listRes.json();
	}

	const canonicalNorm = article.canonicalUrl.replace(/\/$/, '');
	const existing = existingArticles.find(
		(item) =>
			(item.canonical_url && item.canonical_url.replace(/\/$/, '') === canonicalNorm) ||
			item.title === article.title,
	);

	if (existing && skipExisting && !force) {
		return {
			platform: 'devto',
			status: 'skipped',
			reason: 'already-exists',
			id: existing.id,
			url: existing.url || existing.path,
			canonicalUrl: article.canonicalUrl,
		};
	}

	const endpoint = existing ? `${base}/articles/${existing.id}` : `${base}/articles`;
	const method = existing ? 'PUT' : 'POST';

	const res = await fetchImpl(endpoint, {
		method,
		headers: {
			'Content-Type': 'application/json',
			'api-key': apiKey,
			'User-Agent': userAgent,
		},
		body: JSON.stringify(payload),
	});

	if (!res.ok) {
		const errText = await res.text();
		throw new Error(`DEV.to API error (${res.status}): ${errText}`);
	}

	const data = await res.json();
	return {
		platform: 'devto',
		status: existing ? 'updated' : 'created',
		id: data.id ?? existing?.id,
		url: data.url || data.path,
		canonicalUrl: data.canonical_url || article.canonicalUrl,
		data,
	};
}
