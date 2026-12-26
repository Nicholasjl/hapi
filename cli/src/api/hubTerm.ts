import type { ClientToServerEvents, HubClusterHello, ServerToClientEvents } from '@hapi/protocol'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Socket } from 'socket.io-client'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'

/**
 * Highest primary term this machine has seen, per hub cluster. Shared by every
 * hapi process through a file, so none of them obeys a hub that was replaced.
 */
function termFile(clusterId: string): string {
    return join(configuration.happyHomeDir, 'hub-terms', encodeURIComponent(clusterId))
}

function highestTerm(clusterId: string): number {
    const path = termFile(clusterId)
    return existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0
}

/** False when a newer primary exists. Remembers `hello.term` otherwise. */
function acceptHubTerm(hello: HubClusterHello): boolean {
    const highest = highestTerm(hello.clusterId)
    if (hello.term < highest) return false
    if (hello.term > highest) {
        const path = termFile(hello.clusterId)
        mkdirSync(join(configuration.happyHomeDir, 'hub-terms'), { recursive: true })
        const temporaryPath = `${path}.${process.pid}.tmp`
        writeFileSync(temporaryPath, String(hello.term))
        renameSync(temporaryPath, path)
    }
    return true
}

/**
 * Keep `socket` from following a hub that is no longer the primary. Returns
 * a check to run before obeying a command: another process on this machine may
 * have met a newer primary since this socket connected.
 */
export function followNewestHub(
    socket: Socket<ServerToClientEvents, ClientToServerEvents>,
    onClusterHub?: () => void
): () => boolean {
    let current: HubClusterHello | null = null
    const leaveReplacedHub = (hello: HubClusterHello) => {
        logger.warn(`[API] Hub term ${hello.term} was replaced, reconnecting`)
        // Closing the transport, unlike disconnect(), keeps automatic reconnection.
        socket.io.engine.close()
    }

    socket.on('disconnect', () => { current = null })
    socket.on('hub-cluster', (hello) => {
        if (!acceptHubTerm(hello)) {
            leaveReplacedHub(hello)
            return
        }
        current = hello
        onClusterHub?.()
    })
    return () => {
        if (current === null || current.term >= highestTerm(current.clusterId)) return true
        leaveReplacedHub(current)
        return false
    }
}
