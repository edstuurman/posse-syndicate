import {
	normalizeSiteOrigin,
	normalizeUrlPrefix,
	parseFrontmatter,
	sanitizeTags,
	cleanMarkdownBody,
	buildArticleFromMarkdown,
	loadArticle,
} from './frontmatter.js';
import { syndicateToDevto } from './devto.js';
import { syndicateToBluesky, getByteIndices, buildBlueskyPost } from './bluesky.js';
import { syndicateToMastodon, buildMastodonStatus } from './mastodon.js';

export {
	normalizeSiteOrigin,
	normalizeUrlPrefix,
	parseFrontmatter,
	sanitizeTags,
	cleanMarkdownBody,
	buildArticleFromMarkdown,
	loadArticle,
	syndicateToDevto,
	syndicateToBluesky,
	getByteIndices,
	buildBlueskyPost,
	syndicateToMastodon,
	buildMastodonStatus,
};

export const SUPPORTED_TARGETS = ['devto', 'bluesky', 'mastodon'];

/**
 * Resolve a target specification (`"all"`, `"devto,bluesky"`, or `string[]`).
 *
 * @param {string | string[]} [target='all']
 * @returns {{ targets: string[], isAll: boolean }}
 */
export function resolveTargets(target = 'all') {
	if (!target || target === 'all') {
		return { targets: [...SUPPORTED_TARGETS], isAll: true };
	}

	const rawList = Array.isArray(target)
		? target
		: String(target)
				.split(',')
				.map((t) => t.trim().toLowerCase())
				.filter(Boolean);

	if (rawList.includes('all')) {
		return { targets: [...SUPPORTED_TARGETS], isAll: true };
	}

	const unique = [];
	for (const t of rawList) {
		if (!SUPPORTED_TARGETS.includes(t)) {
			throw new Error(`Unsupported syndication target "${t}". Expected one of: ${SUPPORTED_TARGETS.join(', ')}, all.`);
		}
		if (!unique.includes(t)) unique.push(t);
	}

	if (unique.length === 0) {
		throw new Error('At least one syndication target must be specified.');
	}

	return { targets: unique, isAll: false };
}

/**
 * Syndicate a Markdown article file (or pre-built Article object) to one or more POSSE targets.
 *
 * @param {string | import('./index.d.ts').Article} filePathOrArticle
 * @param {import('./index.d.ts').SyndicateOptions} [options]
 * @returns {Promise<import('./index.d.ts').SyndicateSummary>}
 */
export async function syndicateArticle(filePathOrArticle, options = {}) {
	const article =
		typeof filePathOrArticle === 'string'
			? loadArticle(filePathOrArticle, options)
			: filePathOrArticle;

	if (!article || !article.canonicalUrl) {
		throw new Error('A valid file path or Article object with canonicalUrl is required.');
	}

	const { targets, isAll } = resolveTargets(options.targets ?? options.target ?? 'all');
	const dryRun = Boolean(options.dryRun);
	const strict = Boolean(options.strict);
	const force = Boolean(options.force);
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const failOnMissingCreds = strict || (!isAll && targets.length === 1);

	const results = [];

	for (const platform of targets) {
		if (platform === 'devto') {
			const devtoOpts = {
				minAgeDays: options.minAgeDays ?? 7,
				draft: Boolean(options.draft),
				skipExisting: Boolean(options.skipExisting),
				force,
				dryRun,
				fetchImpl,
				author: options.author,
				apiKey: options.devtoApiKey,
				...(options.devto || {}),
			};

			if (!dryRun && !devtoOpts.apiKey) {
				if (failOnMissingCreds) {
					throw new Error('DEV.to API key (DEVTO_API_KEY) is required.');
				}
				results.push({
					platform: 'devto',
					status: 'skipped',
					reason: 'missing-credentials',
					canonicalUrl: article.canonicalUrl,
				});
				continue;
			}

			results.push(await syndicateToDevto(article, devtoOpts));
		} else if (platform === 'bluesky') {
			const bskyOpts = {
				force,
				dryRun,
				fetchImpl,
				handle: options.blueskyHandle,
				appPassword: options.blueskyAppPassword,
				service: options.blueskyService,
				...(options.bluesky || {}),
			};

			if (!dryRun && (!bskyOpts.handle || !bskyOpts.appPassword)) {
				if (failOnMissingCreds) {
					throw new Error('Bluesky handle (BLUESKY_HANDLE) and app password (BLUESKY_APP_PASSWORD) are required.');
				}
				results.push({
					platform: 'bluesky',
					status: 'skipped',
					reason: 'missing-credentials',
					canonicalUrl: article.canonicalUrl,
				});
				continue;
			}

			results.push(await syndicateToBluesky(article, bskyOpts));
		} else if (platform === 'mastodon') {
			const mastodonOpts = {
				force,
				dryRun,
				fetchImpl,
				instance: options.mastodonInstance,
				accessToken: options.mastodonAccessToken,
				visibility: options.mastodonVisibility,
				...(options.mastodon || {}),
			};

			if (!dryRun && !mastodonOpts.accessToken) {
				if (failOnMissingCreds) {
					throw new Error('Mastodon access token (MASTODON_ACCESS_TOKEN) is required.');
				}
				results.push({
					platform: 'mastodon',
					status: 'skipped',
					reason: 'missing-credentials',
					canonicalUrl: article.canonicalUrl,
				});
				continue;
			}

			results.push(await syndicateToMastodon(article, mastodonOpts));
		}
	}

	return {
		article,
		results,
	};
}
