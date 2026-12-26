export class PanasonicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PanasonicError';
  }
}

/** The access token was not accepted; logging in again may help. */
export class TokenRejectedError extends PanasonicError {
  constructor(message: string, public readonly httpStatus: number) {
    super(message);
    this.name = 'TokenRejectedError';
  }
}

/** Panasonic refuses to talk to us; more requests would only prolong it. */
export class RequestBlockedError extends PanasonicError {
  constructor(message: string) {
    super(message);
    this.name = 'RequestBlockedError';
  }
}
