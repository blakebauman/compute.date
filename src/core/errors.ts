export type ComputeErrorCode = 'syntax' | 'range' | 'zone' | 'calendar';

/**
 * A user-facing failure: the expression or its options were wrong.
 * `position` is a zero-based index into the expression, when one applies.
 */
export class ComputeError extends Error {
  override readonly name = 'ComputeError';
  readonly code: ComputeErrorCode;
  readonly position: number | undefined;

  constructor(code: ComputeErrorCode, message: string, position?: number) {
    super(message);
    this.code = code;
    this.position = position;
  }
}
