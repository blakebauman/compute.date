import { createHash } from 'node:crypto';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const sha256 = (key: string): string => createHash('sha256').update(key).digest('hex');

/** Test-only API keys. Each test area uses its own tenant so quotas do not interact. */
const keys = [
  { id: 'writer', sha256: sha256('writer-key'), scopes: ['schedule:read', 'schedule:write'], tenant: 'acme' },
  { id: 'reader', sha256: sha256('reader-key'), scopes: ['schedule:read'], tenant: 'acme' },
  { id: 'rotated', sha256: sha256('rotated-key'), scopes: ['schedule:read', 'schedule:write'], tenant: 'acme' },
  { id: 'other', sha256: sha256('other-key'), scopes: ['schedule:read', 'schedule:write'] },
  { id: 'quota', sha256: sha256('quota-key'), scopes: ['schedule:read', 'schedule:write'] },
];

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          SCHEDULER_TOKEN: 'legacy-token',
          SCHEDULER_KEYS: JSON.stringify(keys),
          SIGNING_SECRET: 'current-secret',
          SIGNING_SECRET_PREVIOUS: 'previous-secret',
          MAX_PENDING_SCHEDULES: '3',
        },
      },
    }),
  ],
  test: {
    include: ['test-workers/**/*.test.ts'],
    setupFiles: ['./test-workers/setup.ts'],
  },
});
