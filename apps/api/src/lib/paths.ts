import fs from 'node:fs';
import path from 'node:path';

/** Walks up from this file until `rel` exists (works from src/ in dev and dist/ in production). */
export function findUp(rel: string, start = __dirname): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, rel);
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error(`Cannot locate ${rel} relative to ${start}`);
}
