import type { AppEnv } from '../src/env';

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
  }
}
