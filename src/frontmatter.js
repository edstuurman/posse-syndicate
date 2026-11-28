import fs from 'node:fs';
import path from 'node:path';

/**
 * Validate and normalize a site origin URL (e.g. "https://example.com/").
 *
 * @param {string} site
 * @returns {string}
 */
export function normalizeSiteOrigin(site) {
	if (!site || typeof site !== 'string' || !site.trim()) {
		throw new Error('Site origin (--site / POSSE_SITE_URL) is required.');
	}

	let parsed;
	try {
		parsed = new URL(site.trim());
	} catch {
		throw new Error(`Invalid site origin URL: "${site}"`);
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`Site origin must use http:// or https:// protocol: "${site}"`);
	}

	return parsed.origin;
}

/**
 * Normalize a URL path prefix so it always starts and ends with "/".
 *
 * @param {string} [prefix='/blog/']
 * @returns {string}
 */
export function normalizeUrlPrefix(prefix = '/blog/') {
	if (!prefix || typeof prefix !== 'string') return '/';
	const trimmed = prefix.trim();
	if (!trimmed || trimmed === '/') return '/';
	const leading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
	return leading.endsWith('/') ? leading : `${leading}/`;
}

/**
 * Extract a single-line scalar value from raw YAML frontmatter.
 *
 * @param {string} rawFm
 * @param {string} key
 * @returns {string}
 */
function extractScalar(rawFm, key) {
	const match = rawFm.match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'));
	if (!match) return '';
	let value = match[1].trim();
	if (
		(value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
		(value.startsWith("'") && value.endsWith("'") && value.length >= 2)
	) {
		value = value.slice(1, -1);
	}
	return value.trim();
}

/**
 * Extract tags from inline (`[a, b]`) or multiline YAML list syntax.
 *
 * @param {string} rawFm
 * @returns {string[]}
 */
function extractTags(rawFm) {
	const inlineMatch = rawFm.match(/^tags:[ \t]*\[(.*?)\]/m);
	if (inlineMatch) {
		return inlineMatch[1]
			.split(',')
			.map((t) => t.trim().replace(/^["']|["']$/g, '').trim())
			.filter(Boolean);
	}

	const blockMatch = rawFm.match(/^tags:[ \t]*\r?\n((?:[ \t]*-[ \t]*.*\r?\n?)*)/m);
	if (blockMatch) {
		return blockMatch[1]
			.split(/\r?\n/)
			.map((line) => line.replace(/^[ \t]*-[ \t]*["']?/, '').replace(/["']?[ \t]*$/, '').trim())
			.filter(Boolean);
	}

	return [];
}

/**
 * Parse YAML frontmatter and Markdown body from raw file contents.
 *
 * @param {string} rawContent
 */
export function parseFrontmatter(rawContent) {
	if (typeof rawContent !== 'string') {
		throw new Error('Markdown content must be a string.');
	}

	const fmMatch = rawContent.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (!fmMatch) {
		throw new Error('Missing YAML frontmatter.');
	}

	const rawFrontmatter = fmMatch[1];
	const body = rawContent.slice(fmMatch[0].length).trim();

	const title = extractScalar(rawFrontmatter, 'title');
	const description = extractScalar(rawFrontmatter, 'description');
	const pubDate = extractScalar(rawFrontmatter, 'pubDate') || extractScalar(rawFrontmatter, 'date');
	const author = extractScalar(rawFrontmatter, 'author');
	const slug = extractScalar(rawFrontmatter, 'slug');
	const canonicalUrl =
		extractScalar(rawFrontmatter, 'canonicalUrl') || extractScalar(rawFrontmatter, 'canonical_url');
	const ogImage =
		extractScalar(rawFrontmatter, 'ogImage') ||
		extractScalar(rawFrontmatter, 'heroImage') ||
		extractScalar(rawFrontmatter, 'image');
	const draftRaw = extractScalar(rawFrontmatter, 'draft').toLowerCase();
	const draft = draftRaw === 'true';
	const tags = extractTags(rawFrontmatter);

	return {
		title,
		description,
		pubDate,
		author,
		slug,
		canonicalUrl,
		ogImage,
		draft,
		tags,
		rawFrontmatter,
		body,
	};
}

/**
 * Sanitize tags for target platforms with deduplication and length capping.
 *
 * @param {string[]} rawTags
 * @param {{ max?: number, lowercase?: boolean, alphanumericOnly?: boolean, fallback?: string[] }} [options]
 * @returns {string[]}
 */
export function sanitizeTags(rawTags, options = {}) {
	const { max = 4, lowercase = false, alphanumericOnly = true, fallback = [] } = options;
	const seen = new Set();
	const result = [];

	for (const raw of rawTags || []) {
		let clean = String(raw).trim();
		if (lowercase) clean = clean.toLowerCase();
		if (alphanumericOnly) clean = clean.replace(/[^a-zA-Z0-9]/g, '');
		if (!clean) continue;

		const dedupeKey = clean.toLowerCase();
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		result.push(clean);

		if (result.length >= max) break;
	}

	if (result.length === 0 && fallback.length > 0) {
		return [...fallback];
	}
	return result;
}

/**
 * Clean Markdown/MDX body for external syndication:
 * - Unwraps fenced `carousel` blocks into sequential Markdown slides
 * - Strips MDX `import` statements and JSX comments outside code blocks
 * - Rewrites relative Markdown links/images and HTML `src`/`href` attributes against `siteOrigin`
 *
 * @param {string} rawBody
 * @param {string} siteOrigin
 * @returns {string}
 */
export function cleanMarkdownBody(rawBody, siteOrigin) {
	const origin = normalizeSiteOrigin(siteOrigin);

	// 1. Unwrap fenced carousel blocks into sequential Markdown slides
	let processed = rawBody.replace(
		/^(`{3,})carousel[ \t]*\r?\n([\s\S]*?)^\1[ \t]*$/gm,
		(_m, _fence, body) =>
			body
				.split(/\r?\n?[ \t]*<!--\s*slide\s*-->[ \t]*\r?\n?/gi)
				.map((s) => s.trim())
				.filter(Boolean)
				.map((slide) => {
					const imgMatch = slide.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
					if (!imgMatch) return slide;
					const alt = imgMatch[1].trim();
					return alt ? `${slide}\n*${alt.replace(/\*/g, '\\*')}*` : slide;
				})
				.join('\n\n'),
	);

	// 2. Process segments outside fenced code blocks so code examples remain untouched
	const segments = processed.split(/(^```[\s\S]*?^```[ \t]*$|^~~~[\s\S]*?^~~~[ \t]*$)/gm);

	processed = segments
		.map((segment, index) => {
			// Odd indices are fenced code blocks captured by the split regex
			if (index % 2 === 1) return segment;

			let text = segment;

			// Strip MDX import lines and JSX comments
			text = text.replace(/^[ \t]*import\s+(?:.+?\s+from\s+)?["'][^"']+["'];?[ \t]*\r?\n?/gm, '');
			text = text.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

			// Absolutize relative Markdown images (![alt](/path) or ![alt](path))
			text = text.replace(
				/!\[([^\]]*)\]\((?!https?:\/\/|data:|#)([^)]+)\)/g,
				(_m, alt, imgPath) => {
					const clean = imgPath.startsWith('/') ? imgPath : `/${imgPath}`;
					return `![${alt}](${origin}${clean})`;
				},
			);

			// Absolutize root-relative Markdown links ([text](/path))
			text = text.replace(
				/(?<!!)\[([^\]]+)\]\((\/[^)]*)\)/g,
				(_m, label, relUrl) => `[${label}](${origin}${relUrl})`,
			);

			// Absolutize root-relative HTML src/href attributes
			text = text.replace(
				/(src|href)=["'](\/[^"']*)["']/g,
				(_m, attr, relUrl) => `${attr}="${origin}${relUrl}"`,
			);

			return text;
		})
		.join('')
		.trim();

	return processed;
}

/**
 * Build a normalized article object from raw Markdown content and options.
 *
 * @param {string} rawContent
 * @param {{ siteOrigin?: string, site?: string, urlPrefix?: string, slug?: string, filePath?: string, author?: string, distDir?: string }} options
 */
export function buildArticleFromMarkdown(rawContent, options = {}) {
	const siteOrigin = normalizeSiteOrigin(options.siteOrigin || options.site);
	const urlPrefix = normalizeUrlPrefix(options.urlPrefix ?? '/blog/');
	const fm = parseFrontmatter(rawContent);

	const slug = options.slug || fm.slug;
	if (!slug) {
		throw new Error('Article slug is required (pass options.slug or define slug in frontmatter).');
	}

	const canonicalUrl = fm.canonicalUrl || `${siteOrigin}${urlPrefix}${slug}/`;
	const title = fm.title || slug;
	const description = fm.description || '';
	const author = options.author || fm.author || '';

	let ogImageUrl;
	if (fm.ogImage) {
		if (/^https?:\/\//i.test(fm.ogImage)) {
			ogImageUrl = fm.ogImage;
		} else {
			const cleanOg = fm.ogImage.startsWith('/') ? fm.ogImage : `/${fm.ogImage}`;
			ogImageUrl = `${siteOrigin}${cleanOg}`;
		}
	} else {
		ogImageUrl = `${siteOrigin}/og${urlPrefix}${slug}.jpg`;
	}

	const prefixSegment = urlPrefix.replace(/^\/|\/$/g, '');
	const localOgPath = options.distDir
		? prefixSegment
			? path.join(options.distDir, 'og', prefixSegment, `${slug}.jpg`)
			: path.join(options.distDir, 'og', `${slug}.jpg`)
		: undefined;

	const cleanedBody = cleanMarkdownBody(fm.body, siteOrigin);

	return {
		filePath: options.filePath,
		slug,
		title,
		description,
		pubDate: fm.pubDate,
		author,
		draft: fm.draft,
		tags: fm.tags,
		canonicalUrl,
		siteOrigin,
		urlPrefix,
		ogImageUrl,
		localOgPath,
		rawBody: fm.body,
		cleanedBody,
		frontmatter: fm,
	};
}

/**
 * Read a Markdown file from disk and build a normalized article object.
 *
 * @param {string} filePath
 * @param {{ siteOrigin?: string, site?: string, urlPrefix?: string, slug?: string, author?: string, distDir?: string }} options
 */
export function loadArticle(filePath, options = {}) {
	const resolvedPath = path.resolve(filePath);
	const rawContent = fs.readFileSync(resolvedPath, 'utf8');
	const ext = path.extname(resolvedPath) || '.md';
	const slug = options.slug || path.basename(resolvedPath, ext);

	return buildArticleFromMarkdown(rawContent, {
		...options,
		slug,
		filePath: resolvedPath,
	});
}
