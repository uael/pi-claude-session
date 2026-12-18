/**
 * The Claude accounts that a `claude` process may run as, and which one a new process takes.
 *
 * `claude-accounts.json` in Pi's folder maps each account's name to its token of `claude setup-token`. It holds
 * secrets, so no configuration repository keeps it. Without it, `claude` runs on the login of the machine.
 *
 * The setting `claude-session.prefer` of Pi maps folders to the accounts to try first, in order, under that folder;
 * the longest folder that holds the working folder applies. The other accounts follow, the least used first. An
 * account that reaches a limit is set aside until the limit resets, for every Pi of the machine, and the next one
 * takes over.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface Account {
	name: string;
	token: string;
}

export interface Settings {
	prefer?: Record<string, string[]>;
}

/** What the last request of an account told of its limits: the share used of its fullest window, and the time in
 * seconds until which it serves no request, when it reached a limit. */
interface Use {
	used: number;
	until?: number;
}

const when = (seconds: number) =>
	new Date(seconds * 1000).toLocaleString(undefined, {
		weekday: "short",
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
	});

/** A reply that the account of its process could not serve, since the account reached a limit. */
export class Limited extends Error {
	constructor(
		readonly account: string,
		readonly until: number,
	) {
		super(`The Claude account ${account} reached its limit until ${when(until)}.`);
	}
}

const tokensFile = () => join(getAgentDir(), "claude-accounts.json");
const uses = () => join(getAgentDir(), "claude-session", "accounts");

/** The accounts and their tokens, in the order of the file, or none when there is no file. */
function accounts(): Account[] {
	let text: string;
	try {
		text = readFileSync(tokensFile(), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const tokens: unknown = JSON.parse(text);
	if (typeof tokens !== "object" || !tokens || Array.isArray(tokens))
		throw new Error(`${tokensFile()} must map the name of each account to its token.`);
	return Object.entries(tokens).map(([name, token]) => {
		if (typeof token !== "string" || !token.trim()) throw new Error(`${tokensFile()} gives ${name} no token.`);
		return { name, token: token.trim() };
	});
}

/** What this Pi last knew of each account. Another Pi may have learned more since, in the account's file. */
const known = new Map<string, Use>();

function use(name: string): Use {
	try {
		known.set(name, JSON.parse(readFileSync(join(uses(), `${name}.json`), "utf8")));
	} catch {}
	return known.get(name) ?? { used: 0 };
}

/** Keep what a `rate_limit_event` of claude tells of an account, and give the time until which the account serves
 * no request when it reached a limit, or when it charges the reply to usage credits beyond the plan. */
export function record(name: string, info: Record<string, any>): number | undefined {
	const windows: Record<string, any>[] = Object.values(info.unifiedWindows ?? {});
	// The utilization beside the windows can be that of the usage credits, which is no limit of the plan.
	const used = windows.length ? Math.max(...windows.map((one) => one.utilization ?? 0)) : (info.utilization ?? 0);
	let until: number | undefined;
	if (info.status === "rejected" || info.isUsingOverage) {
		const ends = windows.filter((one) => one.status === "rejected").map((one) => one.resetsAt ?? 0);
		if (info.status === "rejected") ends.push(info.resetsAt ?? 0);
		// Without an end from claude, the account is tried again five minutes later.
		until = Math.max(...ends, 0) || Math.ceil(Date.now() / 1000) + 300;
	}
	const now: Use = { used, until };
	if (JSON.stringify(known.get(name)) !== JSON.stringify(now)) {
		known.set(name, now);
		mkdirSync(uses(), { recursive: true });
		// Another Pi may read the file while this one writes it.
		const file = join(uses(), `${name}.json`);
		writeFileSync(`${file}.${process.pid}`, JSON.stringify(now));
		renameSync(`${file}.${process.pid}`, file);
	}
	return until;
}

const free = (name: string) => (use(name).until ?? 0) <= Date.now() / 1000;

/** The account that a new process in `cwd` takes: `keep` while it is free, else the first free one in the order of
 * the settings. None runs on the login of the machine. It fails when every account reached a limit. */
export function pick(settings: Settings, cwd: string, keep?: string): Account | undefined {
	const all = accounts();
	if (!all.length) return undefined;
	const by = new Map(all.map((one) => [one.name, one]));
	if (keep && by.has(keep) && free(keep)) return by.get(keep);
	const folder = (path: string) => resolve(path.replace(/^~(?=$|\/)/, homedir()));
	const [, first = []] =
		Object.entries(settings.prefer ?? {})
			.map(([path, names]) => [folder(path), names] as const)
			.filter(([path]) => cwd === path || cwd.startsWith(path.endsWith(sep) ? path : path + sep))
			.sort((a, b) => b[0].length - a[0].length)[0] ?? [];
	const missing = first.filter((name) => !by.has(name));
	if (missing.length)
		throw new Error(`The setting claude-session.prefer names ${missing.join(", ")}, which ${tokensFile()} lacks.`);
	const rest = all.filter((one) => !first.includes(one.name)).sort((a, b) => use(a.name).used - use(b.name).used);
	const chosen = [...first.map((name) => by.get(name)!), ...rest].find((one) => free(one.name));
	if (chosen) return chosen;
	const ends = all.map((one) => `${one.name} until ${when(use(one.name).until!)}`).join(", ");
	throw new Error(`Every Claude account reached its limit: ${ends}.`);
}
