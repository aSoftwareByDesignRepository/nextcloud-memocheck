# MemoCheck

File-native second-brain notebooks for Nextcloud — canvas, ink, links, and AI, with a mobile companion.

MemoCheck is a file-native notebook for Nextcloud: notebook → sections → pages, with a positioned canvas for text, checklists, tables, ink, images, files, and audio.

It is built for second-brain workflows: wikilinks and backlinks, tags/properties, daily notes, fast search/command launcher, and safe sync across web and mobile. Canonical content stays as ordinary files in Nextcloud Files (portable, backup-friendly, uninstall-safe). Database tables are rebuildable indexes only.

AI works through Nextcloud's provider-neutral TaskProcessing and the suite's scoped agent/MCP contract (off by default, fail-closed, no vendor lock-in).

Web app is AGPL-3.0-or-later. Mobile companion is planned as a licensed add-on (Android first).

## Development

```bash
composer install
composer test          # unit + integration suites (phpunit.xml)
composer test:unit     # unit suite only
composer test:integration
```

Browser smoke scripts live in `tests/e2e/` (run against a dev Nextcloud with the app enabled).

## License

AGPL-3.0-or-later — see `LICENSE`.
