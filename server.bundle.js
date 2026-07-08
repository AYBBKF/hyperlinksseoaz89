/**
 * HYPERLINKS SEO MCP Server — single-file bundle for direct VPS/Docker
 * deployment (no build step, no GitHub required). Functionally identical to
 * the modular hyperlinks-seo-mcp-server-pro project (server.js + lib/* +
 * routes/*), just merged into one file for a self-contained Docker Compose
 * deploy. Only Firebase Admin credentials are read from process.env; every
 * website's WordPress API token is read from Firestore per request.
 */

import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

/* -------------------------------------------------------------------- */
/* Firebase / Firestore                                                  */
/* -------------------------------------------------------------------- */

const WEBSITES_COLLECTION = 'websites';
const APPROVED_STATUS = 'approved';

function getDb() {
	if (getApps().length === 0) {
		const projectId = process.env.FIREBASE_PROJECT_ID;
		const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
		const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');

		if (!projectId || !clientEmail || !privateKey) {
			throw new Error('Missing Firebase credentials. Please set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY.');
		}

		initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
	}

	if (process.env.FIRESTORE_DATABASE_ID) {
		return getFirestore(process.env.FIRESTORE_DATABASE_ID);
	}
	return getFirestore();
}

function sanitizeWebsite(doc) {
	const data = doc.data() || {};
	return {
		id: doc.id,
		websiteName: data.websiteName ?? null,
		websiteUrl: data.websiteUrl ?? null,
		status: data.status ?? null,
		mcpConnected: Boolean(data.mcpConnected),
		pluginVersion: data.pluginVersion ?? null,
		dr: data.dr ?? null,
		da: data.da ?? null,
		organicTraffic: data.organicTraffic ?? null,
		creditsPerPost: data.creditsPerPost ?? null,
		language: data.language ?? null,
		country: data.country ?? null,
		niche: data.niche ?? null
	};
}

async function listApprovedWebsites() {
	const db = getDb();
	const snapshot = await db.collection(WEBSITES_COLLECTION).where('status', '==', APPROVED_STATUS).get();
	return snapshot.docs.map(sanitizeWebsite);
}

async function getWebsiteSanitized(websiteId) {
	const db = getDb();
	const doc = await db.collection(WEBSITES_COLLECTION).doc(websiteId).get();
	if (!doc.exists) return null;
	return sanitizeWebsite(doc);
}

async function getWebsiteWithToken(websiteId) {
	const db = getDb();
	const doc = await db.collection(WEBSITES_COLLECTION).doc(websiteId).get();
	if (!doc.exists) return null;
	const data = doc.data() || {};
	return {
		id: doc.id,
		websiteName: data.websiteName ?? null,
		websiteUrl: data.websiteUrl ?? null,
		apiToken: data.apiToken ?? null,
		status: data.status ?? null
	};
}

function isApproved(website) {
	return Boolean(website) && website.status === APPROVED_STATUS;
}

async function updateWebsiteMeta(websiteId, fields) {
	const db = getDb();
	await db
		.collection(WEBSITES_COLLECTION)
		.doc(websiteId)
		.set({ ...fields, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
}

/* -------------------------------------------------------------------- */
/* WordPress REST client                                                 */
/* -------------------------------------------------------------------- */

const REQUEST_TIMEOUT_MS = 15000;

async function callWordPress(websiteUrl, apiToken, path, options = {}) {
	const baseUrl = (websiteUrl || '').replace(/\/+$/, '');
	const url = `${baseUrl}${path}`;

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

	try {
		const response = await fetch(url, {
			...options,
			signal: controller.signal,
			headers: {
				'Content-Type': 'application/json',
				'X-Hyperlinks-SEO-Token': apiToken,
				...(options.headers || {})
			}
		});

		let data;
		try {
			data = await response.json();
		} catch (err) {
			data = { message: 'Non-JSON response from WordPress site.' };
		}

		return { ok: response.ok, status: response.status, data };
	} catch (err) {
		if (err.name === 'AbortError') {
			return { ok: false, status: 0, data: { message: `Request timed out after ${REQUEST_TIMEOUT_MS}ms.` } };
		}
		return { ok: false, status: 0, data: { message: err.message || 'Network error contacting WordPress site.' } };
	} finally {
		clearTimeout(timeout);
	}
}

function checkStatus(websiteUrl, apiToken) {
	return callWordPress(websiteUrl, apiToken, '/wp-json/hyperlinks-seo/v1/status', { method: 'GET' });
}

function createPost(websiteUrl, apiToken, payload) {
	return callWordPress(websiteUrl, apiToken, '/wp-json/hyperlinks-seo/v1/create-post', {
		method: 'POST',
		body: JSON.stringify(payload)
	});
}

function updatePost(websiteUrl, apiToken, postId, payload) {
	return callWordPress(websiteUrl, apiToken, `/wp-json/hyperlinks-seo/v1/update-post/${encodeURIComponent(postId)}`, {
		method: 'PUT',
		body: JSON.stringify(payload)
	});
}

function deletePost(websiteUrl, apiToken, postId) {
	return callWordPress(websiteUrl, apiToken, `/wp-json/hyperlinks-seo/v1/delete-post/${encodeURIComponent(postId)}`, {
		method: 'DELETE'
	});
}

function listPosts(websiteUrl, apiToken, query = {}) {
	const params = new URLSearchParams();
	if (query.page) params.set('page', String(query.page));
	if (query.perPage) params.set('per_page', String(query.perPage));
	if (query.status) params.set('status', query.status);
	const qs = params.toString();
	const path = `/wp-json/hyperlinks-seo/v1/list-posts${qs ? `?${qs}` : ''}`;
	return callWordPress(websiteUrl, apiToken, path, { method: 'GET' });
}

/* -------------------------------------------------------------------- */
/* Validation schemas                                                    */
/* -------------------------------------------------------------------- */

const websiteId = z.string().min(1).describe('The Firestore document id of the website.');
const postStatus = z.enum(['draft', 'publish']).default('draft').describe('Whether to save the post as a draft or publish it immediately.');
const tags = z.union([z.array(z.string()), z.string()]).optional().describe('Optional tags, as an array of strings or a comma-separated string.');

const listWebsitesInputSchema = {};
const getWebsiteInputSchema = { website_id: websiteId };
const checkConnectionInputSchema = { website_id: websiteId };
const createBlogPostInputSchema = {
	website_id: websiteId,
	title: z.string().min(1).describe('Post title.'),
	content: z.string().min(1).describe('Full HTML post content. Must contain backlink_url and anchor_text somewhere inside it.'),
	status: postStatus,
	backlink_url: z.string().url().describe('The backlink URL that must appear inside content.'),
	anchor_text: z.string().min(1).describe('The anchor text that must appear inside content.'),
	category: z.string().optional().describe('Optional category name.'),
	tags
};
const updatePostInputSchema = {
	website_id: websiteId,
	post_id: z.union([z.string(), z.number()]).describe('The WordPress post ID to update.'),
	title: z.string().min(1).optional(),
	content: z.string().min(1).optional(),
	status: z.enum(['draft', 'publish']).optional(),
	backlink_url: z.string().url().optional(),
	anchor_text: z.string().min(1).optional(),
	category: z.string().optional(),
	tags
};
const deletePostInputSchema = {
	website_id: websiteId,
	post_id: z.union([z.string(), z.number()]).describe('The WordPress post ID to delete.')
};
const listPostsInputSchema = {
	website_id: websiteId,
	page: z.number().int().min(1).default(1),
	per_page: z.number().int().min(1).max(100).default(10),
	status: z.enum(['draft', 'publish', 'any']).default('any')
};

/* -------------------------------------------------------------------- */
/* Rate limiter (in-memory, per website_id)                              */
/* -------------------------------------------------------------------- */

const DEFAULT_MAX_REQUESTS = Number(process.env.TOOL_RATE_LIMIT_MAX || 30);
const DEFAULT_WINDOW_MS = Number(process.env.TOOL_RATE_LIMIT_WINDOW_MS || 60_000);
const buckets = new Map();

setInterval(() => {
	const now = Date.now();
	for (const [key, bucket] of buckets.entries()) {
		if (now - bucket.windowStart > DEFAULT_WINDOW_MS * 2) buckets.delete(key);
	}
}, 5 * 60_000).unref();

function checkRateLimit(key, options = {}) {
	const max = options.max ?? DEFAULT_MAX_REQUESTS;
	const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
	const now = Date.now();
	let bucket = buckets.get(key);
	if (!bucket || now - bucket.windowStart >= windowMs) {
		bucket = { windowStart: now, count: 0 };
		buckets.set(key, bucket);
	}
	bucket.count += 1;
	if (bucket.count > max) {
		return { allowed: false, retryAfterMs: windowMs - (now - bucket.windowStart) };
	}
	return { allowed: true, retryAfterMs: 0 };
}

/* -------------------------------------------------------------------- */
/* MCP tools                                                             */
/* -------------------------------------------------------------------- */

function toolError(message) {
	return { content: [{ type: 'text', text: message }], isError: true };
}

function toolSuccess(text, structured) {
	return { content: [{ type: 'text', text }], structuredContent: structured };
}

function enforceRateLimit(action, websiteId) {
	const result = checkRateLimit(`${action}:${websiteId}`);
	if (!result.allowed) {
		const retryAfterSeconds = Math.ceil(result.retryAfterMs / 1000);
		return toolError(`Rate limit exceeded for this website. Please retry in ${retryAfterSeconds}s.`);
	}
	return null;
}

async function loadApprovedWebsiteOrError(websiteId) {
	const website = await getWebsiteWithToken(websiteId);
	if (!website) return { error: toolError(`No website found with id "${websiteId}".`) };
	if (!isApproved(website)) return { error: toolError(`Website "${websiteId}" is not approved. Current status: ${website.status ?? 'unknown'}.`) };
	if (!website.apiToken) return { error: toolError(`Website "${websiteId}" has no API token on file. Ask the site owner to reconnect the HYPERLINKS SEO plugin.`) };
	return { website };
}

function registerHyperlinksSeoTools(server) {
	server.registerTool(
		'list_websites',
		{
			title: 'List approved HYPERLINKS SEO websites',
			description: 'Returns every approved website connected to HYPERLINKS SEO. Never includes the API token. Use this to discover which website_id to pass to the other tools.',
			inputSchema: listWebsitesInputSchema
		},
		async () => {
			try {
				const websites = await listApprovedWebsites();
				const summary = websites.map((site) => ({
					website_id: site.id,
					website_name: site.websiteName,
					website_url: site.websiteUrl,
					dr: site.dr,
					organic_traffic: site.organicTraffic,
					niche: site.niche,
					language: site.language
				}));
				return toolSuccess(`Found ${summary.length} approved website(s).`, { websites: summary });
			} catch (err) {
				return toolError(`Failed to list websites: ${err.message}`);
			}
		}
	);

	server.registerTool(
		'get_website',
		{
			title: 'Get HYPERLINKS SEO website details',
			description: 'Returns full details for a single website by id. Never includes the API token.',
			inputSchema: getWebsiteInputSchema
		},
		async ({ website_id }) => {
			try {
				const website = await getWebsiteSanitized(website_id);
				if (!website) return toolError(`No website found with id "${website_id}".`);
				return toolSuccess(`Website "${website.websiteName ?? website_id}" details retrieved.`, website);
			} catch (err) {
				return toolError(`Failed to get website: ${err.message}`);
			}
		}
	);

	server.registerTool(
		'check_connection',
		{
			title: 'Check HYPERLINKS SEO plugin connection',
			description: 'Verifies the WordPress site is reachable and the stored API token is valid.',
			inputSchema: checkConnectionInputSchema
		},
		async ({ website_id }) => {
			const { website, error } = await loadApprovedWebsiteOrError(website_id);
			if (error) return error;

			const result = await checkStatus(website.websiteUrl, website.apiToken);

			if (!result.ok) {
				await updateWebsiteMeta(website_id, { mcpConnected: false }).catch(() => {});
				return toolError(`Connection check failed (HTTP ${result.status}): ${result.data && result.data.message ? result.data.message : JSON.stringify(result.data)}`);
			}

			const pluginVersion = result.data.plugin_name ? result.data.plugin_version ?? null : null;

			await updateWebsiteMeta(website_id, {
				mcpConnected: true,
				...(result.data.plugin_version ? { pluginVersion: result.data.plugin_version } : {})
			}).catch(() => {});

			return toolSuccess(`Website "${website.websiteName ?? website_id}" is connected.`, {
				connected: true,
				plugin_version: pluginVersion,
				site_name: result.data.site_name ?? null,
				website_url: result.data.website ?? website.websiteUrl
			});
		}
	);

	server.registerTool(
		'create_blog_post',
		{
			title: 'Create a WordPress blog post with a backlink',
			description: 'Creates a blog post on an approved website. The content must literally contain both backlink_url and anchor_text (e.g. as an <a> tag), or the WordPress site will reject the request.',
			inputSchema: createBlogPostInputSchema
		},
		async ({ website_id, ...payload }) => {
			const { website, error } = await loadApprovedWebsiteOrError(website_id);
			if (error) return error;

			const limited = enforceRateLimit('create_blog_post', website_id);
			if (limited) return limited;

			const result = await createPost(website.websiteUrl, website.apiToken, payload);

			if (!result.ok) {
				return toolError(`Post creation failed (HTTP ${result.status}): ${result.data && result.data.message ? result.data.message : JSON.stringify(result.data)}`);
			}

			return toolSuccess(`Post created on "${website.websiteName ?? website_id}": ${result.data.post_url}`, {
				post_id: result.data.post_id,
				post_url: result.data.post_url,
				status: result.data.status
			});
		}
	);

	server.registerTool(
		'delete_post',
		{
			title: 'Delete a WordPress post',
			description: 'Deletes (trashes) a post on an approved website by post_id.',
			inputSchema: deletePostInputSchema
		},
		async ({ website_id, post_id }) => {
			const { website, error } = await loadApprovedWebsiteOrError(website_id);
			if (error) return error;

			const limited = enforceRateLimit('delete_post', website_id);
			if (limited) return limited;

			const result = await deletePost(website.websiteUrl, website.apiToken, post_id);

			if (!result.ok) {
				return toolError(`Post deletion failed (HTTP ${result.status}): ${result.data && result.data.message ? result.data.message : JSON.stringify(result.data)}`);
			}

			return toolSuccess(`Post ${post_id} deleted on "${website.websiteName ?? website_id}".`, {
				post_id: result.data.post_id ?? post_id,
				status: result.data.status ?? 'deleted'
			});
		}
	);

	server.registerTool(
		'update_post',
		{
			title: 'Update a WordPress post',
			description: 'Updates one or more fields of an existing post on an approved website. If both content and backlink_url/anchor_text are supplied, the WordPress site will validate that the backlink and anchor text are present in the new content.',
			inputSchema: updatePostInputSchema
		},
		async ({ website_id, post_id, ...payload }) => {
			const { website, error } = await loadApprovedWebsiteOrError(website_id);
			if (error) return error;

			const limited = enforceRateLimit('update_post', website_id);
			if (limited) return limited;

			const fieldsToUpdate = Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined));

			const result = await updatePost(website.websiteUrl, website.apiToken, post_id, fieldsToUpdate);

			if (!result.ok) {
				return toolError(`Post update failed (HTTP ${result.status}): ${result.data && result.data.message ? result.data.message : JSON.stringify(result.data)}`);
			}

			return toolSuccess(`Post ${post_id} updated on "${website.websiteName ?? website_id}".`, {
				post_id: result.data.post_id ?? post_id,
				post_url: result.data.post_url,
				status: result.data.status
			});
		}
	);

	server.registerTool(
		'list_posts',
		{
			title: 'List WordPress posts',
			description: 'Lists recent posts on an approved website, with pagination and status filtering.',
			inputSchema: listPostsInputSchema
		},
		async ({ website_id, page, per_page, status }) => {
			const { website, error } = await loadApprovedWebsiteOrError(website_id);
			if (error) return error;

			const result = await listPosts(website.websiteUrl, website.apiToken, { page, perPage: per_page, status });

			if (!result.ok) {
				return toolError(`Listing posts failed (HTTP ${result.status}): ${result.data && result.data.message ? result.data.message : JSON.stringify(result.data)}`);
			}

			return toolSuccess(`Found ${(result.data.posts || []).length} post(s) on "${website.websiteName ?? website_id}".`, result.data);
		}
	);
}

/* -------------------------------------------------------------------- */
/* Express app / Streamable HTTP MCP route                               */
/* -------------------------------------------------------------------- */

const PORT = Number(process.env.PORT || 3000);

for (const key of ['FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY']) {
	if (!process.env[key]) {
		console.error(`Missing required environment variable: ${key}`);
		process.exit(1);
	}
}

function buildServer() {
	const server = new McpServer({ name: 'hyperlinks-seo-mcp-server', version: '2.1.0' });
	registerHyperlinksSeoTools(server);
	return server;
}

function jsonRpcMethodNotAllowed(res) {
	res.writeHead(405, { 'Content-Type': 'application/json' }).end(
		JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null })
	);
}

const app = createMcpExpressApp({ host: '0.0.0.0' });
app.use(helmet());
app.use(express.json({ limit: '2mb' }));

const globalLimiter = rateLimit({
	windowMs: Number(process.env.HTTP_RATE_LIMIT_WINDOW_MS || 60_000),
	max: Number(process.env.HTTP_RATE_LIMIT_MAX || 120),
	standardHeaders: true,
	legacyHeaders: false,
	message: { jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests. Please slow down.' }, id: null }
});
app.use(globalLimiter);

app.get('/health', (req, res) => {
	res.status(200).json({ status: 'ok', service: 'hyperlinks-seo-mcp-server', timestamp: new Date().toISOString() });
});

app.post('/mcp', async (req, res) => {
	try {
		const server = buildServer();
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		await server.connect(transport);
		await transport.handleRequest(req, res, req.body);
		res.on('close', () => {
			transport.close();
			server.close();
		});
	} catch (err) {
		console.error('Error handling MCP request:', err);
		if (!res.headersSent) {
			res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
		}
	}
});
app.get('/mcp', (req, res) => jsonRpcMethodNotAllowed(res));
app.delete('/mcp', (req, res) => jsonRpcMethodNotAllowed(res));

app.listen(PORT, () => {
	console.log(`HYPERLINKS SEO MCP server listening on port ${PORT}`);
	console.log(`MCP endpoint: http://localhost:${PORT}/mcp`);
	console.log(`Health check: http://localhost:${PORT}/health`);
});

function shutdown(signal) {
	console.log(`Received ${signal}, shutting down.`);
	process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
