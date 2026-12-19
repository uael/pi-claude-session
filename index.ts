/**
 * The `claude-session` provider of Pi: Claude on the subscription of this machine, through one `claude` process per
 * Pi session, as `claude.ts` runs it.
 *
 * The process holds the conversation, so a turn sends it only what it has not heard. When a turn does not continue
 * what a live process holds, after a restart of Pi, a branch, another effort or an abort, a new process resumes the
 * session of claude from the last place that both share, which keeps the cache of everything before it. A history that
 * claude never held, such as a compacted one, is written as a session for it to resume.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	contentText,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Message,
	type Model,
	parseStreamingJson,
	renderSystemMessageUpdate,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Account, Limited, onChange, order, pick, record, type Settings, when } from "./accounts.ts";
import {
	type Block,
	Claude,
	type Line,
	type Spec,
	type ToolResult,
	type Turn,
	writeSession,
} from "./claude.ts";

const PROVIDER = "claude-session";
/** A process that no turn used for this long is ended: the next turn resumes its session, cache and all. */
const IDLE = 10 * 60_000;
/** How long the cache of a reply lives on its account. */
const CACHE = 5 * 60_000;

/** Pi's settings of this provider, and the newest session of this Pi: its interface, folder and provider. */
let settings = (): Settings => ({});
let ui: ExtensionContext["ui"] | undefined;
let cwd = "";
let provider: string | undefined;
let lifetime = new AbortController();

function account(spec: Spec, keep: string | undefined, signal?: AbortSignal) {
	return pick(settings(), spec.cwd, keep, signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal, (until) => {
		ui?.setWidget(PROVIDER, until ? [`Claude limit reached. Resuming at ${when(until)}. Esc to cancel.`] : undefined);
		if (!until) showAccounts();
	});
}

/** The account of the last process that this Pi started. */
let current: string | undefined;

/** Show in the footer each account in the order that this Pi takes them, with the share that it used of each window,
 * the shortest first, or when it resets if it reached a limit. While the model is of this provider, the account in use
 * is in bold, behind a bar of its fullest window. */
function showAccounts() {
	if (!ui) return;
	const { theme } = ui;
	const tone = (used: number) => (used >= 0.85 ? "error" : used >= 0.6 ? "warning" : "success");
	let all: ReturnType<typeof order>;
	try {
		all = order(settings(), cwd);
	} catch {
		return ui.setStatus(PROVIDER, undefined);
	}
	const inUse = all.find((one) => one.name === current && !one.until);
	if (inUse) all = [inUse, ...all.filter((one) => one !== inUse)];
	const text = all.map(({ name, windows, used, until }, index) => {
		const active = index === 0 && provider === PROVIDER;
		const label = active ? theme.bold(theme.fg("text", name)) : theme.fg("dim", name);
		const value = until
			? theme.fg("error", when(until))
			: theme.fg(tone(used), `${windows.length ? windows.map((one) => Math.round(one * 100)).join("/") : 0}%`);
		const full = Math.round(Math.min(1, until ? 1 : used) * 8);
		const bar = theme.fg(until ? "error" : tone(used), "━".repeat(full)) + theme.fg("borderMuted", "━".repeat(8 - full));
		return active ? `${label} ${bar} ${value}` : `${label} ${value}`;
	});
	ui.setStatus(PROVIDER, all.length ? `${theme.fg("dim", "claude")} ${text.join("  ")}` : undefined);
}

/** A place from which a session of claude can be resumed: its line `at` ends the first `length` messages of the
 * chain, whose hash is `hash`. */
interface Point {
	length: number;
	hash: string;
	session: string;
	at: string;
	/** A tool result inside a turn. An interrupted turn resumes from it, and so does a copy of the session cut before a
	 * later reply, such as the copy that a capture makes in the middle of a run: without it, the copy writes its whole
	 * history as a new session, and the cache of all of it is written again. */
	inside?: boolean;
}

interface Live {
	claude: Claude;
	/** The model, effort and tools that the process started with. */
	key: string;
	length: number;
	hash: string;
	/** The tool calls of its last reply, which wait for their results. */
	pending: string[];
	account: Account | undefined;
	idle?: NodeJS.Timeout;
}

interface Session {
	live?: Live;
	/** The session of Pi that this one was copied from, whose points hold for what both share. */
	parent?: string;
	points?: Point[];
	/** Where the conversation of Pi stands now, for a summary of it. */
	last?: { point: Point; spec: Spec };
	/** The account of the last reply, which holds its cache for a while, and when the reply ended. */
	replied?: { account: string; at: number };
}

const sessions = new Map<string, Session>();

/** What claude told the model for each call that it refused, such as one of a tool that it does not know or with an
 * input that is no JSON. Pi runs none of them. */
const refused = new Map<string, string>();

const digest = (text: string) => createHash("sha256").update(text).digest("base64url");

/** A message as what it says, so that two transcripts that say the same agree. */
function meaning(message: Message): unknown {
	if (message.role === "system") return ["system", renderSystemMessageUpdate(message)];
	const content: Exclude<(typeof message)["content"], string>[number][] =
		typeof message.content === "string" ? [{ type: "text", text: message.content }] : [...message.content];
	const blocks = content.flatMap((block): unknown[] => {
		if (block.type === "text") return [block.text];
		if (block.type === "image") return [digest(block.data)];
		if (block.type === "toolCall") return [[block.name, block.id, block.arguments]];
		return [];
	});
	return message.role === "toolResult"
		? [message.role, message.toolCallId, message.isError, blocks]
		: [message.role, blocks];
}

/** The hash of each prefix of the messages. */
function chain(messages: Message[], from = ""): string[] {
	let hash = from;
	return messages.map((message) => (hash = digest(hash + JSON.stringify(meaning(message)))));
}

/** What each system message tells claude: of a section that changed, only the lines that changed, since Pi gives the
 * whole section again, such as when an MCP server connects. */
const updates = new WeakMap<Message, string>();

export function changed(name: string, before: string, after: string): string {
	const [a, b] = [before.split("\n"), after.split("\n")];
	// same[i][j]: how many lines the texts from a[i] and from b[j] share, in order.
	const same = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			same[i][j] = a[i] === b[j] ? same[i + 1][j + 1] + 1 : Math.max(same[i + 1][j], same[i][j + 1]);
	// A line that goes needs no more than the start that tells it from the others.
	const start = (line: string) => {
		const cut = line.slice(0, 80);
		return [...a, ...b].some((other) => other !== line && other.startsWith(cut)) ? line : `${cut}…`;
	};
	const lines: string[] = [];
	let [i, j, kept] = [0, 0, 0];
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			i++;
			j++;
			kept = i;
		} else if (j === b.length || (i < a.length && same[i + 1][j] >= same[i][j + 1])) {
			lines.push(`-${a[i].length > 80 ? start(a[i]) : a[i]}`);
			i++;
		} else {
			// An insertion needs the line that it follows.
			if (kept === i && i > 0 && b[j - 1] === a[i - 1]) lines.push(` ${a[i - 1].length > 80 ? start(a[i - 1]) : a[i - 1]}`);
			lines.push(`+${b[j]}`);
			j++;
		}
	}
	const diff = `The system prompt section "${name}" changed. A line with "-" left it, also where only its start stands here, and a line with "+" entered it:\n\n${lines.join("\n")}`;
	const whole = `Updated system prompt section "${name}":\n\n${after}`;
	return diff.length < whole.length ? diff : whole;
}

function readUpdates(messages: readonly Message[]) {
	const sections: Record<string, string | null> = {};
	for (const message of messages) {
		if (message.role !== "system") continue;
		const parts = [renderSystemMessageUpdate({ ...message, sections: undefined })];
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			const before = sections[name];
			parts.push(
				before && value
					? changed(name, before, value)
					: renderSystemMessageUpdate({ ...message, content: "", sections: { [name]: value } }),
			);
			sections[name] = value;
		}
		updates.set(message, parts.filter(Boolean).join("\n\n"));
	}
}

function said(message: Message): Block[] {
	if (message.role === "system") {
		const text = updates.get(message) ?? renderSystemMessageUpdate(message);
		// The model reads adjacent text blocks as one text: without the blank line, the message that follows joins the
		// last line of the update.
		return text ? [{ type: "text", text: `${text}\n\n` }] : [];
	}
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	return message.content.flatMap((block): Block[] => {
		if (block.type === "text") return [{ type: "text", text: block.text }];
		if (block.type === "image")
			return [{ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } }];
		return [];
	});
}

const isInput = (message: Message) => message.role === "user" || message.role === "system";

/** The messages as the turns of a session of claude. A thought goes only to the model that signed it. */
function turns(messages: Message[], model: string): Turn[] {
	const answered = new Set(messages.flatMap((one) => (one.role === "toolResult" ? [one.toolCallId] : [])));
	const safe = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");
	return messages.flatMap((message): Turn[] => {
		if (message.role === "toolResult") {
			const content = said(message);
			return [
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: safe(message.toolCallId), content, is_error: message.isError },
					],
				},
			];
		}
		if (message.role !== "assistant") return [{ role: "user", content: said(message) }];
		const open: object[] = [];
		const content = message.content.flatMap((block): object[] => {
			if (block.type === "text") return block.text.trim() ? [{ type: "text", text: block.text }] : [];
			if (block.type === "thinking") {
				if (message.model !== model || !block.thinkingSignature) return [];
				return block.redacted
					? [{ type: "redacted_thinking", data: block.thinkingSignature }]
					: [{ type: "thinking", thinking: block.thinking, signature: block.thinkingSignature }];
			}
			const id = safe(block.id);
			if (!answered.has(block.id))
				open.push({ type: "tool_result", tool_use_id: id, content: "No result.", is_error: true });
			return [{ type: "tool_use", id, name: block.name, input: block.arguments }];
		});
		return [{ role: "assistant", content }, { role: "user", content: open }];
	});
}

const file = (id: string) => join(getAgentDir(), "claude-session", `${id}.json`);

async function points(id: string, session: Session): Promise<Point[]> {
	const read = (one: string) => readFile(file(one), "utf8").then(JSON.parse);
	session.points ??= await read(id).catch(() => (session.parent ? read(session.parent) : [])).catch(() => []);
	return session.points!;
}

async function keep(id: string, session: Session, point: Point) {
	const known = await points(id, session);
	const kept = [...known.filter((one) => one.hash !== point.hash), point].slice(-1000);
	session.points = kept;
	await mkdir(join(getAgentDir(), "claude-session"), { recursive: true });
	await writeFile(file(id), JSON.stringify(kept));
}

function stop(session: Session, wait?: AbortSignal) {
	const live = session.live;
	session.live = undefined;
	clearTimeout(live?.idle);
	return live?.claude.kill(wait);
}

function result(message: Extract<Message, { role: "toolResult" }>, extra: Block[]): ToolResult {
	const content = [...said(message), ...extra].map((block) =>
		block.type === "text"
			? block
			: { type: "image" as const, data: block.source.data, mimeType: block.source.media_type },
	);
	return { content, isError: message.isError };
}

/** Give claude what the messages hold beyond what it heard, on the live process or on a new one. */
async function send(
	id: string,
	session: Session,
	spec: Spec,
	key: string,
	messages: Message[],
	hashes: string[],
	model: string,
): Promise<Live> {
	const live = session.live;
	if (live && live.account?.token === spec.account?.token && !live.claude.ended && live.key === key && live.hash === (hashes[live.length - 1] ?? "")) {
		clearTimeout(live.idle);
		const delta = messages.slice(live.length);
		const results = delta.filter((message) => message.role === "toolResult");
		const others = delta.filter((message) => message.role !== "toolResult");
		const answered = live.pending.every((call) => results.some((one) => one.toolCallId === call));
		if (results.length === live.pending.length && answered && others.every((one) => one.role !== "assistant")) {
			const called = results.filter((one) => !refused.has(one.toolCallId));
			if (called.length) {
				const steered = others.filter((one) => one.role === "user").flatMap(said);
				if (steered.length) await live.claude.steer(steered);
				// A change of the system prompt that came with the results goes with the last of them.
				const extra = others.filter((one) => one.role === "system").flatMap(said);
				called.forEach((one, i) =>
					live.claude.resolve(one.toolCallId, result(one, i === called.length - 1 ? extra : [])),
				);
			} else if (!results.length) live.claude.send(delta.flatMap(said));
			if (called.length || !results.length || !others.length) return live;
			// Claude waited for nothing after its refusals, and replies without these messages: a new process resumes
			// from the refusals.
			const length = live.length + results.length;
			const place = { session: live.claude.session, at: live.claude.took };
			await keep(id, session, { length, hash: hashes[length - 1], ...place, inside: true });
		}
	}
	stop(session);
	const point = (await points(id, session))
		.filter((one) => one.length < messages.length && hashes[one.length - 1] === one.hash)
		.sort((a, b) => b.length - a.length)[0];
	let resume: Spec["resume"] = point;
	let from = point?.length ?? 0;
	if (!messages.slice(from).every(isInput)) {
		// Replies and tool results are no input of claude, which reads them only from a session.
		from = messages.findLastIndex((message) => !isInput(message)) + 1;
		resume = { session: await writeSession(spec.cwd, turns(messages.slice(0, from), model)) };
	}
	const claude = await Claude.start({ ...spec, resume });
	const input = messages.slice(from).flatMap(said);
	claude.send(input.length ? input : [{ type: "text", text: "Continue." }]);
	return (session.live = { claude, key, length: 0, hash: "", pending: [], account: spec.account });
}

/** Read one reply of claude into `output`. A reply with tool calls ends once claude called or refused each of them: Pi
 * runs what claude called, and nothing else. It gives the place of the reply, and tells `heard` the place of the last
 * tool result that claude took before it. */
async function receive(
	claude: Claude,
	model: Model<any>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	options: SimpleStreamOptions | undefined,
	heard: (place: { session: string; at: string }) => Promise<void>,
	previous?: (usage: AssistantMessage["usage"]) => void,
): Promise<{ session: string; at: string }> {
	let at = "";
	let took = "";
	/** The input so far of each tool call that claude still writes. */
	const json = new Map<number, string>();
	const called = new Set<string>();
	const calls = () => output.content.filter((block) => block?.type === "toolCall");
	let stopped = false;
	// The blocks of the current message of claude start at this index of the reply.
	let base = 0;
	for (;;) {
		if (stopped && calls().every((call) => called.has(call.id) || refused.has(call.id))) {
			output.stopReason = "toolUse";
			return { session: claude.session, at };
		}
		const line: Line = await claude.next();
		if (line.type === "exit") throw new Error(line.error);
		if (line.type === "assistant") at = line.uuid;
		if (line.type === "call") {
			const call = calls().find((one) => one.id === line.id);
			if (!call) throw new Error(`Claude called ${line.name} outside of its reply.`);
			// Claude may have repaired what the model wrote.
			Object.assign(call, { name: line.name, arguments: line.arguments });
			called.add(call.id);
		}
		if (line.type === "user") {
			took = line.uuid;
			for (const { type, tool_use_id: id, content } of line.message.content)
				if (type === "tool_result" && calls().some((call) => call.id === id) && !called.has(id))
					refused.set(id, typeof content === "string" ? content : contentText(content));
		}
		if (line.type === "rate_limit_event") {
			const info = line.rate_limit_info;
			const until = claude.account && record(claude.account, info);
			if (until) throw new Limited(claude.account!, until);
			if (info.isUsingOverage)
				throw new Error("Claude charged this reply to usage credits instead of the plan, so Pi stopped.");
		}
		if (line.type === "result") {
			if (line.is_error) {
				const why = line.result || line.errors?.join("; ") || line.subtype;
				// Pi tries again only after an error whose words it knows.
				throw new Error(/connection .*lost/i.test(why) ? `Connection lost. ${why}` : why);
			}
			if (calls().length) throw new Error("Claude ended its turn without an answer to its tool calls.");
			return { session: claude.session, at };
		}
		if (line.type !== "stream_event") continue;
		const event = line.event;
		await options?.onProviderStreamEvent?.(event, model);
		if (event.type === "message_start" || event.type === "message_delta") {
			const usage = event.message?.usage ?? event.usage;
			// Claude can retry an empty answer. Pi uses the assistant's usage to decide when to compact.
			// Keep the cost of earlier requests in the session, not their tokens in the current context.
			if (event.type === "message_start" && previous && output.usage.totalTokens) {
				previous(output.usage);
				output.usage = blank(model).usage;
			}
			const into = output.usage;
			if (event.type === "message_start") {
				if (took) await heard({ session: claude.session, at: took });
				took = "";
				base = output.content.length;
				into.input += usage.input_tokens ?? 0;
				into.cacheRead += usage.cache_read_input_tokens ?? 0;
				into.cacheWrite += usage.cache_creation_input_tokens ?? 0;
				into.cacheWrite1h = (into.cacheWrite1h ?? 0) + (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
			} else {
				into.output += usage.output_tokens ?? 0;
				const reason = event.delta.stop_reason;
				output.stopReason = reason === "tool_use" ? "toolUse" : reason === "max_tokens" ? "length" : "stop";
				output.rawStopReason = reason;
			}
			into.totalTokens = into.input + into.output + into.cacheRead + into.cacheWrite;
			calculateCost(model, into);
			continue;
		}
		if (event.type === "message_stop") {
			// Claude drops a call that a lost connection cut, and runs those before it. A reply with no call waits for
			// the result of the turn.
			output.content = output.content.filter((_, i) => !json.has(i));
			json.clear();
			stopped = calls().length > 0;
			continue;
		}
		const index = base + event.index;
		if (event.type === "content_block_start") {
			const block = event.content_block;
			if (block.type === "text") {
				output.content[index] = { type: "text", text: "" };
				stream.push({ type: "text_start", contentIndex: index, partial: output });
			} else if (block.type === "thinking" || block.type === "redacted_thinking") {
				output.content[index] = {
					type: "thinking",
					thinking: block.type === "thinking" ? "" : "[Reasoning redacted]",
					thinkingSignature: block.data,
					redacted: block.type === "redacted_thinking",
				};
				stream.push({ type: "thinking_start", contentIndex: index, partial: output });
			} else if (block.type === "tool_use") {
				output.content[index] = { type: "toolCall", id: block.id, name: block.name, arguments: {} };
				json.set(index, "");
				stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
			}
			continue;
		}
		const block = output.content[index];
		if (!block) continue;
		if (event.type === "content_block_delta") {
			const delta = event.delta;
			if (delta.type === "text_delta" && block.type === "text") {
				block.text += delta.text;
				stream.push({ type: "text_delta", contentIndex: index, delta: delta.text, partial: output });
			} else if (delta.type === "thinking_delta" && block.type === "thinking") {
				block.thinking += delta.thinking;
				stream.push({ type: "thinking_delta", contentIndex: index, delta: delta.thinking, partial: output });
			} else if (delta.type === "signature_delta" && block.type === "thinking") {
				block.thinkingSignature = (block.thinkingSignature ?? "") + delta.signature;
			} else if (delta.type === "input_json_delta" && block.type === "toolCall") {
				const text = json.get(index) + delta.partial_json;
				json.set(index, text);
				block.arguments = parseStreamingJson(text);
				stream.push({ type: "toolcall_delta", contentIndex: index, delta: delta.partial_json, partial: output });
			}
		} else if (event.type === "content_block_stop") {
			if (block.type === "text")
				stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: output });
			else if (block.type === "thinking")
				stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: output });
			else {
				json.delete(index);
				stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: output });
			}
		}
	}
}

function blank(model: Model<any>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: PROVIDER,
		provider: PROVIDER,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function stream(pi: ExtensionAPI, model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) {
	const events = createAssistantMessageEventStream();
	const output = blank(model);
	const id = options?.sessionId ?? "no-session";
	const tools = getCurrentTools(context.messages).filter((tool) => !tool.name.startsWith("__"));
	const [first, ...rest] = context.messages;
	const leading = first?.role === "system";
	readUpdates(context.messages);
	// Pi keeps a reply that failed or was aborted in its transcript, and no provider sends one.
	const messages = (leading ? rest : context.messages).filter(
		(one) => one.role !== "assistant" || (one.stopReason !== "error" && one.stopReason !== "aborted"),
	);
	// Claude tells the model its folder and its name itself, and a prompt without them is one cache for every folder.
	const system = leading ? getCurrentSystemPrompt([first]).replace(/\n*<(cwd|model)>[\s\S]*?<\/\1>/g, "") : "";
	const level = options?.reasoning;
	const effort = level && (model.thinkingLevelMap?.[level] ?? (level === "minimal" ? "low" : level));
	const spec: Spec = {
		model: model.contextWindow >= 1_000_000 ? `${model.id}[1m]` : model.id,
		effort,
		system,
		tools,
		cwd: process.cwd(),
		persist: tools.length > 0,
	};
	const session = sessions.get(id) ?? {};
	sessions.set(id, session);

	void (async () => {
		let claude: Claude | undefined;
		const abort = () => claude?.kill();
		options?.signal?.addEventListener("abort", abort, { once: true });
		try {
			const hashes = chain(messages);
			const key = digest(JSON.stringify([spec.model, spec.effort, tools]));
			const results = messages.findLastIndex((message) => message.role === "toolResult") + 1;
			const before = { length: results, hash: hashes[results - 1] ?? "", inside: true };
			let live: Live | undefined;
			let replied: { session: string; at: string };
			// An account that reached its limit served nothing, and the next one takes the reply.
			for (let started = false; ; ) {
				try {
					const last = session.replied;
					const warm = last && Date.now() - last.at < CACHE ? last.account : undefined;
					spec.account = await account(spec, session.live?.account?.name ?? warm, options?.signal);
					output.timestamp = Date.now();
					// A call with no tool is a request of its own, such as a summary: it has no conversation to keep.
					if (tools.length) {
						live = await send(id, session, spec, key, messages, hashes, model.id);
						claude = live.claude;
					} else {
						claude = await Claude.start(spec);
						claude.send(messages.flatMap(said));
					}
					current = spec.account?.name;
					showAccounts();
					options?.signal?.throwIfAborted();
					if (!started) events.push({ type: "start", partial: output });
					started = true;
					const heard = async (place: { session: string; at: string }) => {
						if (!live) return;
						const point = { ...before, ...place };
						session.last = { point, spec };
						await keep(id, session, point);
					};
					replied = await receive(claude, model, output, events, options, heard, live
						? (usage) => pi.appendUsage({ kind: "Claude retry", provider: PROVIDER, model: model.id, usage })
						: undefined);
					break;
				} catch (error) {
					if (!(error instanceof Limited) || output.content.length || options?.signal?.aborted) throw error;
					if (session.live?.claude === claude) stop(session);
					else claude?.kill();
					live = undefined;
				}
			}
			if (live) {
				if (spec.account) session.replied = { account: spec.account.name, at: Date.now() };
				live.length = messages.length + 1;
				live.hash = chain([output], hashes.at(-1) ?? "")[0];
				live.pending = output.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
				if (!live.pending.length) {
					const point = { length: live.length, hash: live.hash, ...replied };
					session.last = { point, spec };
					await keep(id, session, point);
					const idle = live;
					idle.idle = setTimeout(() => session.live === idle && stop(session), IDLE);
					idle.idle.unref();
				}
			} else claude.kill();
			events.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
		} catch (error) {
			if (session.live?.claude === claude) stop(session);
			else claude?.kill();
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			events.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			options?.signal?.removeEventListener("abort", abort);
			events.end();
		}
	})();
	return events;
}

const SUMMARY = `Stop the work here and write a summary of this whole conversation, from which another model will continue it without seeing it. Call no tool, and reply with the summary only, in this format:

## Goal
[what the user wants, each goal if there are several]

## Constraints & Preferences
[what the user required, in their words where the words matter]

## Progress
### Done
### In Progress
### Blocked

## Key Decisions
[each with its reason]

## Next Steps
[in order]

## Critical Context
[the facts, data, commands and references that the work needs]

Keep each section concise. Preserve exact file paths, names and error messages, and what an earlier summary in the conversation still says that holds.`;

/** A summary by a branch of the session, which reads the conversation from the cache. Pi's own summary sends the whole
 * conversation again as a new text. */
async function summarize(session: Session, model: Model<any>, focus: string | undefined, signal: AbortSignal) {
	if (!session.last) return undefined;
	const { point, spec } = session.last;
	// A tool result can still be buffered. Let the writer flush it before the branch reads the session.
	await stop(session, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
	// Keep the cached branch even when an account runs out during the summary.
	for (;;) {
		const next = await account(spec, spec.account?.name, signal);
		const claude = await Claude.start({ ...spec, resume: point, persist: false, account: next });
		const abort = () => claude.kill();
		signal.addEventListener("abort", abort, { once: true });
		try {
			signal.throwIfAborted();
			claude.send([{ type: "text", text: focus ? `${SUMMARY}\n\nAdditional focus: ${focus}` : SUMMARY }]);
			const output = blank(model);
			await receive(claude, model, output, createAssistantMessageEventStream(), undefined, async () => {});
			const summary = contentText(output.content).trim();
			return output.stopReason === "stop" && summary ? { summary, usage: output.usage } : undefined;
		} catch (error) {
			if (!(error instanceof Limited)) throw error;
		} finally {
			signal.removeEventListener("abort", abort);
			claude.kill();
		}
	}
}

export default function (pi: ExtensionAPI) {
	settings = () => (pi.getSettings() as { "claude-session"?: Settings })["claude-session"] ?? {};
	let stopWatch: (() => void) | undefined;
	pi.on("session_before_compact", async (event, ctx) => {
		const session = sessions.get(ctx.sessionManager.getSessionId());
		if (!session || !ctx.model || ctx.model.provider !== PROVIDER) return;
		try {
			const made = await summarize(session, ctx.model, event.customInstructions, event.signal);
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			if (made) return { compaction: { ...made, firstKeptEntryId, tokensBefore } };
		} catch (error) {
			if (event.signal.aborted) return { cancel: true };
			// Pi then makes its own summary, which costs more.
			ctx.ui.notify(`The summary from the session failed: ${error instanceof Error ? error.message : error}`, "warning");
		}
	});
	pi.on("tool_call", async (event) => {
		const reason = refused.get(event.toolCallId);
		return reason === undefined ? undefined : { block: true, reason };
	});
	pi.on("session_start", async (_event, ctx) => {
		lifetime = new AbortController();
		ui = ctx.ui;
		cwd = ctx.cwd;
		provider = ctx.model?.provider;
		showAccounts();
		// Other Pis learn of the limits too, and a window that resets empties.
		stopWatch?.();
		const watcher = onChange(showAccounts);
		const minute = setInterval(showAccounts, 60_000);
		stopWatch = () => (watcher.close(), clearInterval(minute));
		const { id, parentSession } = ctx.sessionManager.getHeader() ?? {};
		const parent = parentSession?.match(/_([^_/]+)\.jsonl$/)?.[1];
		if (id && parent) sessions.set(id, { ...sessions.get(id), parent });
	});
	// Another branch is not the conversation that the last point ends.
	pi.on("session_tree", async () => {
		for (const session of sessions.values()) session.last = undefined;
	});
	pi.registerProvider(PROVIDER, {
		name: "Claude session",
		baseUrl: "https://api.anthropic.com",
		// No key is sent: claude signs in itself. A fixed one makes Pi take the provider as ready at once, else Pi may
		// choose its first model before it checked, and start on another provider.
		apiKey: "claude-code-login",
		api: PROVIDER,
		streamSimple: stream.bind(null, pi),
		// `promptCache` is left out, so Pi sends no request only to keep the cache warm.
		models: getBuiltinModels("anthropic").map(({ compat: _, promptCache: __, ...model }) => ({
			...model,
			api: PROVIDER,
		})),
	});
	pi.on("model_select", async (event) => {
		provider = event.model.provider;
		showAccounts();
	});
	pi.on("session_shutdown", async () => {
		stopWatch?.();
		lifetime.abort();
		stopWatch = undefined;
		ui = undefined;
		for (const session of sessions.values()) stop(session);
	});
}
