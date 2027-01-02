import { buildLibraryStateFlow, buildWishlistLifecycleFlow, type DashboardLifecycleSnapshot } from '@shared/libraryStateFlow'

const LABELS: Record<string, string> = {
  movies: 'Movies', episodes: 'Episodes', flagged: 'Upgrade flagged', notFlagged: 'Not flagged',
  movie: 'Movies', episode: 'Episodes', season: 'Seasons / shows', album: 'Albums', track: 'Tracks',
  missing: 'Missing', upgrade: 'Upgrade', active: 'Active', completed: 'Recorded complete',
}

type Link = { source: string; target: string; value: number }
type Flow = { total: number; counts: Readonly<Record<string, number>>; links: readonly Link[]; columns: readonly (readonly string[])[] }

function Sankey({ title, flow }: { title: string; flow: Flow }) {
  const { total, counts, columns, links } = flow
  const nodes = columns.flat()
  if (!total) return <section aria-label={title}><h3 className="text-xs font-medium">{title}</h3><p className="text-xs text-muted-foreground">No records.</p></section>

  // Every column shares one scale; each edge occupies its exact conserved record width.
  const activeColumns = columns.map(column => column.filter(node => counts[node] > 0))
  const gap = 6, top = 8, maxHeight = 96
  const maxGaps = Math.max(...activeColumns.map(column => Math.max(0, column.length - 1)))
  const scale = (maxHeight - maxGaps * gap) / total
  const position = new Map<string, { x: number; y: number }>()
  activeColumns.forEach((column, col) => {
    let y = top
    const x = 12 + col * 272 / (columns.length - 1)
    for (const node of column) {
      position.set(node, { x, y })
      y += counts[node] * scale + gap
    }
  })
  const incoming = new Map<string, number>(), outgoing = new Map<string, number>()
  const edges = links.filter(link => link.value > 0).map(link => {
    const source = position.get(link.source)!, target = position.get(link.target)!
    const width = link.value * scale
    const sy = source.y + (outgoing.get(link.source) ?? 0)
    const ty = target.y + (incoming.get(link.target) ?? 0)
    outgoing.set(link.source, sy - source.y + width)
    incoming.set(link.target, ty - target.y + width)
    const x0 = source.x + 6, x1 = target.x, mid = (x0 + x1) / 2
    const y0 = sy + width / 2, y1 = ty + width / 2
    return { ...link, width, d: ['M', x0, y0, 'C', mid, y0, mid, y1, x1, y1].join(' ') }
  })
  return (
    <section aria-label={title} className="min-w-0">
      <h3 className="text-xs font-medium">{title} · {total.toLocaleString()} records</h3>
      <svg viewBox="0 0 302 114" className="w-full h-28 text-primary" role="img"
        aria-label={nodes.map(node => LABELS[node] + ': ' + counts[node]).join('; ')}>
        {edges.map(edge => <path key={edge.source + ':' + edge.target} d={edge.d} fill="none" stroke="currentColor"
          strokeWidth={edge.width} strokeOpacity={edge.target === 'flagged' || edge.target === 'active' ? 0.6 : 0.3}>
          <title>{LABELS[edge.source]} → {LABELS[edge.target]}: {edge.value.toLocaleString()}</title>
        </path>)}
        {[...position].map(([node, pos]) => <rect key={node} x={pos.x} y={pos.y} width={6}
          height={counts[node] * scale} fill="currentColor"><title>{LABELS[node]}: {counts[node].toLocaleString()}</title></rect>)}
      </svg>
      {/* Visible, accessible labels remain legible even for very small nodes. */}
      <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
        {columns.map((column, i) => <ul key={i} className="text-[11px] text-muted-foreground min-w-0">
          {column.map(node => <li key={node}>{LABELS[node]}: {counts[node].toLocaleString()}</li>)}
        </ul>)}
      </div>
    </section>
  )
}

export function LibraryLifecycleSankey({ snapshot }: { snapshot: DashboardLifecycleSnapshot }) {
  let inventory, linked, unassigned
  try {
    inventory = buildLibraryStateFlow(snapshot.libraryStats)
    linked = buildWishlistLifecycleFlow(snapshot.wishlist.linked)
    unassigned = buildWishlistLifecycleFlow(snapshot.wishlist.unassigned)
  } catch {
    return <p role="alert" className="text-xs text-destructive">Library lifecycle counts are inconsistent.</p>
  }
  return (
    <details className="bg-sidebar-gradient rounded-2xl shadow-xl px-4 py-2">
      <summary className="cursor-pointer text-xs font-medium">
        Library state and wishlist lifecycle · {inventory.total.toLocaleString()} video records · {snapshot.wishlist.totals.total.toLocaleString()} global wishes
      </summary>
      <div className="max-h-[40vh] overflow-y-auto pt-3">
        <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
          <Sankey title="Current video inventory" flow={{ ...inventory, columns: [['movies', 'episodes'], ['flagged', 'notFlagged']] }} />
          <Sankey title={snapshot.sourceId === null ? 'Wishes linked to any source' : 'Wishes linked to selected source'} flow={linked} />
          <Sankey title="Global unassigned or no longer linked wishes" flow={unassigned} />
        </div>
        {snapshot.wishlist.otherLinkedCount > 0 && (
          <p className="text-[11px] text-muted-foreground mt-2">{snapshot.wishlist.otherLinkedCount.toLocaleString()} wishes linked to other sources are excluded from the selected-source chart.</p>
        )}
        <p className="text-[11px] text-muted-foreground mt-2">
          Inventory is the current enabled-library snapshot, not flagged includes unassessed video records.
          Wishlist charts count retained entries of all ages by their recorded status, not verified acquisition, file replacement or OptimStream optimization.
          Verified historical acquisition and replacement transitions are unavailable.
        </p>
      </div>
    </details>
  )
}
