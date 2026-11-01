import { expect, it } from 'vitest'
import { modelIsHere, modelOnDiskGB } from './disk'

const gptOss = { id: 'gpt-oss-20b-mxfp4', sizeGB: 12.1 }
const file = (bytes: number, complete: boolean) => ({ modelId: gptOss.id, bytes, complete })

it('a complete file counts as the whole model', () => expect(modelOnDiskGB([file(12_109_566_624, true)], gptOss)).toBe(12.1))
it('the complete file wins over a part', () => expect(modelOnDiskGB([file(12_109_566_624, true), file(5e8, false)], gptOss)).toBe(12.1))
it('a part counts what it holds', () => expect(modelOnDiskGB([file(3.1e9, false)], gptOss)).toBeCloseTo(3.1))
it('a part never counts more than the model', () => expect(modelOnDiskGB([file(13e9, false)], gptOss)).toBe(12.1))
it('nothing here is 0', () => expect(modelOnDiskGB([{ modelId: 'other', bytes: 9e9, complete: true }], gptOss)).toBe(0))
it('modelIsHere needs the complete file', () => {
  expect(modelIsHere([file(1, true)], gptOss.id)).toBe(true)
  expect(modelIsHere([file(1, false)], gptOss.id)).toBe(false)
})
