import { getErrorMessage } from '../utils/errorUtils'

/** A bad candidate is distinct from a failed measurement system. */
export class CandidateMeasurementError extends Error {
  constructor(cause: unknown) {
    super(getErrorMessage(cause), { cause })
    this.name = 'CandidateMeasurementError'
  }
}
