import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { workspaceRoot } from '../config.ts';

/** Read secrets without modifying process.env or loading unrelated variables into subprocesses. */
export function providerEnv(root = workspaceRoot(), env = process.env): NodeJS.ProcessEnv {
  let text: string;
  try { text = readFileSync(join(root, '.env'), 'utf8'); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return env;
    throw new Error('Cannot read the project .env file');
  }
  return { ...parseEnv(text), ...env };
}
