// Builds an isolated environment (fixtures, config, data dir) for tests. Never touches ./data.
import fs from 'node:fs';
import path from 'node:path';
import { writeFixtures } from '../fixtures/make-fixtures.ts';

export const APP_ROOT = path.resolve(import.meta.dirname, '../..');
export const TMP = path.join(APP_ROOT, 'tests/.tmp');

export function fixtureEnv(name: string, opts: { fresh?: boolean; fixtures?: string } = {}): Record<string, string> {
  const base = path.join(TMP, name);
  const fx = opts.fixtures ?? path.join(base, 'fixtures');
  if (opts.fresh !== false) fs.rmSync(base, { recursive: true, force: true });
  if (!fs.existsSync(path.join(fx, 'models'))) writeFixtures(fx);
  return {
    FORMROOM_DATA_DIR: path.join(base, 'data'),
    FORMROOM_CONFIG_DIR: path.join(fx, 'config'),
    FORMROOM_SOURCES: `fixtures|Fixture Garden|${path.join(fx, 'models')}|${path.join(fx, 'images')}`,
    FORMROOM_OWNER_PASSWORD: 'test-owner-pass',
    FORMROOM_SECRET: 'test-secret-0123456789',
    FORMROOM_SHOW_LOCAL: '1',
    FORMROOM_TEST_HOOKS: '1',
    FORMROOM_MAX_UPLOAD_MB: '64',
  };
}

export const REAL_VR_MODELS = 'D:\\3D-Projection\\3D_assets\\VR-Plant-Treatment';
export const REAL_VR_IMAGES = 'D:\\3D-Projection\\Images\\VR-Plant-Treatment';

export function realEnv(name: string): Record<string, string> {
  const base = path.join(TMP, name);
  fs.rmSync(base, { recursive: true, force: true });
  return {
    FORMROOM_DATA_DIR: path.join(base, 'data'),
    FORMROOM_CONFIG_DIR: path.join(APP_ROOT, 'config'),
    FORMROOM_SOURCES: `vr-plant-treatment|Plant Treatment VR|${REAL_VR_MODELS}|${REAL_VR_IMAGES}`,
    FORMROOM_OWNER_PASSWORD: 'test-owner-pass',
    FORMROOM_SECRET: 'test-secret-0123456789',
    FORMROOM_SHOW_LOCAL: '1',
  };
}

export function applyEnv(env: Record<string, string>): void {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
}