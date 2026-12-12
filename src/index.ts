/**
 * compute.date Worker entry point.
 *
 *   /mcp              Model Context Protocol endpoint (stateless Streamable HTTP)
 *   /schedules[/:id]  scheduled webhooks (bearer token required)
 *   /<expression>     date math as a URL
 *
 * The cron trigger runs the schedule watchdog, a no-op unless SCHEDULE_REDUNDANCY=on.
 */
import type { AppEnv } from './env';
import { handleComputeRequest } from './http/handler';
import { createMcpEndpoint } from './mcp';
import { handleScheduleRequest } from './schedule/api';
import { runWatchdog } from './schedule/service';

export { ScheduledWebhook } from './schedule/object';

// Bindings are stable for the life of an isolate, so the MCP handler is built once.
let mcpEndpoint: ((request: Request) => Promise<Response>) | undefined;

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === '/mcp') {
			mcpEndpoint ??= createMcpEndpoint(env);
			return mcpEndpoint(request);
		}
		if (url.pathname === '/schedules' || url.pathname.startsWith('/schedules/')) {
			return handleScheduleRequest(request, env, url);
		}
		return handleComputeRequest(request);
	},

	async scheduled(_controller, env): Promise<void> {
		await runWatchdog(env);
	},
} satisfies ExportedHandler<AppEnv>;
