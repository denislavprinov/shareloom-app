// How much of a model is already on this machine, in the catalogue's GB. Pure: the IPC import is a type only.
import type { CatalogueModel } from '../catalogue/catalogue'
import type { ModelFile } from '../ipc/commands'

/** Bytes to the catalogue's decimal GB; the probe's freeDiskGB stays GiB. */
export const bytesToGB = (bytes: number): number => bytes / 1e9

export function modelIsHere(files: Pick<ModelFile, 'modelId' | 'complete'>[], modelId: string): boolean {
  return files.some((f) => f.modelId === modelId && f.complete)
}

/** A complete file counts as the model's whole sizeGB (only a sha256 match names it .gguf); else the part's GB, at most sizeGB; else 0. */
export function modelOnDiskGB(files: Pick<ModelFile, 'modelId' | 'bytes' | 'complete'>[], model: Pick<CatalogueModel, 'id' | 'sizeGB'>): number {
  if (modelIsHere(files, model.id)) return model.sizeGB
  const part = files.find((f) => f.modelId === model.id)
  return part ? Math.min(bytesToGB(part.bytes), model.sizeGB) : 0
}
