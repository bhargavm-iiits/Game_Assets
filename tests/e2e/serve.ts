// Test server launcher used by Playwright's webServer:
//   node tests/e2e/serve.ts fixtures 3101   isolated DB + deterministic fixtures
//   node tests/e2e/serve.ts real 3102       isolated DB + the real VR collection (read-only), if present
import fs from 'node:fs';
import { fixtureEnv, realEnv, applyEnv, REAL_VR_MODELS } from '../helpers/env.ts';

const [mode = 'fixtures', port = '3101'] = process.argv.slice(2);
if (mode === 'real') {
  applyEnv(realEnv(`e2e-real-${port}`));
  if (!fs.existsSync(REAL_VR_MODELS)) process.env.FORMROOM_SOURCES = 'none|None|Z:\\formroom-missing-root';
} else {
  applyEnv(fixtureEnv(`e2e-${port}`));
}
process.env.PORT = port;
process.env.FORMROOM_IMPORT_ON_START = '1';
await import('../../src/server/index.ts');