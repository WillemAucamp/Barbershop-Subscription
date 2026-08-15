export class HttpError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function assert(condition: unknown, err: HttpError): asserts condition {
  if (!condition) throw err;
}
