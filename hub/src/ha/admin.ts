import { loadHaConfig, readTlsMaterial } from './config'
import { Coordinator, type ClusterView } from './coordinator'
import { EtcdClient } from './etcdClient'

const REQUEST_TIMEOUT_MS = 5_000
const SWITCHOVER_TIMEOUT_MS = 60_000

function openCoordinator(dataDir: string): Coordinator {
    const config = loadHaConfig(dataDir)
    if (!config) throw new Error('This hub is not part of a cluster (no ha.json)')
    const etcd = new EtcdClient(config.etcdEndpoints, REQUEST_TIMEOUT_MS, readTlsMaterial(config.tls))
    return new Coordinator(etcd, config.clusterId, config.nodeId)
}

export async function readClusterStatus(dataDir: string): Promise<ClusterView> {
    return await openCoordinator(dataDir).view()
}

/** Move the primary role to `targetNodeId` and wait until it took over. */
export async function switchPrimary(dataDir: string, targetNodeId: string): Promise<ClusterView> {
    const coordinator = openCoordinator(dataDir)
    await coordinator.requestSwitchover(targetNodeId)
    const deadline = Date.now() + SWITCHOVER_TIMEOUT_MS
    while (Date.now() < deadline) {
        const view = await coordinator.view()
        if (view.primary?.nodeId === targetNodeId) return view
        if (view.primary && view.state?.switchoverTo === null) {
            throw new Error(`${targetNodeId} did not catch up, ${view.primary.nodeId} stays primary`)
        }
        await Bun.sleep(500)
    }
    throw new Error(`${targetNodeId} did not take over within ${SWITCHOVER_TIMEOUT_MS / 1000} seconds`)
}
