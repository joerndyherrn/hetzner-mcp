/** Error returned by a Hetzner API (non-2xx response). */
export class HetznerApiError extends Error {
  override readonly name = "HetznerApiError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly operationId: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Local error: unknown operation, missing parameter or missing credentials. */
export class HetznerClientError extends Error {
  override readonly name = "HetznerClientError";
}
