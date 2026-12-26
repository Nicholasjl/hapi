import { z } from 'zod'
import type { ReplicationEntry } from './replicationLog'

export const PULL_PATH = '/ha/pull'
export const SNAPSHOT_PATH = '/ha/snapshot'
export const FILES_PATH = '/ha/files'
export const STATUS_PATH = '/ha/status'
/** Names the requesting node on requests without a body. */
export const NODE_ID_HEADER = 'x-ha-node'

export const pullRequestSchema = z.object({
    nodeId: z.string(),
    logId: z.string(),
    schema: z.string(),
    /** Last entry the replica has received. The response continues from here. */
    index: z.number().int().nonnegative(),
    term: z.number().int().nonnegative(),
    /** Last entry the replica has applied. Confirms every write up to it. */
    applied: z.number().int().nonnegative(),
    waitMs: z.number().int().nonnegative().max(30_000)
})

export type PullRequest = z.infer<typeof pullRequestSchema>

export type PullResponse = {
    entries: ReplicationEntry[]
    /** Index at which the primary had no transaction open. */
    boundary: number
}

/**
 * Why a replica cannot follow. `diverged` needs a new snapshot, `schema`
 * needs both hubs on the same version, `not-primary` resolves by itself.
 */
export type PullRejection = { error: 'diverged' | 'schema' | 'not-primary' }

export type HaStatus = {
    nodeId: string
    role: 'primary' | 'standby'
    term: number
    index: number
    /** Standby: false while it is rebuilding or cannot follow. */
    healthy: boolean
    /** Primary: whether a standby could take over without losing a confirmed write. */
    replicated: boolean
}
