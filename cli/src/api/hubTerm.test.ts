import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const testConfiguration = vi.hoisted(() => ({ happyHomeDir: '' }))
vi.mock('@/configuration', () => ({ configuration: testConfiguration }))
vi.mock('@/ui/logger', () => ({ logger: { warn: vi.fn(), debug: vi.fn() } }))

import { followNewestHub } from './hubTerm'

function connect(onClusterHub?: () => void) {
    const handlers = new Map<string, (data?: unknown) => void>()
    const closeTransport = vi.fn()
    const socket = {
        on: (event: string, handler: (data?: unknown) => void) => { handlers.set(event, handler) },
        io: { engine: { close: closeTransport } }
    }
    const isNewest = followNewestHub(socket as unknown as Parameters<typeof followNewestHub>[0], onClusterHub)
    return {
        isNewest,
        closeTransport,
        hello: (term: number, clusterId = 'main') => handlers.get('hub-cluster')!({ clusterId, term }),
        disconnect: () => handlers.get('disconnect')!()
    }
}

beforeEach(() => {
    testConfiguration.happyHomeDir = mkdtempSync(join(tmpdir(), 'hapi-hub-term-'))
})

afterEach(() => {
    rmSync(testConfiguration.happyHomeDir, { recursive: true, force: true })
})

describe('followNewestHub', () => {
    it('accepts commands from a hub outside a cluster', () => {
        expect(connect().isNewest()).toBe(true)
    })

    it('leaves a hub whose term was already replaced', () => {
        connect().hello(5)
        const onClusterHub = vi.fn()
        const late = connect(onClusterHub)
        late.hello(4)
        expect(late.closeTransport).toHaveBeenCalledTimes(1)
        expect(onClusterHub).not.toHaveBeenCalled()
    })

    it('stops obeying when another process meets a newer primary', () => {
        const first = connect()
        first.hello(1)
        expect(first.isNewest()).toBe(true)
        connect().hello(2)
        expect(first.isNewest()).toBe(false)
        expect(first.closeTransport).toHaveBeenCalledTimes(1)

        first.disconnect()
        first.hello(2)
        expect(first.isNewest()).toBe(true)
    })

    it('keeps terms of different clusters apart', () => {
        connect().hello(9, 'other')
        const session = connect()
        session.hello(1)
        expect(session.isNewest()).toBe(true)
    })
})
