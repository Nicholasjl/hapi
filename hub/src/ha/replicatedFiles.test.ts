import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    applyReplicatedFile,
    listReplicatedFiles,
    readReplicatedFile,
    recordReplicatedFile,
    setReplicatedFileRecorder
} from './replicatedFiles'
import type { ReplicatedFile } from './replicationLog'

let directory: string
let source: string
let target: string

beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hapi-files-'))
    source = join(directory, 'source')
    target = join(directory, 'target')
    mkdirSync(source)
    mkdirSync(target)
})

afterEach(() => {
    setReplicatedFileRecorder(null)
    rmSync(directory, { recursive: true, force: true })
})

describe('replicated files', () => {
    it('shares settings but leaves machine-specific ones alone', () => {
        writeFileSync(join(source, 'settings.json'), JSON.stringify({ machineId: 'a', listenPort: 1, publicUrl: 'https://new' }))
        writeFileSync(join(target, 'settings.json'), JSON.stringify({ machineId: 'b', publicUrl: 'https://old', corsOrigins: ['x'] }))

        const file = readReplicatedFile(source, 'settings.json')
        expect(Buffer.from(file.data!, 'base64').toString()).toBe('{"publicUrl":"https://new"}')
        applyReplicatedFile(target, file)
        expect(JSON.parse(readFileSync(join(target, 'settings.json'), 'utf8'))).toEqual({ machineId: 'b', publicUrl: 'https://new' })
    })

    it('copies attachments and removes a whole attachment directory', () => {
        const attachments = join(source, 'scratchlist-attachments', 'default', 'session')
        mkdirSync(attachments, { recursive: true })
        const content = Buffer.from([0, 255, 10])
        writeFileSync(join(attachments, 'file.bin'), content)
        writeFileSync(join(source, 'hapi.db'), 'not replicated')

        const paths = listReplicatedFiles(source)
        expect(paths).toEqual(['scratchlist-attachments/default/session/file.bin'])
        applyReplicatedFile(target, readReplicatedFile(source, paths[0]!))
        expect(readFileSync(join(target, paths[0]!))).toEqual(content)

        const recorded: ReplicatedFile[] = []
        setReplicatedFileRecorder({ dataDir: source, append: (file) => recorded.push(file) })
        rmSync(attachments, { recursive: true })
        recordReplicatedFile(attachments)
        expect(recorded).toEqual([{ path: 'scratchlist-attachments/default/session', data: null }])
        applyReplicatedFile(target, recorded[0]!)
        expect(existsSync(join(target, 'scratchlist-attachments', 'default', 'session'))).toBe(false)
    })

    it('rejects paths outside the replicated set', () => {
        for (const path of ['../settings.json', 'ha.json', 'scratchlist-attachments/../hapi.db', '/etc/passwd']) {
            expect(() => applyReplicatedFile(target, { path, data: '' })).toThrow('Not a replicated file')
            expect(() => readReplicatedFile(source, path)).toThrow('Not a replicated file')
        }
    })

    it('records nothing outside a cluster or for other files', () => {
        const recorded: ReplicatedFile[] = []
        writeFileSync(join(source, 'owner-id.json'), '{}')
        recordReplicatedFile(join(source, 'owner-id.json'))
        setReplicatedFileRecorder({ dataDir: source, append: (file) => recorded.push(file) })
        recordReplicatedFile(join(source, 'runner.state.json'))
        recordReplicatedFile(join(directory, 'settings.json'))
        expect(recorded).toEqual([])
    })
})
