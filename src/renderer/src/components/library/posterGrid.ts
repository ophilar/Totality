const posterWidths: Record<number, number> = {
  1: 120, 2: 140, 3: 160, 4: 180, 5: 200, 6: 240, 7: 300
}

/** The existing user scale controls desktop and tablet poster grids. */
export function posterGridStyle(scale: number, isMobile: boolean, isTablet: boolean): { gridTemplateColumns: string } | undefined {
  if (isMobile) return undefined
  const width = posterWidths[scale] || posterWidths[5]
  return {
    gridTemplateColumns: isTablet
      ? `repeat(auto-fill, minmax(min(100%, ${width}px), 1fr))`
      : `repeat(auto-fill, ${width}px)`,
  }
}
