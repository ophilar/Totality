/**
 * LocalFolderFlow Component
 *
 * UI flow for adding a local folder as a media source.
 * Auto-detects subfolders and their media types.
 */

import { useState, useEffect } from 'react'
import { useSources } from '../../contexts/SourceContext'
import { Film, Tv, Music, HelpCircle } from 'lucide-react'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Select } from '../ui/Input'

interface LocalFolderFlowProps {
  onSuccess: () => void
  onBack: () => void
}

interface DetectedLibrary {
  name: string
  path: string
  suggestedType: 'movies' | 'tvshows' | 'music' | 'unknown'
  selectedType: 'movies' | 'tvshows' | 'music'
  enabled: boolean
}

// Known folder name patterns
const MOVIE_PATTERNS = ['movies', 'films', 'movie', 'film']
const TV_PATTERNS = ['tv shows', 'tv', 'shows', 'series', 'television', 'tvshows']
const MUSIC_PATTERNS = ['music', 'audio', 'songs', 'albums', 'artists']

function detectMediaType(folderName: string): 'movies' | 'tvshows' | 'music' | 'unknown' {
  const lower = folderName.toLowerCase()
  if (MOVIE_PATTERNS.includes(lower)) return 'movies'
  if (TV_PATTERNS.includes(lower)) return 'tvshows'
  if (MUSIC_PATTERNS.includes(lower)) return 'music'
  return 'unknown'
}

export function LocalFolderFlow({ onSuccess, onBack }: LocalFolderFlowProps) {
  const { refreshSources } = useSources()

  // Folder selection state
  const [folderPath, setFolderPath] = useState('')
  const [singleFilePath, setSingleFilePath] = useState('')
  const [singleFileType, setSingleFileType] = useState<'movies' | 'tvshows' | ''>('')
  const [displayName, setDisplayName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [ffprobeAvailable, setFfprobeAvailable] = useState<boolean | null>(null)

  // Library detection state
  const [libraries, setLibraries] = useState<DetectedLibrary[]>([])
  const [isDetecting, setIsDetecting] = useState(false)
  const [isAdding, setIsAdding] = useState(false)
  const [isSingleLibrary, setIsSingleLibrary] = useState(false)

  // Check FFprobe availability on mount
  useEffect(() => {
    checkFFprobe()
  }, [])

  const checkFFprobe = async () => {
    try {
      const available = await window.electronAPI.ffprobeIsAvailable()
      setFfprobeAvailable(available)
    } catch {
      setFfprobeAvailable(false)
    }
  }

  const handleSelectFolder = async () => {
    try {
      const result = await window.electronAPI.localSelectFolder()
      if (!result.cancelled && result.folderPath) {
        setFolderPath(result.folderPath)
        setSingleFilePath('')
        setSingleFileType('')
        setError(null)
        setLibraries([])
        setIsSingleLibrary(false)

        // Auto-set display name from folder name
        const folderName = result.folderPath.split(/[/\\]/).pop() || 'Local Folder'
        setDisplayName(folderName)

        // Check if the folder itself is a known media type
        const folderMediaType = detectMediaType(folderName)

        if (folderMediaType !== 'unknown') {
          // The folder itself is a media library (e.g., "Movies" or "TV Shows")
          setIsSingleLibrary(true)
          setLibraries([{
            name: folderName,
            path: result.folderPath,
            suggestedType: folderMediaType,
            selectedType: folderMediaType,
            enabled: true,
          }])
        } else {
          // Detect subfolders
          await detectSubfolders(result.folderPath)
        }
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to select folder')
    }
  }

  const handleSelectVideoFile = async () => {
    try {
      const result = await window.electronAPI.localSelectVideoFile()
      if (!result.cancelled && result.filePath) {
        setSingleFilePath(result.filePath)
        setSingleFileType('')
        setFolderPath('')
        setLibraries([])
        setError(null)
        setIsSingleLibrary(false)
        // The actual file is preserved; the display name is only a user-editable label.
        setDisplayName((result.filePath.split(/[/\\]/).pop() || '').replace(/\.[^.]+$/, ''))
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to select video file')
    }
  }

  const detectSubfolders = async (path: string) => {
    setIsDetecting(true)
    setError(null)

    try {
      const result = await window.electronAPI.localDetectSubfolders(path)

      if (result.error) {
        setError(result.error)
        return
      }

      if (result.subfolders.length === 0) {
        setError('No subfolders found. Select a folder containing media libraries (e.g., Movies, TV Shows, Music folders).')
        return
      }

      // Convert to DetectedLibrary with user-editable fields
      const detected: DetectedLibrary[] = result.subfolders.map(sf => ({
        name: sf.name,
        path: sf.path,
        suggestedType: sf.suggestedType,
        selectedType: sf.suggestedType === 'unknown' ? 'movies' : sf.suggestedType,
        // Auto-enable folders with known types
        enabled: sf.suggestedType !== 'unknown',
      }))

      setLibraries(detected)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to detect subfolders')
    } finally {
      setIsDetecting(false)
    }
  }

  const handleAdd = async () => {
    if (!displayName.trim()) {
      setError('Please enter a display name')
      return
    }

    const enabledLibraries = libraries.filter(lib => lib.enabled)
    if (singleFilePath ? !singleFileType : enabledLibraries.length === 0) {
      setError(singleFilePath ? 'Select the video media type' : 'Please select at least one library')
      return
    }
    setIsAdding(true)
    setError(null)

    try {
      const name = displayName.trim()
      const result = singleFilePath && singleFileType
        ? await window.electronAPI.localAddSingleFileSource({ filePath: singleFilePath, displayName: name, mediaType: singleFileType })
        : isSingleLibrary && enabledLibraries.length === 1
          ? await window.electronAPI.localAddSource({ folderPath: enabledLibraries[0].path, displayName: name, mediaType: enabledLibraries[0].selectedType })
          : await window.electronAPI.localAddSourceWithLibraries({ folderPath, displayName: name,
            libraries: enabledLibraries.map(lib => ({ name: lib.name, path: lib.path, mediaType: lib.selectedType, enabled: true })),
          })
      await refreshSources()
      const sourceId = result.source_id
      const sourceLibraries = await window.electronAPI.sourcesGetLibraries(sourceId)
      if (singleFilePath && (sourceLibraries.length !== 1 || sourceLibraries[0].id !== singleFileType)) {
        throw new Error('Exclusive file source did not return its one configured library')
      }
      for (const srcLib of sourceLibraries) {
        try {
          const taskType = srcLib.type === 'music' ? 'music-scan' : 'library-scan'
          await window.electronAPI.taskQueueAddTask({ type: taskType, label: `Scan ${srcLib.name} (${name})`, sourceId, libraryId: srcLib.id })
        } catch (err) {
          if (singleFilePath) throw err
          console.error('Failed to queue library scan:', err)
        }
      }

      onSuccess()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to add source')
    } finally {
      setIsAdding(false)
    }
  }

  const toggleLibrary = (index: number) => {
    setLibraries(prev => prev.map((lib, i) =>
      i === index ? { ...lib, enabled: !lib.enabled } : lib
    ))
  }

  const setLibraryType = (index: number, type: 'movies' | 'tvshows' | 'music') => {
    setLibraries(prev => prev.map((lib, i) =>
      i === index ? { ...lib, selectedType: type } : lib
    ))
  }

  const handleSelectAll = () => {
    setLibraries(prev => prev.map(lib => ({ ...lib, enabled: true })))
  }

  const handleDeselectAll = () => {
    setLibraries(prev => prev.map(lib => ({ ...lib, enabled: false })))
  }

  const getTypeIcon = (type: 'movies' | 'tvshows' | 'music' | 'unknown') => {
    switch (type) {
      case 'movies': return <Film className="w-4 h-4" />
      case 'tvshows': return <Tv className="w-4 h-4" />
      case 'music': return <Music className="w-4 h-4" />
      default: return <HelpCircle className="w-4 h-4" />
    }
  }

  const enabledCount = libraries.filter(lib => lib.enabled).length
  const hasLibraries = libraries.length > 0

  return (
    <div className="space-y-3">
      {/* Back button */}
      <Button
        onClick={onBack}
        variant="tertiary"
        size="sm"
      >
        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
        </svg>
        Back
      </Button>

      {/* FFprobe warning */}
      {ffprobeAvailable === false && (
        <div className="p-2 rounded bg-amber-500/10 border border-amber-500/20">
          <p className="text-caption text-amber-500">
            FFprobe is not installed. Quality data will be limited without file analysis.
          </p>
        </div>
      )}

      {/* Folder selection */}
      <div className="space-y-1">
        <label className="text-caption text-muted-foreground">Folder</label>
        <div className="flex gap-2">
          <Input
            type="text"
            value={folderPath}
            readOnly
            placeholder="Select a folder..."
            inputSize="sm"
            className="flex-1"
          />
          <Button
            onClick={handleSelectFolder}
            disabled={isDetecting}
            variant="primary"
            size="sm"
            loading={isDetecting}
          >
            {isDetecting ? 'Detecting...' : 'Browse'}
          </Button>
        </div>
      </div>

      {/* Exclusive file selection: it does not detect or scan sibling folders. */}
      <div className="space-y-1">
        <label className="text-caption text-muted-foreground">Or one video file</label>
        <div className="flex gap-2">
          <Input type="text" value={singleFilePath} readOnly placeholder="Select one video..." inputSize="sm" className="flex-1" />
          <Button onClick={handleSelectVideoFile} variant="primary" size="sm" disabled={isAdding || isDetecting}>Browse file</Button>
        </div>
        {!!singleFilePath && <>
          <Select aria-label="Video media type" inputSize="sm" value={singleFileType}
            onChange={e => setSingleFileType(e.target.value as 'movies' | 'tvshows' | '')}>
            <option value="">Choose media type</option>
            <option value="movies">Movie</option>
            <option value="tvshows">TV episode</option>
          </Select>
          <p className="text-caption text-muted-foreground">Only this file is registered and scanned; other files remain untouched.</p>
        </>}
      </div>

      {/* Display name */}
      {(hasLibraries || !!singleFilePath) && (
        <div className="space-y-1">
          <label className="text-caption text-muted-foreground">Display Name</label>
          <Input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="My Media Library"
            inputSize="sm"
          />
        </div>
      )}

      {/* Library selection */}
      {hasLibraries && !isSingleLibrary && (
        <>
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-label font-medium">Select Libraries</h3>
              <p className="text-caption text-muted-foreground">
                Found {libraries.length} subfolders
              </p>
            </div>
            <div className="flex gap-2 text-caption">
              <Button variant="tertiary" size="sm" onClick={handleSelectAll}>
                Select all
              </Button>
              <span className="text-muted-foreground">|</span>
              <Button variant="tertiary" size="sm" onClick={handleDeselectAll}>
                Deselect all
              </Button>
            </div>
          </div>

          <div className="space-y-1.5 max-h-64 overflow-y-auto">
            {libraries.map((lib, index) => (
              <div
                key={lib.path}
                className={`flex items-center gap-3 p-2.5 rounded-lg border transition-colors ${
                  lib.enabled
                    ? 'bg-primary/5 border-primary/30'
                    : 'bg-muted/30 border-border hover:border-border/80'
                }`}
              >
                {/* Checkbox */}
                <button
                  onClick={() => toggleLibrary(index)}
                  className={`w-5 h-5 rounded border-2 flex items-center justify-center transition-colors shrink-0 ${
                    lib.enabled
                      ? 'bg-primary border-primary'
                      : 'border-muted-foreground hover:border-primary/50'
                  }`}
                >
                  {lib.enabled && (
                    <svg className="w-3 h-3 text-primary-foreground" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                </button>

                {/* Icon */}
                <span className={`shrink-0 ${lib.enabled ? 'text-foreground' : 'text-muted-foreground'}`}>
                  {getTypeIcon(lib.selectedType)}
                </span>

                {/* Name */}
                <span className={`flex-1 text-label truncate ${lib.enabled ? '' : 'text-muted-foreground'}`}>
                  {lib.name}
                </span>

                {/* Type selector */}
                <Select
                  value={lib.selectedType}
                  onChange={(e) => setLibraryType(index, e.target.value as 'movies' | 'tvshows' | 'music')}
                  inputSize="sm"
                >
                  <option value="movies">Movies</option>
                  <option value="tvshows">TV Shows</option>
                  <option value="music">Music</option>
                </Select>
              </div>
            ))}
          </div>

          <p className="text-caption text-muted-foreground">
            Assign each folder a media type. Only selected folders will be scanned.
          </p>
        </>
      )}

      {/* Single library message */}
      {hasLibraries && isSingleLibrary && (
        <div className="p-3 rounded-lg bg-primary/5 border border-primary/30">
          <div className="flex items-center gap-3">
            <span className="text-foreground">
              {getTypeIcon(libraries[0].selectedType)}
            </span>
            <div className="flex-1">
              <p className="text-label font-medium">{libraries[0].name}</p>
              <p className="text-caption text-muted-foreground">
                Detected as {libraries[0].selectedType === 'movies' ? 'Movies' : libraries[0].selectedType === 'tvshows' ? 'TV Shows' : 'Music'} library
              </p>
            </div>
            <Select
              value={libraries[0].selectedType}
              onChange={(e) => setLibraryType(0, e.target.value as 'movies' | 'tvshows' | 'music')}
              inputSize="sm"
            >
              <option value="movies">Movies</option>
              <option value="tvshows">TV Shows</option>
              <option value="music">Music</option>
            </Select>
          </div>
        </div>
      )}

      {/* Info box - only show when no folder selected */}
      {!hasLibraries && !singleFilePath && !error && (
        <div className="p-2 rounded bg-muted/50 border border-border/50">
          <p className="text-caption text-muted-foreground">
            Select a folder containing your media libraries. Muximality will auto-detect subfolders named Movies, TV Shows, Music, etc. and let you choose which to include.
          </p>
        </div>
      )}

      {/* Error message */}
      {error && (
        <div className="p-2 rounded bg-destructive/10 border border-destructive/20">
          <p className="text-caption text-destructive">{error}</p>
        </div>
      )}

      {/* Add button */}
      {(hasLibraries || !!singleFilePath) && (
        <Button
          onClick={handleAdd}
          disabled={isAdding || (singleFilePath ? !singleFileType : enabledCount === 0)}
          variant="primary"
          loading={isAdding}
          className="w-full"
        >
          {isAdding
            ? 'Adding...'
            : singleFilePath
              ? 'Add this video file'
              : enabledCount === 0
              ? 'Select at least one library'
              : isSingleLibrary
                ? 'Add library'
                : `Add ${enabledCount} ${enabledCount === 1 ? 'library' : 'libraries'}`
          }
        </Button>
      )}
    </div>
  )
}
