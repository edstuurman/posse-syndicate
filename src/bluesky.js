import fs from 'node:fs';
import { sanitizeTags } from './frontmatter.js';

const DEFAULT_BLUESKY_SERVICE = 'https://bsky.social';
const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * Count Unicode graphemes in a string (matches Bluesky's 300-grapheme limit).
 *
 * @param {string} text
 * @returns {number}
 */
function countGraphemes(text) {
	let count = 0;
	for (const _ of graphemeSegmenter.segment(text)) {
		count++;
	}
	return count;
}

/**
 * Slice a string to at most `maxGraphemes` graphemes.
 *
 * @param {string} text
 * @param {number} maxGraphemes
 * @returns {string}
 */
function sliceGraphemes(text, maxGraphemes) {
	if (maxGraphemes <= 0) return '';
	let out = '';
	let count = 0;
	for (const { segment } of graphemeSegmenter.segment(text)) {
		if (count >= maxGraphemes) break;
		out += segment;
		count++;
	}
	return out;
}

/**
 * Compute UTF-8 byte offsets for `target` inside `fullText` for AT Protocol facets.
 *
 * @param {string} fullText
 * @param {string} target
 * @param {number} [fromIndex=0]
 * @returns {{ byteStart: number, byteEnd: number } | null}
 */
export function getByteIndices(fullText, target, fromIndex = 0) {
	const charIndex = fullText.indexOf(target, fromIndex);
	if (charIndex === -1) return null;
	const byteStart = Buffer.byteLength(fullText.slice(0, charIndex), 'utf8');
	const byteEnd = byteStart + Buffer.byteLength(target, 'utf8');
	return { byteStart, byteEnd };
}

/**
 * Construct Bluesky post text (<= 300 graphemes) and AT Protocol link/tag facets.
 *
 * @param {import('./index.d.ts').Article} article
 * @returns {{ text: string, facets: Array<object>, tags: string[] }}
 */
export function buildBlueskyPost(article) {
	const postUrl = article.canonicalUrl;
	const title = (article.title || article.slug || '').trim();
	const description = (article.description || '').trim();
	const cleanTags = sanitizeTags(article.tags, {
		max: 4,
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

	let text = assemble(title, description, hashtags);
	let activeTags = cleanTags;

	if (countGraphemes(text) > 290) {
		const baseWithoutDesc = assemble(title, '', hashtags);
		const maxDesc = 290 - (countGraphemes(baseWithoutDesc) + 3);
		const truncatedDesc = maxDesc > 20 ? `${sliceGraphemes(description, maxDesc).trim()}…` : '';
		text = assemble(title, truncatedDesc, hashtags);
	}

	if (countGraphemes(text) > 300) {
		activeTags = [];
		text = assemble(title, '', '');
	}

	if (countGraphemes(text) > 300) {
		const maxTitle = Math.max(10, 300 - (countGraphemes(postUrl) + 3));
		const truncatedTitle = `${sliceGraphemes(title, maxTitle).trim()}…`;
		text = assemble(truncatedTitle, '', '');
	}

	const facets = [];
	const urlCharIndex = text.lastIndexOf(postUrl);
	const urlIndices = urlCharIndex !== -1 ? getByteIndices(text, postUrl, urlCharIndex) : null;
	if (urlIndices) {
		facets.push({
			index: {
				byteStart: urlIndices.byteStart,
				byteEnd: urlIndices.byteEnd,
			},
			features: [
				{
					$type: 'app.bsky.richtext.facet#link',
					uri: postUrl,
				},
			],
		});
	}

	const tagSearchStart = urlCharIndex !== -1 ? urlCharIndex : 0;
	for (const tag of activeTags) {
		const hashStr = `#${tag}`;
		const tagIndices = getByteIndices(text, hashStr, tagSearchStart);
		if (tagIndices) {
			facets.push({
				index: {
					byteStart: tagIndices.byteStart,
					byteEnd: tagIndices.byteEnd,
				},
				features: [
					{
						$type: 'app.bsky.richtext.facet#tag',
						tag,
					},
				],
			});
		}
	}

	return { text, facets, tags: activeTags };
}

async function createSession(service, identifier, password, fetchImpl) {
	const res = await fetchImpl(`${service}/xrpc/com.atproto.server.createSession`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ identifier, password }),
	});
	if (!res.ok) {
		const errText = await res.text();
		throw new Error(`Bluesky authentication failed (${res.status}): ${errText}`);
	}
	return res.json();
}

async function getRecentPostUrls(service, session, fetchImpl) {
	try {
		const res = await fetchImpl(
			`${service}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(session.did)}&limit=30`,
			{
				headers: { Authorization: `Bearer ${session.accessJwt}` },
			},
		);
		if (!res.ok) return new Set();
		const data = await res.json();
		const urls = new Set();
		for (const item of data.feed || []) {
			const post = item.post;
			if (post?.embed?.external?.uri) {
				urls.add(String(post.embed.external.uri).replace(/\/$/, ''));
			}
			const facets = post?.record?.facets || [];
			for (const facet of facets) {
				for (const feat of facet.features || []) {
					if (feat.$type === 'app.bsky.richtext.facet#link' && feat.uri) {
						urls.add(String(feat.uri).replace(/\/$/, ''));
					}
				}
			}
		}
		return urls;
	} catch {
		return new Set();
	}
}

async function uploadBlob(service, accessJwt, imageBuffer, fetchImpl, mimeType = 'image/jpeg') {
	const res = await fetchImpl(`${service}/xrpc/com.atproto.repo.uploadBlob`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessJwt}`,
			'Content-Type': mimeType,
		},
		body: imageBuffer,
	});
	if (!res.ok) {
		return null;
	}
	const data = await res.json();
	return data.blob || null;
}

/**
 * Syndicate a normalized article to Bluesky via AT Protocol with rich-text facets
 * and an Open Graph external card embed.
 *
 * @param {import('./index.d.ts').Article} article
 * @param {import('./index.d.ts').BlueskyOptions} [options]
 * @returns {Promise<import('./index.d.ts').PlatformResult>}
 */
export async function syndicateToBluesky(article, options = {}) {
	const {
		handle,
		appPassword,
		service = DEFAULT_BLUESKY_SERVICE,
		force = false,
		dryRun = false,
		fetchImpl = globalThis.fetch,
		thumbBuffer,
		fetchOgImage = true,
	} = options;

	if (!article || !article.canonicalUrl) {
		throw new Error('Article with canonicalUrl is required for Bluesky syndication.');
	}

	const { text, facets } = buildBlueskyPost(article);

	const baseEmbed = {
		$type: 'app.bsky.embed.external',
		external: {
			uri: article.canonicalUrl,
			title: article.title || article.slug,
			description: article.description || article.title || article.slug,
		},
	};

	if (dryRun) {
		return {
			platform: 'bluesky',
			status: 'dry-run',
			canonicalUrl: article.canonicalUrl,
			text,
			facets,
			embed: baseEmbed,
		};
	}

	if (!handle) {
		throw new Error('Bluesky handle (handle / BLUESKY_HANDLE) is required.');
	}
	if (!appPassword) {
		throw new Error('Bluesky app password (appPassword / BLUESKY_APP_PASSWORD) is required.');
	}
	if (typeof fetchImpl !== 'function') {
		throw new Error('A valid fetch implementation is required.');
	}

	const serviceUrl = service.replace(/\/+$/, '');
	const session = await createSession(serviceUrl, handle, appPassword, fetchImpl);
	const canonicalNorm = article.canonicalUrl.replace(/\/$/, '');

	if (!force) {
		const existingUrls = await getRecentPostUrls(serviceUrl, session, fetchImpl);
		if (existingUrls.has(canonicalNorm)) {
			return {
				platform: 'bluesky',
				status: 'skipped',
				reason: 'already-exists',
				canonicalUrl: article.canonicalUrl,
			};
		}
	}

	let thumbBlob = null;
	try {
		let imgBuffer = thumbBuffer || null;
		if (!imgBuffer && article.localOgPath && fs.existsSync(article.localOgPath)) {
			imgBuffer = fs.readFileSync(article.localOgPath);
		} else if (!imgBuffer && fetchOgImage && article.ogImageUrl) {
			const imgRes = await fetchImpl(article.ogImageUrl);
			if (imgRes.ok) {
				imgBuffer = Buffer.from(await imgRes.arrayBuffer());
			}
		}

		if (imgBuffer && imgBuffer.length > 0) {
			thumbBlob = await uploadBlob(serviceUrl, session.accessJwt, imgBuffer, fetchImpl, 'image/jpeg');
		}
	} catch {
		// Graceful fallback: post without thumbnail if OG image upload fails
	}

	const embed = {
		$type: 'app.bsky.embed.external',
		external: {
			...baseEmbed.external,
			...(thumbBlob ? { thumb: thumbBlob } : {}),
		},
	};

	const record = {
		$type: 'app.bsky.feed.post',
		text,
		createdAt: new Date().toISOString(),
		facets,
		embed,
	};

	const createRes = await fetchImpl(`${serviceUrl}/xrpc/com.atproto.repo.createRecord`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${session.accessJwt}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			repo: session.did,
			collection: 'app.bsky.feed.post',
			record,
		}),
	});

	if (!createRes.ok) {
		const errText = await createRes.text();
		throw new Error(`Bluesky createRecord failed (${createRes.status}): ${errText}`);
	}

	const createData = await createRes.json();
	const rkey = createData.uri ? String(createData.uri).split('/').pop() : undefined;
	const profileHandle = handle || session.handle;
	const postUrl = rkey && profileHandle ? `https://bsky.app/profile/${profileHandle}/post/${rkey}` : undefined;

	return {
		platform: 'bluesky',
		status: 'created',
		uri: createData.uri,
		cid: createData.cid,
		url: postUrl,
		canonicalUrl: article.canonicalUrl,
		text,
		facets,
	};
}
