import { ResolveRequest } from '@aitube/clapper-services'
import {
  ClapAssetSource,
  ClapSegmentCategory,
  ClapWorkflowCategory,
  generateSeed,
} from '@aitube/clap'
import { ClapInputValueObject } from '@aitube/clap/dist/types'

import { TimelineSegment } from '@aitube/timeline'

import { BasicCredentials, CallWrapper, ComfyApi } from '@saintno/comfyui-sdk'

import { decodeOutput } from '@/lib/utils/decodeOutput'
import { ClapperComfyUiInputIds } from './types'
import { createPromptBuilder } from './createPromptBuilder'
import { ComfyUIWorkflowApiGraph } from './graph'
import { getMainInputsFromComfyUiWorkflow } from './getMainInputsFromComfyUiWorkflow'

const audioWorkflowCategories = [
  ClapWorkflowCategory.VOICE_GENERATION,
  ClapWorkflowCategory.SOUND_GENERATION,
  ClapWorkflowCategory.MUSIC_GENERATION,
]

export async function resolveSegment(
  request: ResolveRequest
): Promise<TimelineSegment> {
  if (!request.settings.comfyUiClientId) {
    throw new Error(`Missing client id for "ComfyUI"`)
  }

  const segment: TimelineSegment = { ...request.segment }

  const clapWorkflow = {
    [ClapSegmentCategory.IMAGE]: request.settings.imageGenerationWorkflow,
    [ClapSegmentCategory.VIDEO]: request.settings.videoGenerationWorkflow,
    [ClapSegmentCategory.DIALOGUE]: request.settings.voiceGenerationWorkflow,
    [ClapSegmentCategory.SOUND]: request.settings.soundGenerationWorkflow,
    [ClapSegmentCategory.MUSIC]: request.settings.musicGenerationWorkflow,
  }[request.segment.category]

  if (!clapWorkflow) {
    throw new Error(
      `Clapper doesn't support ${request.segment.category} generation for provider "ComfyUI". Please open a pull request with (working code) to solve this!`
    )
  }

  const { positive: positivePrompt, negative: negativePrompt } = (
    {
      [ClapSegmentCategory.DIALOGUE]: request.prompts.voice,
      [ClapSegmentCategory.SOUND]: request.prompts.audio,
      [ClapSegmentCategory.MUSIC]: request.prompts.music,
    } as Record<string, { positive: string; negative: string }>
  )[request.segment.category] || request.prompts.image

  // the stored inputValues might not contain the @clapper/* node mappings
  // (eg. workflows imported before those mappings existed, or hand-made ones);
  // in that case we try to auto-detect them from the workflow graph
  const detectedInputValues = getMainInputsFromComfyUiWorkflow(
    clapWorkflow.data,
    clapWorkflow.category
  ).inputValues

  const inputValues: Record<string, any> = {
    ...(clapWorkflow.inputValues || {}),
  }
  Object.entries(detectedInputValues).forEach(([key, value]) => {
    if (value?.id && !inputValues[key]?.id) {
      inputValues[key] = value
    }
  })

  // a prompt-driven workflow must expose an input where Clapper can inject
  // the segment prompt; video workflows are exempted as they can be
  // image-to-video only (no text prompt involved)
  const requiresPromptInput =
    clapWorkflow.category === ClapWorkflowCategory.IMAGE_GENERATION ||
    (!!positivePrompt &&
      request.segment.category !== ClapSegmentCategory.VIDEO)

  if (requiresPromptInput && !inputValues[ClapperComfyUiInputIds.PROMPT]) {
    throw new Error(
      `This workflow doesn't seem to have an input required by Clapper (e.g. a node with an input called "prompt")`
    )
  }

  if (!inputValues[ClapperComfyUiInputIds.OUTPUT]) {
    throw new Error(
      `This workflow doesn't seem to have a node output required by Clapper (e.g. a 'Save Image' node)`
    )
  }

  const credentials: BasicCredentials = {
    type: 'basic',
    username: request.settings.comfyUiHttpAuthLogin,
    password: request.settings.comfyUiHttpAuthPassword,
  }

  // for API doc please see:
  // https://github.com/tctien342/comfyui-sdk/blob/main/examples/example-t2i.ts
  const api = new ComfyApi(
    request.settings.comfyUiApiUrl || 'http://localhost:8188',
    request.settings.comfyUiClientId,

    // HTTP Auth is optional
    // also in the future, we might support other things (bearer tokens?)
    request.settings.comfyUiHttpAuthLogin
      ? {
          credentials,
        }
      : undefined
  ).init()

  const comfyApiWorkflowPromptBuilder = createPromptBuilder(
    ComfyUIWorkflowApiGraph.fromString(clapWorkflow.data)
  )

  const { inputFields = [] } = clapWorkflow

  inputFields.forEach((inputField) => {
    comfyApiWorkflowPromptBuilder.input(
      inputField.id,
      inputValues[inputField.id]
    )
  })

  const mainInputs = [
    [ClapperComfyUiInputIds.PROMPT, positivePrompt],
    [ClapperComfyUiInputIds.NEGATIVE_PROMPT, negativePrompt],
    [ClapperComfyUiInputIds.WIDTH, request.meta.width],
    [ClapperComfyUiInputIds.HEIGHT, request.meta.height],
    [ClapperComfyUiInputIds.SEED, generateSeed()],
    ...(request.segment.category === ClapSegmentCategory.VIDEO
      ? [
          [
            ClapperComfyUiInputIds.IMAGE,
            request.prompts.video.image?.split(';base64,')?.[1],
          ],
        ]
      : []),
  ]

  mainInputs.forEach((mainInput) => {
    if (
      inputValues[mainInput[0]]?.id &&
      inputValues[mainInput[0]]?.id != ClapperComfyUiInputIds.NULL
    ) {
      comfyApiWorkflowPromptBuilder.input(
        inputValues[mainInput[0]]?.id,
        mainInput[1]
      )
    }
  })

  // Set output
  comfyApiWorkflowPromptBuilder.setOutputNode(
    ClapperComfyUiInputIds.OUTPUT,
    (inputValues[ClapperComfyUiInputIds.OUTPUT] as ClapInputValueObject)
      .id as string
  )

  const pipeline = new CallWrapper(api, comfyApiWorkflowPromptBuilder)
    .onPending(() => console.log('Task is pending'))
    .onStart(() => console.log('Task is started'))
    .onPreview((blob) => console.log(blob))
    .onFinished((data) => {
      console.log('Pipeline finished')
    })
    .onProgress((info) =>
      console.log('Processing node', info.node, `${info.value}/${info.max}`)
    )
    .onFailed((err) => console.log('Task is failed', err))

  const rawOutput = await pipeline.run()

  if (!rawOutput) {
    throw new Error(`failed to run the pipeline (no output)`)
  }

  const getAssetPaths = (rawOutput) => {
    const output = rawOutput[ClapperComfyUiInputIds.OUTPUT] || {}

    // depending on the workflow category, the output node can emit
    // different kinds of assets (images, videos, audio files..)
    const outputKeys =
      clapWorkflow.category === ClapWorkflowCategory.VIDEO_GENERATION
        ? ['videos', 'gifs', 'images']
        : audioWorkflowCategories.includes(clapWorkflow.category)
          ? ['audio', 'audios', 'images', 'videos', 'gifs']
          : ['images', 'gifs', 'videos', 'audio', 'audios']

    for (const key of outputKeys) {
      const assets = output[key]
      if (Array.isArray(assets) && assets.length > 0) {
        return assets.map((asset: any) => api.getPathImage(asset))
      }
    }

    return []
  }
  const assetPaths = getAssetPaths(rawOutput)

  console.log(`assetPaths:`, assetPaths)

  const assetPath = assetPaths[0]
  if (!assetPath) {
    throw new Error(`failed to run the pipeline (no output asset)`)
  }

  // TODO: check what the assetPath looks like exactly
  const assetUrl = await decodeOutput(assetPath)

  console.log(`assetUrl:`, assetPath)
  segment.assetUrl = assetUrl
  segment.assetSourceType = ClapAssetSource.DATA

  // TODO:

  return segment
}
