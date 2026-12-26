import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const tlsSchema = z.object({
    certFile: z.string().min(1),
    keyFile: z.string().min(1),
    caFile: z.string().min(1)
}).strict()

const haConfigSchema = z.object({
    clusterId: z.string().regex(/^[\w-]+$/),
    nodeId: z.string().regex(/^[\w-]+$/),
    /** Names shown to users, by node id. */
    nodeNames: z.record(z.string(), z.string().min(1)).default({}),
    /** Shared by every node. Authenticates replication requests. */
    secret: z.string().min(32),
    /** Replication endpoint of this node. */
    listenHost: z.string().default('127.0.0.1'),
    listenPort: z.number().int().min(0).max(65535),
    /** How this node reaches the replication endpoint of each other node, in order of preference. */
    peers: z.record(z.string(), z.array(z.url()).min(1)),
    /** Client certificate for the replication endpoints and etcd; server certificate for `listenPort`. */
    tls: tlsSchema.optional(),
    etcdEndpoints: z.array(z.url()).min(1),
    /** The only node allowed to become primary when the cluster has no recorded state. */
    bootstrapNodeId: z.string(),
    /** When false, a new primary is only elected by an explicit switchover. */
    autoFailover: z.boolean().default(false),
    leaseTtlMs: z.number().int().min(1_000).default(15_000),
    /** Stop writing after this long without a confirmed lease renewal. */
    fenceAfterMs: z.number().int().min(500).default(10_000),
    /** Continue without the standby after it has not confirmed a write for this long. */
    ackTimeoutMs: z.number().int().min(100).default(3_000)
}).strict().refine((config) => config.fenceAfterMs < config.leaseTtlMs, {
    message: 'fenceAfterMs must be shorter than leaseTtlMs'
})

export type HaConfig = z.infer<typeof haConfigSchema>

export type HaTlsMaterial = { cert: string; key: string; ca: string }

/** Null when this hub is not part of a cluster. */
export function loadHaConfig(dataDir: string): HaConfig | null {
    const path = join(dataDir, 'ha.json')
    if (!existsSync(path)) return null
    const parsed = haConfigSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    if (!parsed.success) throw new Error(`Invalid ${path}: ${z.prettifyError(parsed.error)}`)
    return parsed.data
}

export function readTlsMaterial(tls: HaConfig['tls']): HaTlsMaterial | undefined {
    if (!tls) return undefined
    return {
        cert: readFileSync(tls.certFile, 'utf8'),
        key: readFileSync(tls.keyFile, 'utf8'),
        ca: readFileSync(tls.caFile, 'utf8')
    }
}
