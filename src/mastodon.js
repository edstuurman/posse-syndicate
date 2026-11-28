import fs from 'node:fs';
import { sanitizeTags } from './frontmatter.js';

const DEFAULT_MASTODON_INSTANCE = 'https://mastodon.social';

/**
 * Construct a character-limit-safe Mastodon status with hashtags and canonical URL.
 *
 * @param {import('./index.d.ts').Article} article
 * @param {{ maxChars?: number }} [options]
 * @returns {{ statusText: string, tags: string[] }}
 */
export function buildMastodonStatus(article, options = {}) {
	const maxChars = options.maxChars ?? 500;
	const softLimit = Math.max(100, maxChars - 20);
	const postUrl = article.canonicalUrl;
	const title = (article.title || article.slug || '').trim();
	const description = (article.description || '').trim();
	const cleanTags = sanitizeTags(article.tags, {
		max: 5,
		lowercase: false,
		alphanumericOnly: true,
	});
	const hashtags = cleanTags.map((t) => `#${t}`).join(' ');

	const assemble = (t, desc, tagsStr) => {
		const parts = [t];
		if (desc) parts.push(desc);
		parts.push(postUrl);
		if (tagsStr) parts.push(tagsStr);
		return parts.join('\n\n');
	};

	let statusText = assemble(title, description, hashtags);
	let activeTags = cleanTags;

	if (statusText.length > softLimit) {
		const baseWithoutDesc = assemble(title, '', hashtags);
		const maxDesc = softLimit - (baseWithoutDesc.length + 3);
		const truncDesc = maxDesc > 20 ? `${description.slice(0, maxDesc).trim()}…` : '';
		statusText = assemble(title, truncDesc, hashtags);
	}

	if (statusText.length > maxChars) {
		activeTags = [];
		statusText = assemble(title, '', '');
	}

	if (statusText.length > maxChars) {
		const maxTitle = Math.max(10, maxChars - (postUrl.length + 3));
		const truncTitle = `${title.slice(0, maxTitle).trim()}…`;
		statusText = assemble(truncTitle, '', '');
	}

	return { statusText, tags: activeTags };
}

async function verifyCredentials(instance, accessToken, fetchImpl) {
	const res = await fetchImpl(`${instance}/api/v1/accounts/verify_credentials`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (!res.ok) {
		const errText = await res.text();
		throw new Error(`Mastodon auth verification failed (${res.status}): ${errText}`);
	}
	return res.json();
}

async function getRecentStatusUrls(instance, accessToken, accountId, fetchImpl) {
	try {
		const res = await fetchImpl(`${instance}/api/v1/accounts/${accountId}/statuses?limit=30`, {
			headers: { Authorization: `Bearer ${accessToken}` },
		});
		if (!res.ok) return new Set();
		const statuses = await res.json();
		const urls = new Set();

		for (const status of statuses) {
			if (status?.card?.url) {
				urls.add(String(status.card.url).replace(/\/+$/, ''));
			}
			const content = String(status?.content || '');
			const matches = content.match(/https?:\/\/[^\s"'<>]+/g);
			if (matches) {
				for (const rawUrl of matches) {
					urls.add(rawUrl.replace(/[).,;!?]+$/, '').replace(/\/+$/, ''));
				}
			}
		}
		return urls;
	} catch {
		return new Set();
	}
}

async function uploadMedia(instance, accessToken, imgBuffer, description, fetchImpl) {
	const formData = new FormData();
	const blob = new Blob([imgBuffer], { type: 'image/jpeg' });
	formData.append('file', blob, 'opengraph.jpg');
	formData.append('description', description);

	const res = await fetchImpl(`${instance}/api/v2/media`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${accessToken}` },
		body: formData,
	});

	if (!res.ok) {
		return null;
	}
	const data = await res.json();
	return data.id || null;
}

/**
 * Syndicate a normalized article to Mastodon idempotently.
 *
 * @param {import('./index.d.ts').Article} article
 * @param {import('./index.d.ts').MastodonOptions} [options]
 * @returns {Promise<import('./index.d.ts').PlatformResult>}
 */
export async function syndicateToMastodon(article, options = {}) {
	const {
		instance = DEFAULT_MASTODON_INSTANCE,
		accessToken,
		visibility = 'public',
		language = 'en',
		maxChars = 500,
		force = false,
		dryRun = false,
		fetchImpl = globalThis.fetch,
		mediaBuffer,
		fetchOgImage = true,
	} = options;

	if (!article || !article.canonicalUrl) {
		throw new Error('Article with canonicalUrl is required for Mastodon syndication.');
	}

	const { statusText } = buildMastodonStatus(article, { maxChars });

	if (dryRun) {
		return {
			platform: 'mastodon',
			status: 'dry-run',
			canonicalUrl: article.canonicalUrl,
			statusText,
			visibility,
		};
	}

	if (!accessToken) {
		throw new Error('Mastodon access token (accessToken / MASTODON_ACCESS_TOKEN) is required.');
	}
	if (typeof fetchImpl !== 'function') {
		throw new Error('A valid fetch implementation is required.');
	}

	const instanceUrl = instance.replace(/\/+$/, '');
	const account = await verifyCredentials(instanceUrl, accessToken, fetchImpl);
	const canonicalNorm = article.canonicalUrl.replace(/\/+$/, '');

	if (!force) {
		const existingUrls = await getRecentStatusUrls(instanceUrl, accessToken, account.id, fetchImpl);
		if (existingUrls.has(canonicalNorm)) {
			return {
				platform: 'mastodon',
				status: 'skipped',
				reason: 'already-exists',
				canonicalUrl: article.canonicalUrl,
			};
		}
	}

	let mediaId = null;
	try {
		let imgBuffer = mediaBuffer || null;
		if (!imgBuffer && article.localOgPath && fs.existsSync(article.localOgPath)) {
			imgBuffer = fs.readFileSync(article.localOgPath);
		} else if (!imgBuffer && fetchOgImage && article.ogImageUrl) {
			const imgRes = await fetchImpl(article.ogImageUrl);
			if (imgRes.ok) {
				imgBuffer = Buffer.from(await imgRes.arrayBuffer());
			}
		}

		if (imgBuffer && imgBuffer.length > 0) {
			mediaId = await uploadMedia(
				instanceUrl,
				accessToken,
				imgBuffer,
				article.title || article.slug,
				fetchImpl,
			);
		}
	} catch {
		// Graceful fallback: publish status without media attachment
	}

	const payload = {
		status: statusText,
		visibility,
		language,
		...(mediaId ? { media_ids: [mediaId] } : {}),
	};

	const postRes = await fetchImpl(`${instanceUrl}/api/v1/statuses`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(payload),
	});

	if (!postRes.ok) {
		const errText = await postRes.text();
		throw new Error(`Mastodon status creation failed (${postRes.status}): ${errText}`);
	}

	const postData = await postRes.json();
	return {
		platform: 'mastodon',
		status: 'created',
		id: postData.id,
		url: postData.url,
		canonicalUrl: article.canonicalUrl,
		statusText,
	};
}
