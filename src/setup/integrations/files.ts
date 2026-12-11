import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  applyEdits,
  modify,
  parse as parseJsonc,
  type ParseError,
} from 'jsonc-parser';

/**
 * Reads an existing JSON/JSONC config. Missing files behave like "{}"; files
 * that exist but are not a JSON object throw instead of being clobbered.
 */
export async function readJsonObject(file: string): Promise<string> {
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return '{}';
  }
  if (!text.trim()) return '{}';
  const errors: ParseError[] = [];
  const value = parseJsonc(text, errors, { allowTrailingComma: true }) as unknown;
  if (
    errors.length > 0 ||
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    throw new Error(`${file} is not a valid JSON/JSONC object; refusing to overwrite it`);
  }
  return text;
}

export function setPath(text: string, path: Array<string | number>, value: unknown): string {
  return applyEdits(
    text,
    modify(text, path, value, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
    }),
  );
}

/** Edits a JSON/JSONC file in place while preserving comments and formatting. */
export async function updateJsonFile(
  file: string,
  update: (text: string) => string,
  mode = 0o600,
): Promise<void> {
  const next = update(await readJsonObject(file));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, next, { encoding: 'utf8', mode });
  if (process.platform !== 'win32') await chmod(file, mode).catch(() => undefined);
}
