export type SyndicationTarget = 'devto' | 'bluesky' | 'mastodon';

export interface FrontmatterData {
	title: string;
	description: string;
	pubDate: string;
	author: string;
	slug: string;
	canonicalUrl: string;
	ogImage: string;
	draft: boolean;
	tags: string[];
	rawFrontmatter: string;
	body: string;
}

export interface Article {
	filePath?: string;
	slug: string;
	title: string;
	description: string;
	pubDate: string;
	author: string;
	draft: boolean;
	tags: string[];
	canonicalUrl: string;
	siteOrigin: string;
	urlPrefix: string;
	ogImageUrl: string;
	localOgPath?: string;
	rawBody: string;
	cleanedBody: string;
	frontmatter: FrontmatterData;
}

export interface LoadArticleOptions {
	siteOrigin?: string;
	site?: string;
	urlPrefix?: string;
	slug?: string;
	filePath?: string;
	author?: string;
	distDir?: string;
}

export interface SanitizeTagsOptions {
	max?: number;
	lowercase?: boolean;
	alphanumericOnly?: boolean;
	fallback?: string[];
}

export interface DevtoOptions {
	apiKey?: string;
	minAgeDays?: number;
	draft?: boolean;
	skipExisting?: boolean;
	force?: boolean;
	dryRun?: boolean;
	fetchImpl?: typeof globalThis.fetch;
	apiBase?: string;
	userAgent?: string;
	author?: string;
	now?: number;
	existingArticles?: Array<{ id: number | string; title?: string; canonical_url?: string; url?: string; path?: string }>;
	canonicalBanner?: boolean;
}

export interface BlueskyOptions {
	handle?: string;
	appPassword?: string;
	service?: string;
	force?: boolean;
	dryRun?: boolean;
	fetchImpl?: typeof globalThis.fetch;
	thumbBuffer?: Uint8Array | Buffer;
	fetchOgImage?: boolean;
}

export interface MastodonOptions {
	instance?: string;
	accessToken?: string;
	visibility?: 'public' | 'unlisted' | 'private' | 'direct' | string;
	language?: string;
	maxChars?: number;
	force?: boolean;
	dryRun?: boolean;
	fetchImpl?: typeof globalThis.fetch;
	mediaBuffer?: Uint8Array | Buffer;
	fetchOgImage?: boolean;
}

export interface PlatformResult {
	platform: SyndicationTarget;
	status: 'created' | 'updated' | 'skipped' | 'dry-run';
	canonicalUrl: string;
	reason?: 'min-age-quarantine' | 'already-exists' | 'missing-credentials' | string;
	id?: number | string;
	uri?: string;
	cid?: string;
	url?: string;
	ageDays?: number;
	minAgeDays?: number;
	payload?: unknown;
	text?: string;
	facets?: Array<Record<string, unknown>>;
	embed?: Record<string, unknown>;
	statusText?: string;
	visibility?: string;
	data?: unknown;
}

export interface SyndicateOptions extends LoadArticleOptions {
	target?: SyndicationTarget | 'all' | string | SyndicationTarget[];
	targets?: SyndicationTarget | 'all' | string | SyndicationTarget[];
	minAgeDays?: number;
	draft?: boolean;
	skipExisting?: boolean;
	force?: boolean;
	dryRun?: boolean;
	strict?: boolean;
	fetchImpl?: typeof globalThis.fetch;
	devtoApiKey?: string;
	blueskyHandle?: string;
	blueskyAppPassword?: string;
	blueskyService?: string;
	mastodonInstance?: string;
	mastodonAccessToken?: string;
	mastodonVisibility?: 'public' | 'unlisted' | 'private' | 'direct' | string;
	devto?: DevtoOptions;
	bluesky?: BlueskyOptions;
	mastodon?: MastodonOptions;
}

export interface SyndicateSummary {
	article: Article;
	results: PlatformResult[];
}

export const SUPPORTED_TARGETS: SyndicationTarget[];

export function normalizeSiteOrigin(site: string): string;
export function normalizeUrlPrefix(prefix?: string): string;
export function parseFrontmatter(rawContent: string): FrontmatterData;
export function sanitizeTags(rawTags: string[], options?: SanitizeTagsOptions): string[];
export function cleanMarkdownBody(rawBody: string, siteOrigin: string): string;
export function buildArticleFromMarkdown(rawContent: string, options: LoadArticleOptions): Article;
export function loadArticle(filePath: string, options?: LoadArticleOptions): Article;
export function resolveTargets(target?: string | string[]): { targets: SyndicationTarget[]; isAll: boolean };

export function syndicateToDevto(article: Article, options?: DevtoOptions): Promise<PlatformResult>;
export function getByteIndices(
	fullText: string,
	target: string,
	fromIndex?: number,
): { byteStart: number; byteEnd: number } | null;
export function buildBlueskyPost(article: Article): {
	text: string;
	facets: Array<Record<string, unknown>>;
	tags: string[];
};
export function syndicateToBluesky(article: Article, options?: BlueskyOptions): Promise<PlatformResult>;
export function buildMastodonStatus(
	article: Article,
	options?: { maxChars?: number },
): { statusText: string; tags: string[] };
export function syndicateToMastodon(article: Article, options?: MastodonOptions): Promise<PlatformResult>;
export function syndicateArticle(
	filePathOrArticle: string | Article,
	options?: SyndicateOptions,
): Promise<SyndicateSummary>;
