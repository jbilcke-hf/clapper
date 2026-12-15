import { expect, test } from 'vitest'
import {
  extractBase64Image,
  formatComfyUiError,
  getComfyUiClientId,
  pickComfyUiAssets,
} from './comfyUiHelpers'

test('getComfyUiClientId respects a configured id', () => {
  expect(getComfyUiClientId('my-client-id')).toBe('my-client-id')
  expect(getComfyUiClientId('  my-client-id  ')).toBe('my-client-id')
})

test('getComfyUiClientId generates an id instead of throwing when unset', () => {
  // the default setting is an empty string, which used to make every
  // local ComfyUI generation fail with "Missing client id"
  for (const unset of ['', '   ', null, undefined]) {
    const id = getComfyUiClientId(unset)
    expect(typeof id).toBe('string')
    expect(id.length).toBeGreaterThan(0)
  }
})

test('pickComfyUiAssets prefers videos for video workflows', () => {
  const output = { videos: ['v.mp4'], gifs: ['g.gif'], images: ['i.png'] }
  expect(pickComfyUiAssets(output, true)).toEqual(['v.mp4'])
  expect(pickComfyUiAssets(output, false)).toEqual(['i.png'])
})

test('pickComfyUiAssets falls back instead of crashing on missing arrays', () => {
  // a video workflow whose output node only saved images
  expect(pickComfyUiAssets({ images: ['i.png'] }, true)).toEqual(['i.png'])
  expect(pickComfyUiAssets({ videos: ['v.mp4'] }, false)).toEqual(['v.mp4'])
  // empty arrays are truthy and must not block the fallback
  expect(
    pickComfyUiAssets({ videos: [], gifs: [], images: ['i.png'] }, true)
  ).toEqual(['i.png'])
  expect(pickComfyUiAssets({}, true)).toEqual([])
  expect(pickComfyUiAssets(null, false)).toEqual([])
  expect(pickComfyUiAssets(undefined, true)).toEqual([])
})

test('extractBase64Image handles data URLs, plain base64 and missing images', () => {
  expect(extractBase64Image('data:image/png;base64,QUJD')).toBe('QUJD')
  expect(extractBase64Image('QUJD')).toBe('QUJD')
  expect(extractBase64Image('')).toBeUndefined()
  expect(extractBase64Image(null)).toBeUndefined()
  expect(extractBase64Image(undefined)).toBeUndefined()
})

test('formatComfyUiError produces a showable message', () => {
  expect(formatComfyUiError(new Error('node 3 failed'))).toBe('node 3 failed')
  expect(formatComfyUiError('plain failure')).toBe('plain failure')
  expect(formatComfyUiError({ node: 3 })).toBe('{"node":3}')
})
