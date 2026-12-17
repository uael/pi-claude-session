/**
 * One `claude` process in JSON mode, with Pi's tools behind a private MCP server. The process holds the conversation:
 * it takes user turns on its input, streams each reply, and calls Pi's tools over MCP, where each call waits until Pi
 * gives its result. Only documented flags of the unmodified binary are used.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type Block =
	| { type: "text"; text: string }
	| { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export interface ToolResult {
	content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	isError: boolean;
}

export interface Tool {
	name: string;
	description: string;
	parameters: object;
}

export interface Spec {
	model: string;
	effort: string | undefined;
	system: string;
	tools: Tool[];
	cwd: string;
	/** The session of claude to continue, and the reply after which to branch from it. */
	resume?: { session: string; at?: string };
	/** Whether claude keeps the conversation on disk, so a later process can resume it. */
	persist: boolean;
}

/** A line of claude's output. */
export type Line = Record<string, any>;

const MCP = "pi";
/** Pi bounds the time of its tools. Without a timeout of the server, claude aborts a call after 5 silent minutes. */
const DAY = 86_400_000;
export const claudeName = (name: string) => `mcp__${MCP}__${name}`;
export const toolName = (name: string) => name.replace(claudeName(""), "");

export interface Turn {
	role: "user" | "assistant";
	content: object[];
}

/** Write turns as a session that claude resumes from `cwd`, and give its id. */
export async function writeSession(cwd: string, turns: Turn[]): Promise<string> {
	const sessionId = randomUUID();
	const folder = await realpath(cwd);
	const timestamp = new Date().toISOString();
	let parentUuid: string | null = null;
	let lines = "";
	for (const { role, content } of turns) {
		if (!content.length) continue;
		const uuid = randomUUID();
		const entry = { type: role, uuid, parentUuid, sessionId, cwd: folder, isSidechain: false, userType: "external" };
		lines += `${JSON.stringify({ ...entry, timestamp, message: { role, content } })}\n`;
		parentUuid = uuid;
	}
	const config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
	const project = join(config, "projects", folder.replace(/[^a-zA-Z0-9]/g, "-"));
	await mkdir(project, { recursive: true });
	await writeFile(join(project, `${sessionId}.jsonl`), lines, { mode: 0o600 });
	return sessionId;
}

/** The environment of claude: none of the variables of a Claude session that Pi may run in, and no API key, so the
 * login of the machine pays; and nothing that adds context Pi did not write. */
function environment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (name === "CLAUDE_CONFIG_DIR" || name === "CLAUDE_CODE_OAUTH_TOKEN") env[name] = value;
		else if (!/^(CLAUDE|ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL))/.test(name)) env[name] = value;
	}
	for (const name of [
		"CLAUDE_CODE_DISABLE_BUNDLED_SKILLS",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
		"CLAUDE_CODE_DISABLE_AUTO_MEMORY",
		"CLAUDE_CODE_DISABLE_FILE_MENTIONS",
		"CLAUDE_CODE_DISABLE_ATTACHMENTS",
		"CLAUDE_CODE_DISABLE_CLAUDE_MDS",
		"DISABLE_AUTO_COMPACT", // Pi compacts
	])
		env[name] = "1";
	env.ENABLE_TOOL_SEARCH = "false"; // Pi's tools are declared, not looked up
	// An hour: a gap of 5 to 60 minutes between two turns then reads the conversation instead of writing it again.
	env.CLAUDE_CODE_PROMPT_CACHE_TTL = "1h";
	// Pi bounds the output of its own tools.
	env.MAX_MCP_OUTPUT_TOKENS = "1000000";
	env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH = "1000000";
	return env;
}

export class Claude {
	private process!: ChildProcessWithoutNullStreams;
	private server!: Server;
	private folder!: string;
	private lines: Line[] = [];
	private wake: (() => void) | undefined;
	private stderr = "";
	ended = false;
	/** Calls of claude that wait for a result, and results of Pi that wait for their call. */
	private calls = new Map<string, ServerResponse & { rpcId?: unknown }>();
	private results = new Map<string, ToolResult>();
	private queries = new Map<string, () => void>();

	static async start(spec: Spec): Promise<Claude> {
		const claude = new Claude();
		claude.folder = await mkdtemp(join(tmpdir(), "pi-claude-session-"));
		const prompt = join(claude.folder, "system.md");
		await writeFile(prompt, spec.system);
		const url = await claude.serve(spec.tools);
		const args = [
			"-p",
			"--input-format=stream-json",
			"--output-format=stream-json",
			"--verbose",
			"--include-partial-messages",
			"--setting-sources=",
			"--strict-mcp-config",
			"--disable-slash-commands",
			"--tools=",
			`--model=${spec.model}`,
			`--system-prompt-file=${prompt}`,
			// Else a resumed conversation sends the system prompt that its first request recorded.
			"--system-prompt-snapshot=off",
		];
		if (spec.tools.length) {
			args.push(`--mcp-config=${JSON.stringify({ mcpServers: { [MCP]: { type: "http", url, timeout: DAY } } })}`);
			args.push(`--allowedTools=${spec.tools.map((tool) => claudeName(tool.name)).join(",")}`);
		}
		if (spec.effort) args.push(`--effort=${spec.effort}`);
		if (spec.resume) {
			args.push(`--resume=${spec.resume.session}`);
			if (spec.resume.at) args.push("--fork-session", `--resume-session-at=${spec.resume.at}`);
		}
		if (!spec.persist) args.push("--no-session-persistence");
		const child = spawn("claude", args, { cwd: spec.cwd, env: environment() });
		claude.process = child;
		child.stderr.on("data", (chunk) => (claude.stderr = (claude.stderr + chunk).slice(-4000)));
		child.stdin.on("error", () => {}); // the exit tells why
		createInterface({ input: child.stdout }).on("line", (line) => {
			try {
				claude.push(JSON.parse(line));
			} catch {
				claude.stderr = `${claude.stderr}${line}\n`.slice(-4000);
			}
		});
		const end = (why: string) => {
			claude.ended = true;
			claude.push({ type: "exit", error: `${why}\n${claude.stderr}`.trim() });
			claude.server.close();
			claude.server.closeAllConnections();
			void rm(claude.folder, { recursive: true, force: true });
		};
		child.on("error", (error) => end(`Claude Code could not start: ${error.message}`));
		child.on("close", (code, signal) => end(`Claude Code exited with ${signal ?? code}`));
		return claude;
	}

	private push(line: Line) {
		if (line.type === "control_response") {
			this.queries.get(line.response.request_id)?.();
			return void this.queries.delete(line.response.request_id);
		}
		if (line.type === "exit") for (const done of this.queries.values()) done();
		this.lines.push(line);
		this.wake?.();
	}

	/** The next line of claude's output. */
	async next(): Promise<Line> {
		while (!this.lines.length) await new Promise<void>((resolve) => (this.wake = resolve));
		return this.lines.shift()!;
	}

	send(content: Block[]) {
		const line = { type: "user", message: { role: "user", content }, client_composed: true };
		this.process.stdin.write(`${JSON.stringify(line)}\n`);
	}

	/** Give claude a message of the user while it waits for a tool: it reads it with the next result. The answer to a
	 * query that follows it on the same input tells that claude holds it. */
	async steer(content: Block[]) {
		this.send(content);
		const id = randomUUID();
		const answered = new Promise<void>((resolve) => this.queries.set(id, resolve));
		const query = { type: "control_request", request_id: id, request: { subtype: "mcp_status" } };
		this.process.stdin.write(`${JSON.stringify(query)}\n`);
		await answered;
	}

	/** Give claude the result of one of its tool calls, whether it asked for it yet or not. */
	resolve(callId: string, result: ToolResult) {
		const call = this.calls.get(callId);
		if (!call) return void this.results.set(callId, result);
		this.calls.delete(callId);
		reply(call, call.rpcId, result);
	}

	kill() {
		this.ended = true;
		this.process.kill("SIGTERM");
	}

	private async serve(tools: Tool[]): Promise<string> {
		this.server = createServer((request, response: ServerResponse & { rpcId?: unknown }) => {
			if (request.method !== "POST") return void response.writeHead(request.method === "DELETE" ? 200 : 405).end();
			let body = "";
			request.setEncoding("utf8");
			request.on("data", (chunk) => (body += chunk));
			request.on("end", () => {
				const message = JSON.parse(body);
				if (message.id === undefined) return void response.writeHead(202).end();
				if (message.method === "initialize")
					return reply(response, message.id, {
						protocolVersion: message.params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: MCP, version: "1" },
					});
				if (message.method === "tools/list")
					return reply(response, message.id, {
						tools: tools.map((tool) => ({
							name: tool.name,
							description: tool.description,
							inputSchema: tool.parameters,
							// Else the model gets only a preview of a result over 50 KB, and reads it again in parts. This is
							// the highest limit that claude accepts.
							_meta: { "anthropic/maxResultSizeChars": 500_000 },
						})),
					});
				if (message.method === "tools/call") {
					const id = message.params._meta?.["claudecode/toolUseId"];
					const ready = this.results.get(id);
					if (ready) {
						this.results.delete(id);
						return reply(response, message.id, ready);
					}
					response.rpcId = message.id;
					this.calls.set(id, response);
					return;
				}
				reply(response, message.id, {});
			});
		});
		this.server.requestTimeout = 0; // a tool may run for hours
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		return `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
	}
}

function reply(response: ServerResponse, id: unknown, result: unknown) {
	response.writeHead(200, { "content-type": "application/json" });
	response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
