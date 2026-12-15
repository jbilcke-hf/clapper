/**
 * Pure helpers for the local ComfyUI provider.
 *
 * These were extracted from `index.ts` so the failure modes that used to
 * break local ComfyUI generation can be unit-tested without a running
 * ComfyUI server:
 *
 * - an empty `comfyUiClientId` setting (the default) threw
 *   `Missing client id for "ComfyUI"` before generation even started;
 * - `getAssetPaths` crashed with "cannot read properties of undefined"
 *   when a workflow output had no `videos`/`gifs`/`images` array
 *   (e.g. a video workflow whose output node only saved images);
 * - the IMAGE input assumed `prompts.video.image` was always a
 *   `data:...;base64,...` string;
 * - pipeline failures were only `console.log`ged, so users saw a
 *   generic "no output" error instead of the actual ComfyUI error.
 */

/**
 * ComfyUI only uses the client id to route websocket messages for a
 * session, so users should not have to invent one in settings.
 * Respect a configured id, otherwise generate one.
 */
export function getComfyUiClientId(configured?: string | null): string {
  const trimmed = configured?.trim()
  if (trimmed) {
    return trimmed
  }
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return `clapper-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export type ComfyUiOutput = {
  images?: unknown[]
  videos?: unknown[]
  gifs?: unknown[]
  [key: string]: unknown
}

/**
 * Pick the asset list for a workflow output, preferring the kind that
 * matches the workflow category but falling back to whatever the
 * output node actually produced. Empty arrays do not block fallback
 * (an empty array is truthy, which is how the old `a || b || c`
 * chain could return nothing even when images existed).
 */
export function pickComfyUiAssets(
  output: ComfyUiOutput | null | undefined,
  isVideoWorkflow: boolean
): unknown[] {
  if (!output || typeof output !== 'object') {
    return []
  }
  const candidates = isVideoWorkflow
    ? [output.videos, output.gifs, output.images]
    : [output.images, output.videos, output.gifs]
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate
    }
  }
  return []
}

/**
 * Extract the base64 payload from a data URL, tolerating plain
 * base64 strings and missing images instead of throwing.
 */
export function extractBase64Image(
  image?: string | null
): string | undefined {
  if (!image) {
    return undefined
  }
  const marker = ';base64,'
  const index = image.indexOf(marker)
  return index >= 0 ? image.slice(index + marker.length) : image
}

/** Turn an unknown ComfyUI failure into a message worth showing. */
export function formatComfyUiError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  if (typeof error === 'string') {
    return error
  }
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}
