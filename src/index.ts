/**
 * compute.date Worker entry point.
 *
 *   /mcp              Model Context Protocol endpoint (stateless Streamable HTTP)
 *   /schedules[/:id]  scheduled webhooks (API key required)
 *   /<expression>     date math as a URL
 *
 * The cron trigger runs the schedule watchdog, a no-op unless SCHEDULE_REDUNDANCY=on.
 */
import type { AppEnv } from './env';
import { handleComputeRequest } from './http/handler';
import { createMcpEndpoint } from './mcp';
import { logEvent, requestId } from './observability';
import { handleScheduleRequest } from './schedule/api';
import { runWatchdog } from './schedule/service';

export { ScheduledWebhook } from './schedule/object';
export { ScheduleQuota } from './schedule/quota';

// Bindings are stable for the life of an isolate, so the MCP handler is built once.
let mcpEndpoint: ((request: Request) => Promise<Response>) | undefined;

/** Pages render no scripts, images, or frames, so the policy allows almost nothing. */
const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** Adds security headers to every response; HTML gets a strict CSP and frame protection. */
export function withSecurityHeaders(response: Response): Response {
	// Responses from fetch handlers can have immutable headers, so copy before editing.
	const secured = new Response(response.body, response);
	const headers = secured.headers;
	headers.set('x-content-type-options', 'nosniff');
	headers.set('referrer-policy', 'no-referrer');
	if (headers.get('content-type')?.startsWith('text/html')) {
		headers.set('content-security-policy', HTML_CSP);
		headers.set('x-frame-options', 'DENY');
	}
	return secured;
}

async function route(request: Request, env: AppEnv, url: URL): Promise<Response> {
	if (url.pathname === '/mcp') {
		mcpEndpoint ??= createMcpEndpoint(env);
		return mcpEndpoint(request);
	}
	if (url.pathname === '/schedules' || url.pathname.startsWith('/schedules/')) {
		return handleScheduleRequest(request, env, url);
	}
	if (env.RATE_LIMIT_PUBLIC) {
		const client = request.headers.get('cf-connecting-ip') ?? 'unknown';
		if (!(await env.RATE_LIMIT_PUBLIC.limit({ key: client })).success) {
			logEvent(env, 'rate_limited', { surface: 'url' });
			return new Response('Too many requests. Slow down and try again in a minute.\n', {
				status: 429,
				headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '60' },
			});
		}
	}
	return handleComputeRequest(request);
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		let response: Response;
		try {
			response = await route(request, env, url);
		} catch (error) {
			// Unexpected failures: log the detail, return only a correlatable id.
			const id = requestId(request);
			logEvent(
				env,
				'unhandled_error',
				{ requestId: id, path: url.pathname, detail: error instanceof Error ? (error.stack ?? error.message) : String(error) },
				'error',
			);
			const headers = { 'cache-control': 'no-store', 'x-request-id': id };
			response =
				url.pathname === '/mcp' || url.pathname.startsWith('/schedules')
					? Response.json({ error: { message: 'internal error', requestId: id } }, { status: 500, headers })
					: new Response(`Internal error (request ${id}).\n`, {
							status: 500,
							headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
						});
		}
		return withSecurityHeaders(response);
	},

	async scheduled(_controller, env): Promise<void> {
		await runWatchdog(env);
	},
} satisfies ExportedHandler<AppEnv>;
