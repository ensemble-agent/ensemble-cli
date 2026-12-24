export const EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  CONNECTION: 4,
  CANCELLED: 5,
  INTERRUPTED: 130,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number = EXIT.ERROR) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export class UsageError extends CliError {
  constructor(message: string) {
    super(message, EXIT.USAGE);
    this.name = 'UsageError';
  }
}

export class AuthError extends CliError {
  constructor(message: string) {
    super(message, EXIT.AUTH);
    this.name = 'AuthError';
  }
}

export class ConnectionError extends CliError {
  constructor(message: string) {
    super(message, EXIT.CONNECTION);
    this.name = 'ConnectionError';
  }
}

export class ApiError extends CliError {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, exitCode?: number) {
    super(message, exitCode ?? (status === 401 ? EXIT.AUTH : EXIT.ERROR));
    this.name = 'ApiError';
    this.status = status;
  }
}
