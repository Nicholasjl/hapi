import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { ReplicatedFile } from './replicationLog'

/**
 * Hub files that must follow the database to a standby: scratchlist
 * attachments, shared settings, and the identity a client already trusts.
 */

const SETTINGS_FILE = 'settings.json'
const ATTACHMENTS_DIRECTORY = 'scratchlist-attachments'
const IDENTITY_FILES = ['jwt-secret.json', 'hub-id.json', 'owner-id.json']

/** Settings that describe one machine. Each node keeps its own. */
const NODE_LOCAL_SETTINGS = [
    'machineId',
    'machineIdConfirmedByServer',
    'runnerAutoStartWhenRunningHappy',
    'listenHost',
    'listenPort',
    'fcmServiceAccountPath',
    'apnsKeyP8Path'
]

let recorder: { dataDir: string; append: (file: ReplicatedFile) => void } | null = null

/** Set while this process is the primary of a cluster. */
export function setReplicatedFileRecorder(next: typeof recorder): void {
    recorder = next
}

/** Call after writing or removing a hub file. Does nothing outside a cluster. */
export function recordReplicatedFile(absolutePath: string): void {
    if (!recorder) return
    const path = relative(resolve(recorder.dataDir), resolve(absolutePath)).split(sep).join('/')
    if (!isReplicatedPath(path)) return
    recorder.append(readReplicatedFile(recorder.dataDir, path))
}

export function listReplicatedFiles(dataDir: string): string[] {
    const attachmentsRoot = join(dataDir, ATTACHMENTS_DIRECTORY)
    const attachments = existsSync(attachmentsRoot)
        ? readdirSync(attachmentsRoot, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => relative(dataDir, join(entry.parentPath, entry.name)).split(sep).join('/'))
        : []
    return [SETTINGS_FILE, ...IDENTITY_FILES].filter((name) => existsSync(join(dataDir, name))).concat(attachments)
}

export function readReplicatedFile(dataDir: string, path: string): ReplicatedFile {
    const absolutePath = resolveReplicatedPath(dataDir, path)
    if (!existsSync(absolutePath)) return { path, data: null }
    if (path !== SETTINGS_FILE) return { path, data: readFileSync(absolutePath).toString('base64') }
    const settings = JSON.parse(readFileSync(absolutePath, 'utf8')) as Record<string, unknown>
    for (const key of NODE_LOCAL_SETTINGS) delete settings[key]
    return { path, data: Buffer.from(JSON.stringify(settings)).toString('base64') }
}

export function applyReplicatedFile(dataDir: string, file: ReplicatedFile): void {
    const absolutePath = resolveReplicatedPath(dataDir, file.path)
    if (file.data === null) {
        rmSync(absolutePath, { recursive: true, force: true })
        return
    }
    const content = Buffer.from(file.data, 'base64')
    writeDurably(absolutePath, file.path === SETTINGS_FILE ? mergeSettings(absolutePath, content) : content)
}

function mergeSettings(absolutePath: string, incoming: Buffer): Buffer {
    const settings = JSON.parse(incoming.toString('utf8')) as Record<string, unknown>
    const local = existsSync(absolutePath)
        ? JSON.parse(readFileSync(absolutePath, 'utf8')) as Record<string, unknown>
        : {}
    for (const key of NODE_LOCAL_SETTINGS) {
        if (key in local) settings[key] = local[key]
    }
    return Buffer.from(JSON.stringify(settings, null, 2))
}

function writeDurably(absolutePath: string, content: Buffer): void {
    mkdirSync(dirname(absolutePath), { recursive: true, mode: 0o700 })
    const temporaryPath = `${absolutePath}.replica-tmp`
    const descriptor = openSync(temporaryPath, 'w', 0o600)
    try {
        let written = 0
        while (written < content.length) written += writeSync(descriptor, content, written)
        fsyncSync(descriptor)
    } finally {
        closeSync(descriptor)
    }
    renameSync(temporaryPath, absolutePath)
}

function isReplicatedPath(path: string): boolean {
    return path === SETTINGS_FILE || IDENTITY_FILES.includes(path) || path.startsWith(`${ATTACHMENTS_DIRECTORY}/`)
}

function resolveReplicatedPath(dataDir: string, path: string): string {
    const root = resolve(dataDir)
    const absolutePath = resolve(root, path)
    const normalized = relative(root, absolutePath).split(sep).join('/')
    if (normalized !== path || !isReplicatedPath(path)) throw new Error(`Not a replicated file: ${path}`)
    return absolutePath
}
