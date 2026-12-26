/**
 * API URL initialization module
 *
 * Handles HAPI_API_URL initialization with priority:
 * 1. Environment variable (highest - allows temporary override)
 * 2. Settings file (~/.hapi/settings.json)
 * 3. Default value (http://localhost:3006)
 */

import { configuration } from '@/configuration'
import { readSettings } from '@/persistence'

/** Where the active hub URL came from after initializeApiUrl(). */
export type ApiUrlSource = 'env' | 'settings' | 'default'

/**
 * Initialize API URL
 * Must be called before any API operations
 */
export async function initializeApiUrl(): Promise<ApiUrlSource> {
    const settings = await readSettings()

    // The saved direct URL belongs to the saved hub, so an override to another hub must not use it.
    const savedUrl = settings.apiUrl || settings.serverUrl
    if (!process.env.HAPI_API_DIRECT_URL && savedUrl && (process.env.HAPI_API_URL || savedUrl) === savedUrl) {
        configuration._setApiDirectUrl(settings.apiDirectUrl)
    }

    // 1. Environment variable has highest priority (allows temporary override)
    if (process.env.HAPI_API_URL) {
        return 'env'
    }

    // 2. Settings file (new name first, then legacy)
    if (settings.apiUrl) {
        configuration._setApiUrl(settings.apiUrl)
        return 'settings'
    }
    if (settings.serverUrl) {
        // Migrate from legacy field name
        configuration._setApiUrl(settings.serverUrl)
        return 'settings'
    }

    // 3. Default value already set in configuration constructor
    return 'default'
}
