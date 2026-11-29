import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UnsafeManifestError, validateComposeSafety } from '../src/deployments/planner.js';

interface ComposeSafetyVector {
  name: string;
  valid: boolean;
  compose: string;
}

const vectors = JSON.parse(
  readFileSync(
    resolve(process.cwd(), 'packages/instance-contracts/test-vectors/compose-safety.json'),
    'utf8',
  ),
) as ComposeSafetyVector[];

describe('shared Compose safety vectors', () => {
  for (const vector of vectors) {
    it(vector.name, () => {
      if (vector.valid) {
        expect(() => validateComposeSafety(vector.compose)).not.toThrow();
      } else {
        expect(() => validateComposeSafety(vector.compose)).toThrow(UnsafeManifestError);
      }
    });
  }
});
