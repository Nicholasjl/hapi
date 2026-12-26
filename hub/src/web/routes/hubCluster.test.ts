import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import { createHubClusterRoutes } from './hubCluster'

function request(namespace: string, describeCluster?: Parameters<typeof createHubClusterRoutes>[0]) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createHubClusterRoutes(describeCluster))
    return app.request('/api/hub-cluster')
}

describe('GET /api/hub-cluster', () => {
    it('returns the cluster, or null for a single hub', async () => {
        const cluster = { autoFailover: false, nodes: [{ id: 'a', name: 'Deck', role: 'primary' as const }], votes: null }
        expect(await (await request('default', async () => cluster)).json()).toEqual({ cluster })
        expect(await (await request('default')).json()).toEqual({ cluster: null })
    })

    it('is limited to the hub owner', async () => {
        expect((await request('guest')).status).toBe(403)
    })
})
