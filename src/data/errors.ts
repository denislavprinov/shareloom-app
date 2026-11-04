// The failures the data layer reports by code, so the UI can name them without parsing messages.
export type DataErrorCode = 'loom-full' | 'loom-closed' | 'not-pending' | 'not-found' | 'checks-failed' | 'offer-changed'

export class DataError extends Error {
  readonly code: DataErrorCode

  constructor(code: DataErrorCode, message: string = code) {
    super(message)
    this.name = 'DataError'
    this.code = code
  }
}
