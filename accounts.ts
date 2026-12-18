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

import { mkdirSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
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

/** What the last request of an account told of its limits: the share used of each window and when the window resets,
 * and the time in seconds until which it serves no request, when it reached a limit. */
interface Use {
	windows?: Record<string, { utilization: number; resetsAt?: number }>;
	until?: number;
}

/** Where an account stands now: the share used of each of its windows, the shortest first, a window that reset since
 * counting as empty; the share of its fullest window; and the time until which it serves no request, if it reached a
 * limit. */
export interface Share {
	name: string;
	windows: number[];
	used: number;
	until?: number;
}

/** The windows that claude names, the shortest first. Another window follows them. */
const SPANS = ["five_hour", "seven_day"];
const span = (kind: string) => (SPANS.includes(kind) ? SPANS.indexOf(kind) : SPANS.length);

const now = () => Date.now() / 1000;

/** A time within the week to come, as each limit resets within a week. */
export const when = (seconds: number) =>
	new Date(seconds * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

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
	return known.get(name) ?? {};
}

function share(name: string): Share {
	const { windows = {}, until } = use(name);
	const used = Object.entries(windows)
		.sort(([a], [b]) => span(a) - span(b) || a.localeCompare(b))
		.map(([, one]) => ((one.resetsAt ?? Infinity) > now() ? one.utilization : 0));
	return { name, windows: used, used: Math.max(0, ...used), until: until && until > now() ? until : undefined };
}

/** Call `changed` when any Pi of the machine learns of the limits of an account. */
export function onChange(changed: () => void) {
	mkdirSync(uses(), { recursive: true });
	return watch(uses(), changed);
}

/** Keep what a `rate_limit_event` of claude tells of an account, and give the time until which the account serves
 * no request when it reached a limit, or when it charges the reply to usage credits beyond the plan. */
export function record(name: string, info: Record<string, any>): number | undefined {
	// The utilization beside the windows can be that of the usage credits, which is no limit of the plan.
	const windows = Object.fromEntries(
		Object.entries<Record<string, any>>(info.unifiedWindows ?? {}).map(([kind, one]) => [
			kind,
			{ utilization: one.utilization ?? 0, resetsAt: one.resetsAt },
		]),
	);
	let until: number | undefined;
	if (info.status === "rejected" || info.isUsingOverage) {
		const ends = Object.values<Record<string, any>>(info.unifiedWindows ?? {})
			.filter((one) => one.status === "rejected")
			.map((one) => one.resetsAt ?? 0);
		if (info.status === "rejected") ends.push(info.resetsAt ?? 0);
		// Without an end from claude, the account is tried again five minutes later.
		until = Math.max(...ends, 0) || Math.ceil(now()) + 300;
	}
	const fresh: Use = { windows, until };
	if (JSON.stringify(known.get(name)) !== JSON.stringify(fresh)) {
		known.set(name, fresh);
		mkdirSync(uses(), { recursive: true });
		// Another Pi may read the file while this one writes it.
		const file = join(uses(), `${name}.json`);
		writeFileSync(`${file}.${process.pid}`, JSON.stringify(fresh));
		renameSync(`${file}.${process.pid}`, file);
	}
	return until;
}

/** The accounts in the order that a new process in `cwd` tries them: the free ones in the order of the settings, then
 * those at a limit, the first to reset first. */
export function order(settings: Settings, cwd: string): Share[] {
	const all = accounts().map((one) => share(one.name));
	const folder = (path: string) => resolve(path.replace(/^~(?=$|\/)/, homedir()));
	const [, first = []] =
		Object.entries(settings.prefer ?? {})
			.map(([path, names]) => [folder(path), names] as const)
			.filter(([path]) => cwd === path || cwd.startsWith(path.endsWith(sep) ? path : path + sep))
			.sort((a, b) => b[0].length - a[0].length)[0] ?? [];
	const missing = first.filter((name) => !all.some((one) => one.name === name));
	if (missing.length)
		throw new Error(`The setting claude-session.prefer names ${missing.join(", ")}, which ${tokensFile()} lacks.`);
	const rest = all.filter((one) => !first.includes(one.name)).sort((a, b) => a.used - b.used);
	const ranked = [...first.map((name) => all.find((one) => one.name === name)!), ...rest];
	return [...ranked.filter((one) => !one.until), ...ranked.filter((one) => one.until).sort((a, b) => a.until! - b.until!)];
}

/** The account that a new process in `cwd` takes: `keep` while it is free, else the first in `order`. None runs on
 * the login of the machine. It fails when every account reached a limit. */
export function pick(settings: Settings, cwd: string, keep?: string): Account | undefined {
	const all = accounts();
	if (!all.length) return undefined;
	const kept = all.find((one) => one.name === keep);
	if (kept && !share(kept.name).until) return kept;
	const [first] = order(settings, cwd);
	if (first && !first.until) return all.find((one) => one.name === first.name);
	const ends = all.map((one) => `${one.name} until ${when(share(one.name).until!)}`).join(", ");
	throw new Error(`Every Claude account reached its limit: ${ends}.`);
}
