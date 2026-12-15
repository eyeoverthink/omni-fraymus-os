// Omni Fraymus OS tools/: the tool implementations the gate (core callTool) dispatches to.
// The modules this file re-exports are adapted from Fraymus Ultimate (Apache-2.0, Copyright 2026 Vaughn Scott;
// derived from Project NOMAD); each names its origin in its first line.
/**
 * Contract for every tool here:
 * - The gate validates the arguments against `inputSchema`, decides approvals, writes the call record, then calls
 *   `run(args, ctx)`. A tool never decides an approval and never asks the owner anything.
 * - `effect` is the declared effect class the classifier starts from: "read" | "write" | "model" | "external".
 *   `leavesMachine: true` marks a read that sends data off this machine (a query or a URL).
 * - `run` returns a plain JSON-serialisable result object. Bad input that slipped past the schema is refused with a
 *   result (status "invalid"/"blocked"/"refused") or, for the sandbox, a thrown SandboxError the gate records.
 * - `ctx` carries host configuration, never model input: {signal, searxngUrl, mediaDir, sandbox: {...}, mcp: client}.
 */
import { browseUrl } from './browse.mjs'
import { webSearch, SEARCH_CATEGORIES, TIME_RANGES } from './web_search.mjs'
import { runPython, runShell, LANGUAGES } from './sandbox.mjs'
import { renderVideo, FORMATS, MOTIONS, MAX_SHOTS, MAX_SHOT_SECONDS } from './render_video.mjs'

export * from './browse.mjs'
export {
  webSearch, searchUrl, cleanResults, DEFAULT_SEARXNG_URL, MAX_RESULTS, MAX_SNIPPET, SEARCH_CATEGORIES, TIME_RANGES,
} from './web_search.mjs'
export {
  runSandbox, runPython, runShell, buildDockerArgs, checkNetwork, checkWorkspacePath, dockerAvailable, imagePresent,
  workspaceEnv, SandboxError, DEFAULT_IMAGE, DEFAULT_LIMITS, LIMIT_RANGES, LANGUAGES, SANDBOX_LABEL,
  BLOCKED_POSIX_PREFIXES, BLOCKED_WINDOWS_PREFIXES, SECRET_DIR_NAMES, HARD_OUTPUT_LIMIT,
} from './sandbox.mjs'
export {
  renderVideo, storyboard, filters, buildFfmpegArgs, verifyProbe, mediaName, newMediaName, cleanText, wrapText,
  ffmpegAvailable, FORMATS, MOTIONS, FPS, MAX_SHOTS, MAX_SHOT_SECONDS, MAX_TOTAL_SECONDS, MAX_INPUT_BYTES,
  MAX_OUTPUT_BYTES, RENDER_TIMEOUT_MS, FONT_CANDIDATES, MEDIA_NAME_RE,
} from './render_video.mjs'
export {
  parseMcpConfig, discoverMcp, callMcpTool, createMcpClient, McpHttpSession, mcpToolSchemas, formatMcpResult,
  parseRpcBody, parseSse, qualifiedName, MCP_PROTOCOL_VERSION, MAX_RESULT_CHARS, MAX_TOOLS_PER_SERVER,
  DISCOVERY_TTL_MS, DISCOVERY_FAIL_TTL_MS,
} from './mcp_client.mjs'

/**
 * @typedef {'read'|'write'|'model'|'external'} EffectClass
 * @typedef {{signal?: AbortSignal, searxngUrl?: string, mediaDir?: string,
 *   sandbox?: {image?: string, pythonImage?: string, shellImage?: string, network?: string, allowedNetworks?: string[],
 *     memoryMb?: number, cpus?: number, pids?: number, fsizeMb?: number, timeoutMs?: number,
 *     workspace?: {hostPath: string, mode?: 'rw'|'ro'}, extraBlockedPaths?: string[]},
 *   browse?: object, mcp?: ReturnType<import('./mcp_client.mjs').createMcpClient>}} ToolContext
 * @typedef {{name: string, effect: EffectClass, leavesMachine: boolean, description: string, inputSchema: object,
 *   output: string, run: (args: object, ctx: ToolContext) => Promise<object>}} ToolContract
 */

/** @type {Readonly<Record<string, ToolContract>>} */
export const TOOLS = Object.freeze({
  web_search: {
    name: 'web_search',
    effect: 'read',
    leavesMachine: true,
    description: 'Search the web through the local SearXNG. Up to 6 results with 500-character snippets.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      additionalProperties: false,
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500 },
        category: { type: 'string', enum: [...SEARCH_CATEGORIES] },
        time_range: { type: 'string', enum: [...TIME_RANGES] },
      },
    },
    output: '{ok, status: ok|no_results|offline|unavailable|invalid, query, retrievedAt?, results[{title,url,snippet,published?,engines?}], message?, note?, summary}',
    run: (args, ctx = {}) =>
      webSearch(args.query, { baseUrl: ctx.searxngUrl, category: args.category, timeRange: args.time_range, signal: ctx.signal }),
  },
  browse_url: {
    name: 'browse_url',
    effect: 'read',
    leavesMachine: true,
    description: 'Open one public web page (SSRF-pinned, 3 MB, 15 s, 5 redirects) and return it as readable text (12,000 characters).',
    inputSchema: {
      type: 'object',
      required: ['url'],
      additionalProperties: false,
      properties: { url: { type: 'string', minLength: 1, maxLength: 2048 } },
    },
    output: '{status: ok, url, finalUrl, httpStatus, title, text, truncated, extractor, contentType, bytes, address} | {status: blocked|offline|error|unsupported, url, message}',
    run: (args, ctx = {}) => browseUrl(args.url, { ...(ctx.browse ?? {}), signal: ctx.signal }),
  },
  run_python: {
    name: 'run_python',
    effect: 'write',
    leavesMachine: false,
    description: 'Run Python 3 in a fresh container: no network, read-only root, nobody, memory/CPU/process/file limits, 20 s.',
    inputSchema: {
      type: 'object',
      required: ['code'],
      additionalProperties: false,
      properties: { code: { type: 'string', minLength: 1, maxLength: LANGUAGES.python.maxCodeChars } },
    },
    output: '{exitCode, stdout, stderr, truncated, timedOut, durationMs, commandSha256, stdoutSha256, stderrSha256, error}',
    run: (args, ctx = {}) => {
      const { pythonImage, shellImage, image, ...rest } = ctx.sandbox ?? {}
      return runPython(args.code, { ...rest, image: pythonImage ?? image, signal: ctx.signal })
    },
  },
  run_shell: {
    name: 'run_shell',
    effect: 'write',
    leavesMachine: false,
    description: 'Run a /bin/sh command in a fresh container: no network, read-only root, nobody, limits, 30 s.',
    inputSchema: {
      type: 'object',
      required: ['command'],
      additionalProperties: false,
      properties: { command: { type: 'string', minLength: 1, maxLength: LANGUAGES.shell.maxCodeChars } },
    },
    output: '{exitCode, stdout, stderr, truncated, timedOut, durationMs, commandSha256, stdoutSha256, stderrSha256, error}',
    run: (args, ctx = {}) => {
      const { pythonImage, shellImage, image, ...rest } = ctx.sandbox ?? {}
      return runShell(args.command, { ...rest, image: shellImage ?? image, signal: ctx.signal })
    },
  },
  render_video: {
    name: 'render_video',
    effect: 'write',
    leavesMachine: false,
    description: 'Make a verified MP4 (H.264, 24 fps, at most 30 s) from 1-6 images in the media folder, with optional title, captions and WAV narration.',
    inputSchema: {
      type: 'object',
      required: ['shots'],
      additionalProperties: false,
      properties: {
        format: { type: 'string', enum: Object.keys(FORMATS) },
        title: { type: 'string', maxLength: 200 },
        audio: { type: 'string', maxLength: 104 },
        shots: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SHOTS,
          items: {
            type: 'object',
            required: ['image', 'seconds'],
            additionalProperties: false,
            properties: {
              image: { type: 'string', maxLength: 104 },
              seconds: { type: 'integer', minimum: 1, maximum: MAX_SHOT_SECONDS },
              motion: { type: 'string', enum: [...MOTIONS] },
              text: { type: 'string', maxLength: 500 },
            },
          },
        },
      },
    },
    output: '{ok: true, status: ok, name, path, width, height, duration, fps, sha256, bytes} | {ok: false, status: invalid|busy|unavailable|cancelled|error, message}',
    run: (args, ctx = {}) => renderVideo(args, { mediaDir: ctx.mediaDir, signal: ctx.signal }),
  },
})

/**
 * The contract for a discovered MCP tool (mcp__<server>__<tool>). Effect is "read" only when the owner's config lists
 * the tool in `readOnly`; otherwise "external".
 * @param {{server: string, name: string, qualified: string, description: string, inputSchema: object, readOnly: boolean}} tool
 * @returns {ToolContract}
 */
export function mcpToolContract(tool) {
  return {
    name: tool.qualified,
    effect: tool.readOnly ? 'read' : 'external',
    leavesMachine: true,
    description: `[MCP server "${tool.server}"] ${tool.description || tool.name}`,
    inputSchema: tool.inputSchema,
    output: '{ok, status: ok|error|unavailable|refused, server, tool, result?, truncated?, message?}',
    run: (args, ctx = {}) => {
      if (!ctx.mcp) return Promise.resolve({ ok: false, status: 'unavailable', server: tool.server, tool: tool.name, message: 'no MCP client configured' })
      return ctx.mcp.call(tool.qualified, args, { signal: ctx.signal })
    },
  }
}
