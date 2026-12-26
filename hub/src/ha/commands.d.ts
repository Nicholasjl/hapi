export type ClusterStatus = {
    primary: { nodeId: string; term: number } | null
    state: { term: number; lastPrimary: string; inSync: string[]; switchoverTo: string | null } | null
}

export function readClusterStatus(dataDir: string): Promise<ClusterStatus>
export function switchPrimary(dataDir: string, targetNodeId: string): Promise<ClusterStatus>
export function runGateway(dataDir: string): Promise<void>
