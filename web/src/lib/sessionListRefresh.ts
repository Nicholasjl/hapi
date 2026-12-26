import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from './query-keys'

/** Pause between two list requests. The hub spends tens of milliseconds on each. */
const REFRESH_GAP_MS = 1_000

type Refresh = { requestedAgain: boolean }
const running = new WeakMap<QueryClient, Refresh>()

/**
 * Refetch the session list after an event that changed it.
 *
 * A reconnect replays every missed event. The hub finishes each list request
 * even when the browser gave up on it, so one request per event stalls the hub
 * for seconds. Events that arrive during a request share one more after it.
 */
export function refreshSessionList(client: QueryClient): void {
    const current = running.get(client)
    if (current) {
        current.requestedAgain = true
        return
    }
    const refresh: Refresh = { requestedAgain: false }
    running.set(client, refresh)
    void client.invalidateQueries({ queryKey: queryKeys.sessions })
        .catch(() => {})
        .then(() => new Promise((resolve) => setTimeout(resolve, REFRESH_GAP_MS)))
        .then(() => {
            running.delete(client)
            if (refresh.requestedAgain) refreshSessionList(client)
        })
}