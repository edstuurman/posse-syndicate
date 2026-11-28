# posse-syndicate

Zero-dependency **POSSE** (**P**ublish on your **O**wn **S**ite, **S**yndicate **E**lsewhere) CLI and Node.js library for Markdown blogs.

Publishes idempotently from Markdown files with YAML frontmatter to:

- **DEV.to** — sets `canonical_url`, enforces an optional post-publication age quarantine so search engines index your site first, absolutizes relative links/images, and updates existing articles via `PUT` instead of creating duplicates.
- **Bluesky (AT Protocol)** — computes UTF-8 `Buffer.byteLength` rich-text facets (`app.bsky.richtext.facet#link` & `#tag`), attaches an Open Graph external card embed (with optional thumbnail blob upload), respects the 300-grapheme limit, and checks `app.bsky.feed.getAuthorFeed` for duplicates.
- **Mastodon (Fediverse)** — enforces the 500-character limit, attaches an Open Graph image via `/api/v2/media`, and checks recent account statuses for duplicate URLs.

Built strictly with Node.js built-ins (`node:fs`, `node:path`, `node:child_process`) and native `fetch` — **zero runtime dependencies**.

---

## Requirements

- Node.js **>= 18.0.0**

## Installation

```bash
npm install -D posse-syndicate
# or run directly with npx:
npx posse-syndicate --help
```

---

## Quick Start (CLI)

Preview payloads across all targets without making any network requests:

```bash
npx posse-syndicate \
  --site https://example.com \
  --file src/content/blog/my-post.md \
  --min-age-days 0 \
  --dry-run
```

Syndicate the latest post to DEV.to, Bluesky, and Mastodon:

```bash
POSSE_SITE_URL=https://example.com \
DEVTO_API_KEY=your_devto_key \
BLUESKY_HANDLE=alice.bsky.social \
BLUESKY_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx \
MASTODON_ACCESS_TOKEN=your_mastodon_token \
npx posse-syndicate --latest
```

When `--target all` (the default) is used in non-strict mode, any platform whose credentials are not set is skipped cleanly with a notice rather than failing the remaining targets. Pass `--strict` (or target a single platform like `--target bluesky`) to fail fast on missing credentials.

---

## CLI Options & Environment Variables

| Flag | Env Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `--site <origin>` | `POSSE_SITE_URL` | *(required)* | Canonical site origin (e.g. `https://example.com`) |
| `--target <list>` | — | `all` | Comma-separated targets: `devto`, `bluesky`, `mastodon`, or `all` |
| `--content-dir <dir>` | `POSSE_CONTENT_DIR` | `src/content/blog` | Directory containing Markdown posts |
| `--url-prefix <path>` | `POSSE_URL_PREFIX` | `/blog/` | URL path prefix for canonical post URLs |
| `--file <path>` | — | *(git diff / latest)* | Specific file path or slug (also accepted positionally) |
| `--latest` | — | `false` | Syndicate the latest sorted Markdown file in `--content-dir` |
| `--min-age-days <N>` | `DEVTO_MIN_AGE_DAYS` | `7` | Minimum post age in days before syndicating to DEV.to |
| `--draft` | `DEVTO_PUBLISH_AS_DRAFT` | `false` | Publish DEV.to articles as unpublished drafts |
| `--skip-existing` | — | `false` | Skip DEV.to articles that already exist instead of updating via `PUT` |
| `--force` | — | `false` | Bypass DEV.to age quarantine and Bluesky/Mastodon duplicate checks |
| `--dry-run` | — | `false` | Print payloads without making API requests |
| `--strict` | — | `false` | Fail if credentials for any enabled target are missing |
| `--author <name>` | `POSSE_AUTHOR` | *(frontmatter)* | Optional author name for DEV.to canonical banner footer |
| `--dist-dir <dir>` | `POSSE_DIST_DIR` | `dist` | Local build output directory for Open Graph images (`dist/og/...`) |
| `--devto-key <key>` | `DEVTO_API_KEY` | — | DEV.to API key |
| `--bsky-handle <handle>` | `BLUESKY_HANDLE` | — | Bluesky handle (required when targeting Bluesky) |
| `--bsky-password <pw>` | `BLUESKY_APP_PASSWORD` | — | Bluesky App Password |
| `--bsky-service <url>` | `BLUESKY_SERVICE` | `https://bsky.social` | Bluesky PDS service URL |
| `--mastodon-instance <url>` | `MASTODON_INSTANCE` | `https://mastodon.social` | Mastodon instance origin |
| `--mastodon-token <tok>` | `MASTODON_ACCESS_TOKEN` | — | Mastodon OAuth access token |
| `--mastodon-visibility <v>` | `MASTODON_VISIBILITY` | `public` | Status visibility (`public`, `unlisted`, `private`, `direct`) |
| `-v, --version` | — | — | Print package version |
| `-h, --help` | — | — | Print CLI help |

---

## Programmatic API

```js
import {
  loadArticle,
  syndicateArticle,
  syndicateToDevto,
  syndicateToBluesky,
  syndicateToMastodon,
} from 'posse-syndicate';

const summary = await syndicateArticle('src/content/blog/hello-world.md', {
  siteOrigin: 'https://example.com',
  urlPrefix: '/blog/',
  target: 'all',
  devtoApiKey: process.env.DEVTO_API_KEY,
  blueskyHandle: process.env.BLUESKY_HANDLE,
  blueskyAppPassword: process.env.BLUESKY_APP_PASSWORD,
  mastodonAccessToken: process.env.MASTODON_ACCESS_TOKEN,
});

console.log(summary.results);
```

TypeScript declarations are bundled in `src/index.d.ts`.

---

## CI/CD Examples

### GitHub Actions

```yaml
name: POSSE Syndicate

on:
  push:
    branches: [main]
    paths: ['src/content/blog/**/*.md']

jobs:
  syndicate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 2
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - run: npx --yes posse-syndicate --site https://example.com
        env:
          DEVTO_API_KEY: ${{ secrets.DEVTO_API_KEY }}
          BLUESKY_HANDLE: ${{ vars.BLUESKY_HANDLE }}
          BLUESKY_APP_PASSWORD: ${{ secrets.BLUESKY_APP_PASSWORD }}
          MASTODON_INSTANCE: https://mastodon.social
          MASTODON_ACCESS_TOKEN: ${{ secrets.MASTODON_ACCESS_TOKEN }}
```

### GitLab CI

```yaml
syndicate:
  image: node:22-alpine
  rules:
    - if: $CI_COMMIT_BRANCH == "main"
  script:
    - npx --yes posse-syndicate --site https://example.com
```

---

## Background & Attribution

`posse-syndicate` was extracted from the static-site syndication scripts originally built by Ed Stuurman for [www.stuurman.com](https://www.stuurman.com).

## License

[MIT](./LICENSE) © 2026 Edouard Stuurman
