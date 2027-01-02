# Muximality

Muximality is a desktop app for checking the quality and completeness of movies, TV shows and music across Plex, Jellyfin, Emby, Kodi and local folders. It identifies possible upgrades, tracks missing titles and keeps a wishlist.

## Screenshots

### Dashboard
Track upgrades, incomplete collections, TV series, and music discographies at a glance.

![Dashboard](docs/screenshots/dashboard.png)

### Movie Collections
See which movies you own in a franchise and which ones are missing.

![Movie Collections](docs/screenshots/collection.png)

### Quality Analysis
Detailed quality breakdown for each item — resolution, bitrate, codec, audio format, and scoring.

![Quality Analysis](docs/screenshots/quality.png)

### TV Series Completeness
Track owned and missing episodes across all seasons with TMDB integration.

![TV Completeness](docs/screenshots/tv-completeness.png)

### Music Library
Browse artists, albums, and tracks with MusicBrainz discography completeness.

![Music Artist](docs/screenshots/music-artist.png)

### Settings
Configure quality thresholds, API keys, monitoring intervals, and appearance.

![Settings](docs/screenshots/settings.png)

### Themes
Choose a light or dark theme.

![Themes](docs/screenshots/themes.png)

## Features

### Multi-Source Support

Connect to multiple media sources simultaneously:
- **Plex** - Full support with OAuth authentication
- **Jellyfin** - Full support with server discovery (UDP broadcast)
- **Emby** - Full support with server discovery
- **Kodi** - Local database access and MySQL backend support
- **Local Folders** - Direct folder scanning with FFprobe analysis and TMDB/MusicBrainz metadata lookup

### Video Quality Analysis

Automatically analyzes your movies and TV shows for:
- **Resolution** - SD, 720p, 1080p, 4K with quality tier scoring
- **HDR Format** - Dolby Vision, HDR10, HDR10+, HLG
- **Color Depth** - 8-bit, 10-bit, 12-bit
- **Video Bitrate** - With codec efficiency multipliers (H.264, HEVC, AV1, VP9)
- **Audio Format** - Dolby Atmos, DTS:X, TrueHD, DTS-HD MA, and more
- **Quality Issues** - Identifies low bitrate, missing HDR, suboptimal audio

#### Quality Scoring System

Items are scored within tiers (SD/720p/1080p/4K) as LOW, MEDIUM, or HIGH based on:
- Video bitrate relative to resolution
- Configurable codec efficiency multipliers and video/audio bitrate thresholds
- A configurable video/audio contribution weight

This is a metadata-based media quality rating. It does not compare the encoded picture with the source, so an approved transcode still requires a measured sample and quality review.

Video bitrate depends on resolution, frame rate, color depth, codec, encoding parameters, and scene complexity ([IETF RFC 9317](https://datatracker.ietf.org/doc/html/rfc9317)). FFmpeg exposes both target-bitrate and constant-quality controls for x265 ([FFmpeg documentation](https://www.ffmpeg.org/ffmpeg-all.html#libx265)). Perceptual comparison tools such as Netflix VMAF compare a reference and encoded output ([VMAF](https://github.com/Netflix/vmaf)).

### Estimated Storage Savings

Library views show estimated savings before encode sampling, combining video codec migration with removable audio and subtitles. Candidate discovery uses scanned metadata: every H.264 file is a video candidate, HEVC files are AV1 candidates when a local hardware AV1 encoder is available (independent of the playback profile), and preferred-language pruning identifies removable audio and subtitle streams while retaining protected tracks. Dolby Vision Profile 5 files outside MP4 are remux candidates. These savings are provisional until review sampling; playback compatibility is checked separately before execution. Lossy audio conversion is included only when selected in a reviewed plan. Keeping the same codec or moving to a less efficient codec receives no automatic video savings. Dynamic HDR is preserved under the automatic policy.

The video model applies the configured relative codec efficiencies to video stream bytes, using packet byte counts when available or video bitrate and duration from metadata. It applies neither an H.264 reduction twice to HEVC nor quality-rating bitrate thresholds as recompression targets. These predictions have low confidence: encoder, preset, grain, motion, resolution, and frame rate affect actual savings. The factors are configurable priors, not guaranteed savings for a file. [RFC 9317](https://datatracker.ietf.org/doc/html/rfc9317#section-3.1.1) explains bitrate dependencies; [AOMedia](https://aomedia.org/av1-features/) describes AV1 efficiency gains, while [SVT-AV1 guidance](https://gitlab.com/AOMediaCodec/SVT-AV1/-/blob/master/Docs/CommonQuestions.md) explains preset and content tradeoffs. Both codecs are compared at equivalent quality in such benchmarks; re-encoding an already compressed file still needs validation.

Valid cached samples replace the entire modeled plan total, including measured zero savings. If the measured candidates do not meet the selected quality or playback requirements, the model does not replace that outcome with another optimistic prediction. Threshold changes reevaluate cached candidate metrics; changes to the source or target profile invalidate the applicable measurement evidence.

Copy and quarantine modes retain the original file, so they do not reclaim disk space until the original is removed. Encoding reads the original and writes a temporary output for verification before replacement, which requires free space for that temporary output. Stream-copy pruning also writes a replacement output in the current workflow.

### Music Quality Analysis

Analyzes audio tracks with a four-tier quality rating system:

| Tier | Description | Criteria |
|------|-------------|----------|
| **Ultra** | Hi-Res Lossless | Lossless codec (FLAC/ALAC/WAV) with 24-bit+ depth OR >48kHz sample rate |
| **High** | CD-Quality Lossless | Lossless codec at 16-bit / 44.1-48kHz |
| **Medium** | Transparent Lossy | MP3 ≥160 kbps or AAC ≥128 kbps |
| **Low** | Low Bitrate Lossy | MP3 <160 kbps or AAC <128 kbps |

### Completeness Tracking

#### TV Series (TMDB Integration)
- Shows missing episodes per season
- Displays series status (Returning, Ended, Canceled)
- Tracks overall collection completeness percentage
- Caches series IDs for efficient scanning

#### Movie Collections (TMDB Integration)
- Groups movies by franchise using TMDB's collection data
- Shows owned vs missing movies in collections
- Displays collection completion percentage

#### Music (MusicBrainz Integration)
- Analyzes artist discographies
- Shows owned vs missing albums
- Tracks album completeness (missing tracks)
- Filters to digital/CD releases only (excludes vinyl-only releases)
- Supports EPs and singles tracking

### Local Folder Scanning

Scan local media folders without a media server:
- **FFprobe Integration** - Extracts resolution, codecs, bitrate, HDR info, audio tracks
- **Auto-download FFprobe** - Downloads FFprobe binaries automatically on Windows
- **Smart Filename Parsing** - Extracts title, year, season/episode from filenames
- **Embedded Metadata** - Reads MKV/MP4 tags for accurate metadata
- **TMDB Lookup** - Fetches missing metadata from TMDB
- **Extras Filtering** - Automatically excludes featurettes, trailers, behind-the-scenes content

### Wishlist / Shopping List

Track media you want to acquire:
- Add movies, TV shows, albums to your wishlist
- Set priority levels and add notes
- Search external stores (Amazon, iTunes, etc.) for purchase options
- Bulk operations support

### Live Monitoring

Automatic library change detection:
- Polls enabled sources on configurable intervals
- Detects added, updated, and removed items
- Pauses during manual scans
- Real-time notifications of changes

### Background Task Queue

Manage long-running operations:
- Queue multiple scan and analysis tasks
- Pause, resume, and cancel tasks
- Reorder task priority
- View task history (completed, failed, cancelled)

### Library Views

#### Grid View
- Poster-based display with hover effects
- Adjustable grid scale (7 levels)
- Quality badges on items

#### List View
- Compact list display
- Quality and status badges
- Sortable columns

#### Alphabet Filter
- Quick navigation by first letter
- Special filter for non-alphabetic characters (#)

### Search
- Real-time search across all media types
- Searches titles, artists, and album names

### Security

- **Credential Encryption** - API keys and passwords encrypted at rest using OS-level encryption (Windows DPAPI, macOS Keychain, Linux libsecret)
- **Context Isolation** - Renderer process isolated from Node.js for security

## Getting Started

### Installation

```bash
git clone https://github.com/ophilar/Totality.git
cd Totality
npm ci
npm run electron:dev
npm run build
```

Use the Node.js version in `.node-version`. `npm run electron:dev` starts Vite; the Electron Vite plugin launches the desktop app. `npm run build` runs the Windows icon generator, verification, renderer build, and Electron packaging. It writes packages to `release/`.

### Adding a Media Source

1. Click the **+** button in the sidebar under "Sources"
2. Select your source type (Plex, Jellyfin, Emby, Kodi, or Local Folder)
3. Follow the authentication/setup flow:
   - **Plex**: Click "Sign in with Plex" to authenticate via browser
   - **Jellyfin/Emby**: Enter server URL and credentials, or use auto-discovery
   - **Kodi**: Select local database or enter MySQL connection details
   - **Local Folder**: Browse to select folder path, choose library type (Movies/TV/Music)
4. Select which libraries to scan

### Scanning Libraries

1. Click the refresh icon next to a library in the sidebar
2. Wait for the scan to complete
3. Progress is shown in the sidebar and task queue

### Analyzing Completeness

#### For TV Shows and Movies:
1. Click the "Completeness" button in the toolbar
2. Click "Analyze Series" or "Analyze Collections"
3. Wait for the analysis to complete (requires TMDB API key)

#### For Music:
1. Navigate to the Music library
2. Select an artist
3. Click "Analyze Completeness" to check against MusicBrainz
4. View missing albums and tracks

### Viewing Quality Details

#### Movies/TV Shows:
- Click on any item to open the details panel
- Quality badges show HDR format, resolution, audio format
- Quality issues are displayed in the header

#### Music Tracks:
- Click on any track in an album view
- A modal shows the quality tier and scoring criteria
- View your track's specs compared to the tier requirements

## Configuration

### TMDB API Key
Required for movie/TV completeness analysis and local folder metadata:
1. Go to Settings
2. Enter your TMDB API key
3. Save settings

### Database and Logs
The database is `totality-v2.db` in Electron's `userData` directory. File logs are in its `logs/` subdirectory. Both use the real application identifier `totality` in the platform-specific user data path. Optimization runtime data can use a separate existing local directory configured in Settings; `TOTALITY_OPTIMSTREAM_DATA_DIR` is the environment option for standalone tools.

### FFprobe Location
Auto-downloaded to (or manually place at):
- **Windows**: `%APPDATA%\totality\ffprobe\`

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl/Cmd + F` | Focus search |
| `Escape` | Close modal/panel |
| `G` | Toggle grid view |
| `L` | Toggle list view |

## Development

### Architecture and Data Flow

The React renderer uses the preload IPC bridge to call Electron main-process services. Main services coordinate media providers, analysis, task queues, monitoring, and the SQLite database. Provider scans and folder scans populate the database; the renderer reads that state for library, quality, and completeness views.

Providers currently include Plex, Jellyfin, Emby, Kodi local/MySQL, local folders, and MediaMonkey. TMDB supplies movie and TV metadata; MusicBrainz supplies music discographies.

Muximality delegates eligible video candidate search and execution to the external OptimStream executable. Configure it in Settings > Services; `OPTIMSTREAM_EXECUTABLE` is read only when no saved runtime binding exists. Muximality still embeds calibration, policy, and objective integration code, using the pinned `@fluxcommon/optimization` source package. A single-engine migration is not complete. See [calibration decisions](docs/optimization-calibration.md), [stopping contract](docs/optimization-stopping.md), and [design audit](docs/design-audit.md).

OptimStream protocol 2 accepts requests with a target codec and recognized source video codec, no calibration operation, no target-profile conversion or custom arguments, and either unchanged streams or an explicit stream selection. Muximality rejects other video transformations.

## Troubleshooting

- **OptimStream is not configured:** configure/install it in Settings > Services, then restart Muximality.
- **Unsupported transformation:** protocol 2 cannot run the requested video transformation; remove the target-profile conversion or custom arguments, and select streams explicitly when streams change.
- **Native module ABI error:** run `npx electron-rebuild` to rebuild native modules for Electron's ABI.
- **FFprobe missing:** install it from Settings or place it in the configured FFprobe location; an OptimStream runtime binding supplies its own FFprobe.
- **TMDB key missing:** add the key in Settings > Services (TMDB) and save settings.
- **Need logs:** read the `logs/` directory under Electron's `userData` directory.

### Project Structure

```
src/
├── main/           # Electron main process
│   ├── services/   # Backend services (Database, API clients, analyzers)
│   ├── providers/  # Media server providers (Plex, Jellyfin, Emby, Kodi, Local)
│   ├── database/   # Schema and migrations
│   └── ipc/        # IPC handlers
├── preload/        # Preload scripts (IPC bridge)
└── renderer/       # React frontend
    └── src/
        ├── components/  # React components
        ├── contexts/    # React contexts (Source, Wishlist, Toast, Navigation)
        └── styles/      # CSS styles
```

### Commands

```bash
npm run electron:dev   # Start Vite + Electron together (recommended)
npm run build          # Verify, build renderer, and package Electron
npm run lint           # Run Oxlint
npm run typecheck      # TypeScript checks
npm run test           # Vitest watch mode
npm run test:run       # Vitest once
npm run test:native    # Native SQLite tests using Electron's ABI
npm run test:benchmark # Benchmark and optimization helper tests
npm run test:packaging # Electron packaging tests
npm run verify         # Typecheck, lint, portable, native, benchmark, and packaging suites
npm run test:coverage  # Vitest coverage
```

The default Windows package is a local/manual-update build: it ships no update-feed manifest, excludes prior `release/` artifacts from the application archive, and does not schedule, download or install managed updates without the packaged updater configuration. Install a separately verified package to update. A managed release must explicitly configure its own signed publisher and update manifest; signature verification remains enabled.

### Results and Decision Documents

Packaged builds are written to `release/`. Runtime logs are under the `logs/` folder in Electron's `userData` directory. Optimization reviews, reports, and samples use the configured OptimStream data directory; standalone reports and exports are written to the paths supplied to those tools. Decision details are in [optimization calibration](docs/optimization-calibration.md), [optimization stopping](docs/optimization-stopping.md), [design audit](docs/design-audit.md), and [source noise diagnostics](docs/source-noise-diagnostics.md).

### Tech Stack

- **Electron**, **React**, **TypeScript**, **Vite** and **Tailwind CSS** — versions in the manifest and lockfile.
- **better-sqlite3** — application database, using native SQLite and WAL.
- **SQL.js** — external Kodi Local and MediaMonkey database readers.
- **SQLite Wasm** — portable database-service tests; native-driver tests run separately.

## API Integrations

- **Plex API** - Media server with OAuth authentication
- **Jellyfin API** - Media server with UDP discovery
- **Emby API** - Media server
- **TMDB API** - Movie/TV metadata and collections (rate-limited: 40 req/s)
- **MusicBrainz API** - Music metadata and discographies (rate-limited: 1 req/s)

## License

MIT License - See LICENSE file for details.

### Shared optimization dependency

The internal calibration path uses the MIT-licensed `@fluxcommon/optimization` package included as a pinned source snapshot in this repository. Run `npm ci` normally; the vendored package's upstream revision and update procedure are recorded in [vendor/fluxcommon/UPSTREAM.md](vendor/fluxcommon/UPSTREAM.md).

The desktop discovery deadline is configured in `src/main/config/defaults.json` (`transcoding.optimStreamSearchTimeoutSeconds`, currently 300 seconds); budget expiry is incomplete discovery, not convergence. The qualified selection receipt remains the sole authority for selected execution. The review's Quality, Balanced and Space Saver examples are explicit on-demand previews using the same frozen independent audit-window index across qualified candidates. Preview rendering is separate from discovery: one video-only sample is rendered through the standalone `preview-selection` operation, decoded and hash-verified before opening. A repeated opening reuses the matching validated sample in the existing review-owned workspace; deleting the review removes its previews. A preview is not a new measurement or publication receipt. An engine without this operation cannot render the examples, and missing/incompatible evidence is reported rather than substituted.

### Local file identity

The dependency-free [filesystem identity module](src/main/services/utils/FilesystemIdentity.mjs) and its [conformance test](scripts/filesystem-identity.test.mjs) are byte-identical snapshots from OptimStream revision `f2779fc3fd357d57203a38c086eed073848d876369427edb2fa10772c615b2ea`. Neither requires an installed OptimStream executable. Keep the two snapshots synchronized when changing the versioned identity contract. The current review, cache and publication paths retain their existing content-hash contracts until their coordinated migration is verified.
