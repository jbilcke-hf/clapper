import { ResolveRequest } from '@aitube/clapper-services'
import {
  ClapSegmentCategory,
  ClapSegmentStatus,
  ClapWorkflow,
  generateSeed,
  getClapAssetSourceType,
} from '@aitube/clap'
import { TimelineSegment } from '@aitube/timeline'
import { decodeOutput } from '@/lib/utils/decodeOutput'
import { getWorkflowInputValues } from '../getWorkflowInputValues'
import { ComfyUIWorkflowApiGraph } from '../comfyui/graph'
import { ClapperComfyUiInputIds } from '../comfyui/types'
import {
  ComfyIcuApiRequestRunWorkflow,
  ComfyIcuApiResponseWorkflowStatus,
} from './types'

export async function pollComfyIcuRun(
  runId: string,
  apiKey: string,
  options: {
    maxTimeoutMs?: number
    pollIntervalMs?: number
  } = {}
): Promise<ComfyIcuApiResponseWorkflowStatus> {
  const maxTimeoutMs = options.maxTimeoutMs ?? 300_000 // 5 minutes default
  const pollIntervalMs = options.pollIntervalMs ?? 2_000
  const startTime = Date.now()

  while (Date.now() - startTime < maxTimeoutMs) {
    const resp = await fetch(`https://comfy.icu/api/v1/runs/${runId}`, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
    })

    if (!resp.ok) {
      throw new Error(
        `Comfy.icu poll failed with status ${resp.status}: ${await resp.text()}`
      )
    }

    const data = (await resp.json()) as ComfyIcuApiResponseWorkflowStatus

    if (data.status === 'COMPLETED') {
      return data
    }

    if (
      data.status === 'FAILED' ||
      data.status === 'CANCELLED' ||
      data.status === 'error'
    ) {
      throw new Error(
        `Comfy.icu run ${runId} terminated with status "${data.status}"`
      )
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs))
  }

  throw new Error(`Comfy.icu run ${runId} timed out after ${maxTimeoutMs}ms`)
}

function getPromptsForRequest(request: ResolveRequest): {
  positive: string
  negative: string
} {
  switch (request.segment.category) {
    case ClapSegmentCategory.SOUND:
      return {
        positive: request.prompts.audio.positive || request.segment.prompt || '',
        negative: request.prompts.audio.negative || '',
      }
    case ClapSegmentCategory.MUSIC:
      return {
        positive: request.prompts.music.positive || request.segment.prompt || '',
        negative: request.prompts.music.negative || '',
      }
    case ClapSegmentCategory.VOICE:
    case ClapSegmentCategory.DIALOGUE:
      return {
        positive: request.prompts.voice.positive || request.segment.prompt || '',
        negative: request.prompts.voice.negative || '',
      }
    default:
      return {
        positive: request.prompts.image.positive || request.segment.prompt || '',
        negative: request.prompts.image.negative || '',
      }
  }
}

function buildComfyIcuPromptPayload(
  clapWorkflow: ClapWorkflow,
  request: ResolveRequest
): string {
  if (!ComfyUIWorkflowApiGraph.isValidWorkflow(clapWorkflow.data)) {
    return clapWorkflow.data
  }

  const graph = ComfyUIWorkflowApiGraph.fromString(clapWorkflow.data)
  const { workflowDefaultValues, workflowValues } =
    getWorkflowInputValues(clapWorkflow)
  const safeWorkflowValues = (workflowValues || {}) as Record<string, any>
  const { positive, negative } = getPromptsForRequest(request)

  for (const field of clapWorkflow.inputFields || []) {
    const val = safeWorkflowValues[field.id] ?? workflowDefaultValues[field.id]
    if (val !== undefined) {
      graph.setInputValue(field.id, val, { ignoreErrors: true })
    }
  }

  const mainInputs: Array<[ClapperComfyUiInputIds, any]> = [
    [ClapperComfyUiInputIds.PROMPT, positive],
    [ClapperComfyUiInputIds.NEGATIVE_PROMPT, negative],
    [ClapperComfyUiInputIds.WIDTH, request.meta.width],
    [ClapperComfyUiInputIds.HEIGHT, request.meta.height],
    [ClapperComfyUiInputIds.SEED, generateSeed()],
    [
      ClapperComfyUiInputIds.IMAGE,
      request.prompts.video?.image?.split(';base64,')?.[1],
    ],
  ]

  for (const [inputId, value] of mainInputs) {
    const mapped = safeWorkflowValues[inputId] as { id?: string } | undefined
    if (mapped?.id && mapped.id !== ClapperComfyUiInputIds.NULL && value !== undefined) {
      graph.setInputValue(mapped.id, value, { ignoreErrors: true })
    }
  }

  return graph.toString()
}

export async function resolveSegment(
  request: ResolveRequest
): Promise<TimelineSegment> {
  if (!request.settings.comfyIcuApiKey) {
    throw new Error(`Missing API key for "Comfy.icu"`)
  }

  const segment: TimelineSegment = { ...request.segment }

  const clapWorkflow = {
    [ClapSegmentCategory.IMAGE]: request.settings.imageGenerationWorkflow,
    [ClapSegmentCategory.VIDEO]: request.settings.videoGenerationWorkflow,
    [ClapSegmentCategory.SOUND]: request.settings.soundGenerationWorkflow,
    [ClapSegmentCategory.VOICE]: request.settings.voiceGenerationWorkflow,
    [ClapSegmentCategory.MUSIC]: request.settings.musicGenerationWorkflow,
    [ClapSegmentCategory.DIALOGUE]: request.settings.voiceGenerationWorkflow,
  }[request.segment.category]

  if (!clapWorkflow || !clapWorkflow.id) {
    throw new Error(
      `The Comfy.icu workflow ID is missing for category "${request.segment.category}"`
    )
  }

  const workflowId = clapWorkflow.id.split('://').pop() || ''
  if (!workflowId) {
    throw new Error(`The Comfy.icu workflow ID could not be parsed`)
  }

  const payload: ComfyIcuApiRequestRunWorkflow = {
    workflow_id: workflowId,
    prompt: buildComfyIcuPromptPayload(clapWorkflow, request),
    files: {},
  }

  const rawResponse = await fetch(
    `https://comfy.icu/api/v1/workflows/${workflowId}/runs`,
    {
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${request.settings.comfyIcuApiKey}`,
      },
      body: JSON.stringify(payload),
      method: 'POST',
    }
  )

  if (!rawResponse.ok) {
    throw new Error(
      `Comfy.icu run submission failed (${rawResponse.status}): ${await rawResponse.text()}`
    )
  }

  const response = await rawResponse.json()
  if (response.status === 'error') {
    throw new Error(response.message || 'Comfy.icu workflow run failed')
  }

  const runId = response.id || response.run_id
  if (!runId) {
    throw new Error(`Comfy.icu did not return a valid run ID`)
  }

  const completedRun = await pollComfyIcuRun(
    runId,
    request.settings.comfyIcuApiKey
  )

  const outputFiles = completedRun.output || []
  const firstOutput = outputFiles[0] as any
  const outputUrl =
    typeof firstOutput === 'string' ? firstOutput : firstOutput?.url
  if (!outputUrl) {
    throw new Error(`Comfy.icu run completed but produced no output files`)
  }

  const assetUrl = await decodeOutput(outputUrl)
  segment.assetUrl = assetUrl
  segment.assetSourceType = getClapAssetSourceType(assetUrl)
  segment.status = ClapSegmentStatus.COMPLETED

  return segment
}
