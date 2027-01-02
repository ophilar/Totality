# Visual regression

The [visual comparison workflow](../.github/workflows/visual-regression.yml) compares actual Electron applications. It builds the upstream reference and checked out candidate, imports disposable media fixtures through the real IPC and scanner, carries the reference SQLite database into the candidate for migration, and captures desktop, tablet, and mobile pages through Chromium and Playwright.

The HTML report artifact is `totality-visual-comparison` (retained for three days). Extract it and open `index.html`. Screenshots are diagnostic: review intentional redesigns, while missing screenshots, broken navigation, and unsuccessful scans fail validation.

## Timeline acceptance

The candidate-only Timeline scenario opens the real app and scans a generated episode into a disposable profile. It checks recipe search and selection, local completeness, matched and missing filters, and that a local source cannot publish a Plex playlist. It never uses the installed profile or benchmark media.

The workflow provides the tested setup for `scripts/visual-regression.mjs`, including an ephemeral keyring and database handoff. Visual coverage does not establish device-level encoder or publication qualification.
