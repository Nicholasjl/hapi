import chalk from 'chalk'
import { configuration } from '@/configuration'
import type { CommandDefinition } from './types'

const USAGE = `Usage:
  hapi hub-cluster status               Show the primary and the nodes that can take over
  hapi hub-cluster switchover <node>    Move the primary role to another node`

export const hubClusterCommand: CommandDefinition = {
    name: 'hub-cluster',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        const [action, targetNodeId] = commandArgs
        const { readClusterStatus, switchPrimary } = await import('hapi-hub/ha/commands')
        try {
            if (action === 'status') {
                console.log(JSON.stringify(await readClusterStatus(configuration.happyHomeDir), null, 2))
            } else if (action === 'switchover' && targetNodeId) {
                const { primary } = await switchPrimary(configuration.happyHomeDir, targetNodeId)
                console.log(`${targetNodeId} is primary for term ${primary?.term}`)
            } else {
                console.log(USAGE)
                process.exitCode = action === undefined || action === '--help' ? 0 : 1
            }
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : error)
            process.exitCode = 1
        }
    }
}

export const hubGatewayCommand: CommandDefinition = {
    name: 'hub-gateway',
    requiresRuntimeAssets: false,
    run: async () => {
        const { runGateway } = await import('hapi-hub/ha/commands')
        try {
            await runGateway(configuration.happyHomeDir)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : error)
            process.exitCode = 1
        }
    }
}
