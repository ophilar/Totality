import { getErrorMessage } from '../utils/errorUtils'

/** A bad candidate is distinct from a failed measurement system. */
export class CandidateMeasurementError extends Error {
  constructor(cause: unknown) {
    super(getErrorMessage(cause), { cause })
    this.name = 'CandidateMeasurementError'
  }
}

/** Positive evidence from an encoder's explicit hardware capability check.
 * Not a generic process failure or an inferred quality/size observation. */
export class UnsupportedEncoderControlError extends CandidateMeasurementError {
  constructor(cause: unknown) {
    super(cause)
    this.name = 'UnsupportedEncoderControlError'
  }
}
