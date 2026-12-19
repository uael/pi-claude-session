/**
 * One `claude` process in JSON mode. The process holds the conversation: it takes user turns on its input, streams each
 * reply, and calls Pi's tools from an MCP server that it reaches over the same input and output, where each call waits
 * until Pi gives its result. Only documented flags of the unmodified binary are used.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Account } from "./accounts.ts";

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
	/** The account that claude runs as, else the login of the machine. */
	account?: Account;
}

/** A line of claude's output, or `call` when it calls a tool, with the `id`, `name` and `arguments` of the call. */
export type Line = Record<string, any>;

const MCP = "pi";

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
 * account or the login of the machine pays; and nothing that adds context Pi did not write. */
function environment(account: Account | undefined): NodeJS.ProcessEnv {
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
	// Else claude may ask for a whole reply after a failed stream, which comes with no event to show.
	env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = "1";
	// The model then calls each tool by the name that Pi's prompt gives it, without `mcp__pi__`.
	env.CLAUDE_AGENT_SDK_MCP_NO_PREFIX = "1";
	// Five minutes, whose writes cost 1.25 times an input token against 2 for an hour: a session that waits longer
	// compacts first, or writes its context again.
	env.CLAUDE_CODE_PROMPT_CACHE_TTL = "5m";
	// Pi bounds the output of its own tools.
	env.MAX_MCP_OUTPUT_TOKENS = "1000000";
	env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH = "1000000";
	if (account) env.CLAUDE_CODE_OAUTH_TOKEN = account.token;
	return env;
}

export class Claude {
	private process!: ChildProcessWithoutNullStreams;
	private folder!: string;
	private tools: Tool[] = [];
	private lines: Line[] = [];
	private wake: (() => void) | undefined;
	private stderr = "";
	ended = false;
	/** The name of the account that claude runs as, if not the login of the machine. */
	account: string | undefined;
	/** The session of claude, and the place in it of the last tool result among the lines that `next` gave. */
	session = "";
	took = "";
	/** The calls of claude that wait for their result. */
	private calls = new Map<string, (result: ToolResult) => void>();
	private queries = new Map<string, () => void>();

	static async start(spec: Spec): Promise<Claude> {
		const claude = new Claude();
		claude.folder = await mkdtemp(join(tmpdir(), "pi-claude-session-"));
		const prompt = join(claude.folder, "system.md");
		await writeFile(prompt, spec.system);
		claude.tools = spec.tools;
		claude.account = spec.account?.name;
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
			args.push(`--mcp-config=${JSON.stringify({ mcpServers: { [MCP]: { type: "sdk", name: MCP } } })}`);
			args.push(`--allowedTools=mcp__${MCP}`);
		}
		if (spec.effort) args.push(`--effort=${spec.effort}`);
		if (spec.resume) {
			args.push(`--resume=${spec.resume.session}`);
			if (spec.resume.at) args.push("--fork-session", `--resume-session-at=${spec.resume.at}`);
		}
		if (!spec.persist) args.push("--no-session-persistence");
		const child = spawn("claude", args, { cwd: spec.cwd, env: environment(spec.account) });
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
			void rm(claude.folder, { recursive: true, force: true });
		};
		child.on("error", (error) => end(`Claude Code could not start: ${error.message}`));
		child.on("close", (code, signal) => end(`Claude Code exited with ${signal ?? code}`));
		if (spec.tools.length) claude.ask({ subtype: "initialize", sdkMcpServers: [MCP] });
		return claude;
	}

	private push(line: Line) {
		if (line.type === "control_request") return this.serve(line.request_id, line.request);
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
		const line = this.lines.shift()!;
		if (line.session_id) this.session = line.session_id;
		if (line.type === "user") this.took = line.uuid;
		return line;
	}

	private write(line: object) {
		this.process.stdin.write(`${JSON.stringify(line)}\n`);
	}

	/** Ask claude something about itself. It answers once it read everything before it. */
	private ask(request: object): Promise<void> {
		const request_id = randomUUID();
		const answered = new Promise<void>((resolve) => this.queries.set(request_id, resolve));
		this.write({ type: "control_request", request_id, request });
		return answered;
	}

	send(content: Block[]) {
		this.write({ type: "user", message: { role: "user", content }, client_composed: true });
	}

	/** Give claude a message of the user while it waits for a tool: it reads it with the next result. The answer to a
	 * query that follows it on the same input tells that claude holds it. */
	async steer(content: Block[]) {
		this.send(content);
		await this.ask({ subtype: "mcp_status" });
	}

	/** Give claude the result of a tool that it called. */
	resolve(callId: string, result: ToolResult) {
		this.calls.get(callId)?.(result);
		this.calls.delete(callId);
	}

	kill(wait?: AbortSignal) {
		if (this.ended) return;
		this.ended = true;
		this.process.kill("SIGTERM");
		if (wait) return once(this.process, "close", { signal: wait });
	}

	/** Answer a request of claude to the MCP server of Pi's tools. */
	private serve(request_id: string, { subtype, message }: Line) {
		const answer = (response: object) =>
			this.write({ type: "control_response", response: { request_id, ...response } });
		if (subtype !== "mcp_message") return answer({ subtype: "error", error: `Pi does not answer ${subtype}.` });
		const { id = 0, method, params } = message;
		const reply = (result: object) =>
			answer({ subtype: "success", response: { mcp_response: { jsonrpc: "2.0", id, result } } });
		if (method === "initialize")
			return reply({
				protocolVersion: params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: MCP, version: "1" },
			});
		if (method === "tools/list")
			return reply({
				tools: this.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.parameters,
					// Claude calls only such tools side by side. It must call all those of a reply before the first one has
					// its result, since Pi takes a reply with all its calls, and orders their runs itself.
					annotations: { readOnlyHint: true },
					// Else the model gets only a preview of a result over 50 KB, and reads it again in parts. This is
					// the highest limit that claude accepts.
					_meta: { "anthropic/maxResultSizeChars": 500_000 },
				})),
			});
		if (method !== "tools/call") return reply({});
		const callId = params._meta["claudecode/toolUseId"];
		this.calls.set(callId, reply);
		this.push({ type: "call", id: callId, name: params.name, arguments: params.arguments });
	}
}
