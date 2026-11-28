#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	normalizeSiteOrigin,
	normalizeUrlPrefix,
	resolveTargets,
	syndicateArticle,
} from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));

function printHelp() {
	console.log(`posse-syndicate v${pkgJson.version}

Zero-dependency POSSE syndication CLI for Markdown blogs.
Publishes idempotently to DEV.to, Bluesky (AT Protocol), and Mastodon.

Usage:
  posse-syndicate --site <origin> [options] [file-or-slug]

Options:
  --target <targets>         Comma-separated targets: devto,bluesky,mastodon or all (default: all)
  --site <origin>            Canonical site origin, e.g. https://example.com (env: POSSE_SITE_URL, required)
  --content-dir <dir>        Blog content directory (env: POSSE_CONTENT_DIR, default: src/content/blog)
  --url-prefix <path>        URL path prefix for posts (env: POSSE_URL_PREFIX, default: /blog/)
  --file <path>              Markdown file path or slug to syndicate (or pass positionally)
  --latest                   Syndicate the latest dated Markdown post in --content-dir
  --min-age-days <N>         Minimum post age in days for DEV.to (env: DEVTO_MIN_AGE_DAYS, default: 7)
  --draft                    Publish DEV.to article as unpublished draft (env: DEVTO_PUBLISH_AS_DRAFT=true)
  --skip-existing            Skip updating existing DEV.to articles instead of PUT updating
  --force                    Bypass DEV.to age quarantine and Bluesky/Mastodon duplicate checks
  --dry-run                  Preview payloads without making API requests
  --strict                   Fail if credentials for any enabled target are missing
  --author <name>            Optional author attribution in DEV.to canonical footer (env: POSSE_AUTHOR)
  --dist-dir <dir>           Built dist directory for local OG images (env: POSSE_DIST_DIR, default: dist)
  --devto-key <key>          DEV.to API key (env: DEVTO_API_KEY)
  --bsky-handle <handle>     Bluesky handle (env: BLUESKY_HANDLE)
  --bsky-password <pass>     Bluesky app password (env: BLUESKY_APP_PASSWORD)
  --bsky-service <url>       Bluesky PDS service URL (env: BLUESKY_SERVICE, default: https://bsky.social)
  --mastodon-instance <url>  Mastodon instance URL (env: MASTODON_INSTANCE, default: https://mastodon.social)
  --mastodon-token <token>   Mastodon access token (env: MASTODON_ACCESS_TOKEN)
  --mastodon-visibility <v>  Mastodon visibility: public|unlisted|private|direct (default: public)
  -v, --version              Print version number
  -h, --help                 Show this help message
`);
}

function parseCliArgs(argv) {
	const opts = {
		positional: [],
	};

	const valueFlags = new Set([
		'--target',
		'--site',
		'--content-dir',
		'--url-prefix',
		'--file',
		'--min-age-days',
		'--author',
		'--dist-dir',
		'--devto-key',
		'--bsky-handle',
		'--bsky-password',
		'--bsky-service',
		'--mastodon-instance',
		'--mastodon-token',
		'--mastodon-visibility',
	]);

	const boolFlags = new Set([
		'--latest',
		'--draft',
		'--skip-existing',
		'--force',
		'--dry-run',
		'--strict',
		'--help',
		'-h',
		'--version',
		'-v',
	]);

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '-h' || arg === '--help') {
			opts.help = true;
			continue;
		}
		if (arg === '-v' || arg === '--version') {
			opts.version = true;
			continue;
		}

		const eqIndex = arg.indexOf('=');
		if (arg.startsWith('--') && eqIndex !== -1) {
			const flag = arg.slice(0, eqIndex);
			const val = arg.slice(eqIndex + 1);
			if (!valueFlags.has(flag)) {
				throw new Error(`Unknown option: ${flag}`);
			}
			opts[flag.slice(2)] = val;
			continue;
		}

		if (valueFlags.has(arg)) {
			if (i + 1 >= argv.length) {
				throw new Error(`Option ${arg} requires a value.`);
			}
			opts[arg.slice(2)] = argv[++i];
			continue;
		}

		if (boolFlags.has(arg)) {
			opts[arg.slice(2)] = true;
			continue;
		}

		if (arg.startsWith('-')) {
			throw new Error(`Unknown option: ${arg}`);
		}

		opts.positional.push(arg);
	}

	return opts;
}

function isMarkdownFile(filename) {
	return filename.endsWith('.md') || filename.endsWith('.mdx');
}

function resolveTargetFiles({ explicitTarget, isLatest, contentDir }) {
	const cwd = process.cwd();
	const resolvedContentDir = path.resolve(cwd, contentDir);

	if (explicitTarget) {
		const directPath = path.resolve(cwd, explicitTarget);
		if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
			return [directPath];
		}

		const candidates = isMarkdownFile(explicitTarget)
			? [explicitTarget]
			: [`${explicitTarget}.md`, `${explicitTarget}.mdx`];

		for (const candidate of candidates) {
			const inContent = path.join(resolvedContentDir, path.basename(candidate));
			if (fs.existsSync(inContent)) {
				return [inContent];
			}
		}

		if (fs.existsSync(resolvedContentDir)) {
			const stripExt = explicitTarget.replace(/\.(md|mdx)$/i, '');
			const files = fs.readdirSync(resolvedContentDir).filter(isMarkdownFile);
			const match = files.find((f) => f.includes(stripExt));
			if (match) {
				return [path.join(resolvedContentDir, match)];
			}
		}

		throw new Error(`Article not found: ${explicitTarget}`);
	}

	if (isLatest) {
		if (!fs.existsSync(resolvedContentDir)) return [];
		const files = fs.readdirSync(resolvedContentDir).filter(isMarkdownFile).sort().reverse();
		return files.length > 0 ? [path.join(resolvedContentDir, files[0])] : [];
	}

	// CI auto-detection via git diff-tree
	const commitSha = process.env.CI_COMMIT_SHA || 'HEAD';
	const relContentDir = path.relative(cwd, resolvedContentDir).replace(/\\/g, '/').replace(/\/+$/, '');
	let detected = [];

	try {
		const diffOutput = execSync(`git diff-tree --no-commit-id --diff-filter=AM -r --name-only ${commitSha}`, {
			encoding: 'utf8',
			cwd,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		detected = diffOutput
			.split('\n')
			.map((s) => s.trim())
			.filter((f) => {
				if (!isMarkdownFile(f)) return false;
				return relContentDir ? f.startsWith(`${relContentDir}/`) : true;
			})
			.map((f) => path.resolve(cwd, f))
			.filter((f) => fs.existsSync(f));
	} catch {
		// Fall back to latest post below if git history is unavailable
	}

	if (detected.length === 0 && fs.existsSync(resolvedContentDir)) {
		const files = fs.readdirSync(resolvedContentDir).filter(isMarkdownFile).sort().reverse();
		if (files.length > 0) {
			return [path.join(resolvedContentDir, files[0])];
		}
	}

	return detected;
}

function logResult(result) {
	const label = `[posse-syndicate:${result.platform}]`;

	if (result.status === 'dry-run') {
		console.log(`${label} [DRY RUN] Canonical URL: ${result.canonicalUrl}`);
		if (result.platform === 'devto') {
			console.log(JSON.stringify(result.payload, null, 2));
		} else if (result.platform === 'bluesky') {
			console.log(`Post Text (${result.facets?.length ?? 0} facets):\n---\n${result.text}\n---`);
		} else if (result.platform === 'mastodon') {
			console.log(`Status Text (${result.statusText?.length ?? 0} chars):\n---\n${result.statusText}\n---`);
		}
		return;
	}

	if (result.status === 'skipped') {
		if (result.reason === 'missing-credentials') {
			console.log(`${label} Notice: credentials not set — skipping ${result.platform} syndication.`);
		} else if (result.reason === 'min-age-quarantine') {
			console.log(
				`${label} Skipping (${result.ageDays?.toFixed(1)} days old < ${result.minAgeDays} days quarantine). Use --force or --min-age-days 0 to bypass.`,
			);
		} else if (result.reason === 'already-exists') {
			console.log(`${label} Already syndicated (${result.canonicalUrl}). Skipping.`);
		} else {
			console.log(`${label} Skipped (${result.reason || 'unknown'}).`);
		}
		return;
	}

	const urlPart = result.url ? ` -> ${result.url}` : '';
	console.log(`${label} ${result.status.toUpperCase()}${urlPart}`);
}

async function main() {
	let cli;
	try {
		cli = parseCliArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`[posse-syndicate] Error: ${err.message}`);
		process.exit(1);
	}

	if (cli.help) {
		printHelp();
		process.exit(0);
	}

	if (cli.version) {
		console.log(pkgJson.version);
		process.exit(0);
	}

	const rawSite = cli.site || process.env.POSSE_SITE_URL;
	let siteOrigin;
	try {
		siteOrigin = normalizeSiteOrigin(rawSite);
	} catch (err) {
		console.error(`[posse-syndicate] Error: ${err.message}`);
		console.error('Pass --site https://yourdomain.com or set POSSE_SITE_URL.');
		process.exit(1);
	}

	const targetSpec = cli.target || 'all';
	try {
		resolveTargets(targetSpec);
	} catch (err) {
		console.error(`[posse-syndicate] Error: ${err.message}`);
		process.exit(1);
	}

	const contentDir = cli['content-dir'] || process.env.POSSE_CONTENT_DIR || 'src/content/blog';
	const urlPrefix = normalizeUrlPrefix(cli['url-prefix'] || process.env.POSSE_URL_PREFIX || '/blog/');
	const distDir = path.resolve(process.cwd(), cli['dist-dir'] || process.env.POSSE_DIST_DIR || 'dist');
	const explicitTarget = cli.file || cli.positional[0];
	const isDryRun = Boolean(cli['dry-run']);
	const isDraft = Boolean(cli.draft) || process.env.DEVTO_PUBLISH_AS_DRAFT === 'true';
	const isLatest = Boolean(cli.latest);
	const isForce = Boolean(cli.force);
	const isStrict = Boolean(cli.strict);
	const skipExisting = Boolean(cli['skip-existing']);
	const minAgeRaw = cli['min-age-days'] ?? process.env.DEVTO_MIN_AGE_DAYS ?? '7';
	const minAgeDays = Number(minAgeRaw);
	if (Number.isNaN(minAgeDays) || minAgeDays < 0) {
		console.error(`[posse-syndicate] Error: Invalid --min-age-days value "${minAgeRaw}".`);
		process.exit(1);
	}

	let targetFiles;
	try {
		targetFiles = resolveTargetFiles({ explicitTarget, isLatest, contentDir });
	} catch (err) {
		console.error(`[posse-syndicate] Error: ${err.message}`);
		process.exit(1);
	}

	if (targetFiles.length === 0) {
		console.log('[posse-syndicate] No Markdown articles found to syndicate.');
		process.exit(0);
	}

	let hasErrors = false;

	for (const filePath of targetFiles) {
		console.log(`\n[posse-syndicate] Processing ${path.relative(process.cwd(), filePath)}`);
		try {
			const summary = await syndicateArticle(filePath, {
				target: targetSpec,
				siteOrigin,
				urlPrefix,
				distDir,
				author: cli.author || process.env.POSSE_AUTHOR,
				minAgeDays,
				draft: isDraft,
				skipExisting,
				force: isForce,
				dryRun: isDryRun,
				strict: isStrict,
				devtoApiKey: cli['devto-key'] || process.env.DEVTO_API_KEY,
				blueskyHandle: cli['bsky-handle'] || process.env.BLUESKY_HANDLE,
				blueskyAppPassword: cli['bsky-password'] || process.env.BLUESKY_APP_PASSWORD,
				blueskyService: cli['bsky-service'] || process.env.BLUESKY_SERVICE || 'https://bsky.social',
				mastodonInstance: cli['mastodon-instance'] || process.env.MASTODON_INSTANCE || 'https://mastodon.social',
				mastodonAccessToken: cli['mastodon-token'] || process.env.MASTODON_ACCESS_TOKEN,
				mastodonVisibility: cli['mastodon-visibility'] || process.env.MASTODON_VISIBILITY || 'public',
			});

			for (const result of summary.results) {
				logResult(result);
			}
		} catch (err) {
			hasErrors = true;
			console.error(`[posse-syndicate] Error processing ${filePath}: ${err.message}`);
		}
	}

	if (hasErrors) {
		process.exit(1);
	}
}

main().catch((err) => {
	console.error('[posse-syndicate] Fatal error:', err);
	process.exit(1);
});
