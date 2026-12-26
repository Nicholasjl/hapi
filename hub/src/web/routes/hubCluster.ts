import type { HubClusterResponse } from '@hapi/protocol/apiTypes'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'

export function createHubClusterRoutes(describeCluster?: () => Promise<HubClusterResponse['cluster']>): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/hub-cluster', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'The hub cluster is only visible to the hub owner' }, 403)
        }
        c.header('Cache-Control', 'no-store')
        const response: HubClusterResponse = { cluster: await describeCluster?.() ?? null }
        return c.json(response)
    })

    return app
}
