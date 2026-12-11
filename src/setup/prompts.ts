import * as p from '@clack/prompts';

/** Unwrap a clack prompt result, exiting cleanly on Ctrl+C / Esc. */
export function ensure<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel('Setup cancelled.');
    process.exit(0);
  }
  return value as T;
}
