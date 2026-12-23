# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.6 - 2026-12-23

### Added

- **Daily-driver workspace:** Home with continue/due zones, Upcoming list with
  picker-written due dates, inbox triage with keyboard flow, Ask panel with
  cited answers, graph map (graph/list toggle, chunked rendering, retry on
  failure), page editor with mentions/object placeholders, command launcher
  (Ctrl+K), and server-backed undo/conflict tray.
- **Import & migration:** Notion/Obsidian export import with dry-run preview
  (lock contention reports as a retryable conflict instead of failing),
  checksum-verified bundles, and honest per-item loss reporting — nothing is
  silently dropped.
- **Whiteboard affordances:** frames as first-class canvas objects (valid
  connector endpoints, nesting, innermost-frame membership), shape tool,
  connector port-drag with endpoint-delete cascade, and preserve-and-
  placeholder round-tripping for object types older clients cannot render
  (advertised via the `framesConnectors` capability flag).
- **Page usability:** zoned home composition, full-bleed canvas, permission-
  filtered page picker, generated icon catalog (shared-template synced), and
  a full light/dark surface pass with labelled, keyboard-complete dialogs.

### Fixed

- Reminder date-times with impossible calendar values (e.g. Feb 30, hour 24)
  are now rejected instead of silently rolling over to a different day.
- The page picker correctly honours search and writability filters (read-only
  and foreign pages are no longer offered where they cannot be linked).
- ~87 usability strings that were missing from the English/German catalogs
  (German users saw raw English) are translated; catalogs are at parity.
