export type CliErrorCode = 'USAGE' | 'LOGIN_REQUIRED' | 'LOGIN_INTERACTIVE_REQUIRED' | 'NOT_FOUND' | 'ERROR';

export class CliError extends Error {
  code: CliErrorCode;
  exitCode: number;

  constructor(code: CliErrorCode, message: string, exitCode: number) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function usageError(message: string): CliError {
  return new CliError('USAGE', message, 2);
}

export function notFoundError(message: string): CliError {
  return new CliError('NOT_FOUND', message, 4);
}

export function loginRequiredError(message: string): CliError {
  return new CliError('LOGIN_REQUIRED', message, 3);
}

export function toCliError(err: unknown): CliError {
  if (err instanceof CliError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new CliError('ERROR', message, 1);
}
