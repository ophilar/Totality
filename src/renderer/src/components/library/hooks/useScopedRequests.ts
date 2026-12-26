import { useCallback, useEffect, useMemo, useRef } from 'react'
import { beginScopedRequest, invalidateScopedRequests } from './scopedRequest'

/** Scope request ownership to a stable selection/filter identity. */
export function useScopedRequests<K>(key: unknown): (kind: K) => () => boolean {
  const scope = useMemo(() => ({ key, requests: new Map<K, number>() }), [key])
  const current = useRef(scope.requests)
  current.current = scope.requests
  useEffect(() => () => invalidateScopedRequests(scope.requests), [scope])
  return useCallback((kind: K) => beginScopedRequest(current, scope.requests, kind), [scope])
}
