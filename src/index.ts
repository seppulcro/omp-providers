// omp-providers: a widget below the prompt with one row per provider omp is set up to use.
//
//   ✻ Claude ▶ Opus 5.5 main   │ ○         │ 5h ━━━━━━━━──── 52% ↻ 4:01 │ 7d ━━━━─────── 41% ↻ 2d 4h │ Σ 63%
//   K Kimi   ▶ K3.1 Pro delegate│ ⠹ 0:42 ×3 │ 5h ━━━━━━━━━━━─ 97% ↻ 2:31 │ mo ━━─────────── 24% ↻ 9d 2h │ Σ 37%
//     ├─ Scout   ⠹ grep  Finding callers  0:03 / 1:12
//
// - Roles from omp: main = ctx.models.current() (follows /model), delegate = the @delegate model role,
//   then every other provider with usage data ("available"), so you can see when one is usable again.
// - Activity from session events: agent_start/agent_end per agent (main and subagents share this module),
//   tool_execution_start/end for each agent's current step, the main session's `task` calls for queued agents.
// - Quotas from the host's usage cache, the reports /usage shows: ctx.modelRegistry.authStorage.usage.reports(),
//   refreshed at usage.refreshInterval.
// - Work share (Σ): model turns per provider over the last 5 h, counted from turn_end in every session, seeded
//   from the current session's history.
// - Responsive: full width with bars that grow to fill it; narrower terminals drop reset times and the work
//   column, then collapse to logo, model, state and the first quota.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

interface Brand {
	name: string;
	logo: string; // omarchy.ttf glyph; ~/.config/fontconfig/conf.d/50-omarchy-ai-icons.conf routes it past JetBrainsMono
	rgb: [number, number, number];
}

// Provider palette: logo and brand colour (Claude Code's orange; Kimi's signature blue from its brand book).
const BRANDS: Record<string, Brand> = {
	anthropic: { name: "Claude", logo: "\ue90e", rgb: [217, 119, 87] },
	"kimi-code-global": { name: "Kimi", logo: "\ue91d", rgb: [0, 124, 255] },
};
// Quota windows shown, with their short label. Kimi's "Monthly code" repeats its monthly total, so it is skipped.
const WINDOWS: Record<string, string> = { "5h": "5h", "7d": "7d", limit_month_total: "mo" };
const ICON = { idle: "○", reset: "↻", work: "Σ", agents: "×", queued: "◌" };

const WORK_WINDOW_MS = 5 * 60 * 60_000;
// usage.refreshInterval values; "off" leaves the quotas as fetched at start.
const REFRESH_MS: Record<string, number> = { "30s": 30_000, "1m": 60_000, "5m": 5 * 60_000 };
const SPIN_MS = 100; // spinner frame while anything works
const TICK_MS = 1_000; // countdowns while idle
const BAR_MIN = 6;
const BAR_MAX = 24;

type RoleLabel = "main" | "delegate" | "available";
interface Role {
	label: RoleLabel;
	provider: string;
	model: string;
}
interface Limit {
	window: { id: string; resetsAt?: number };
	amount: { usedFraction: number };
}
interface Activity {
	provider: string;
	since: number;
	name: string; // "main", or the subagent's id
	sub: boolean;
	tool?: string; // current (or last) tool call
	intent?: string; // its stated intent, the `i` argument omp's tools take
	toolSince?: number;
	toolDone?: boolean; // the tool finished; the agent is thinking about its next step
}

// Shared by every session this process runs: extension factories run once per session (main and in-process
// subagents), so all of them report here. agent id → what it is doing right now.
const active = new Map<string, Activity>();
// Main session's running `task` calls → subagent count, for agents that have not started yet.
const taskCalls = new Map<string, number>();
let delegateSince: number | undefined;
// Finished model turns: provider and time, every session.
const turns: { provider: string; at: number }[] = [];

const rec = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : {};

/**
 * This plugin's settings: the defaults declared in package.json "omp.settings", overlaid with what the user set
 * (`omp plugin config set omp-providers <key> <value>` or /extensions), which omp keeps in the plugins lockfile.
 */
function pluginConfig(name: string): Record<string, unknown> {
	const read = (path: string) => {
		try {
			return rec(JSON.parse(readFileSync(path, "utf8")));
		} catch {
			return {};
		}
	};
	const declared = rec(rec(read(join(import.meta.dir, "..", "package.json")).omp).settings);
	const defaults = Object.fromEntries(Object.entries(declared).map(([k, v]) => [k, rec(v).default]));
	const user = rec(rec(read(join(homedir(), ".omp", "plugins", "omp-plugins.lock.json")).settings)[name]);
	return { ...defaults, ...user };
}
const config = pluginConfig("omp-providers");
// Agent rows under each provider: shown or hidden (agentsShortcut), starting from the `agents` setting.
let showAgents = config.agents !== "collapsed";
let repaint: (() => void) | undefined;

/** Short countdown: m:ss under an hour, h:mm under a day, then days and hours. */
function until(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 3600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
	if (s < 86_400) return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
	return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}

/** Elapsed m:ss or h:mm:ss. */
function clock(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
	return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
}

/** Pads every column to its widest cell across rows (cells are styled text), so the rows line up. */
function align(table: string[][]): string[][] {
	const widths: number[] = [];
	for (const row of table) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, visibleWidth(cell))));
	return table.map(row => widths.map((w, i) => (row[i] ?? "") + " ".repeat(w - visibleWidth(row[i] ?? ""))));
}

const rgbOf = (hex: string) => [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16)).join(";");

export default function (pi: ExtensionAPI) {
	pi.registerShortcut(String(config.agentsShortcut), {
		description: "omp-providers: show or hide the agent rows under each provider",
		handler: () => {
			showAgents = !showAgents;
			repaint?.();
		},
	});

	let mainId: string | undefined;

	// An agent is busy from its loop's start to its end. Provider requests outside a loop (prompt-cache warming,
	// title side requests) do not count; inside one they keep the provider current (a fallback can switch it).
	pi.on("agent_start", (_event, ctx) => {
		const model = ctx.models.current();
		if (!model) return;
		const sub = ctx.agent.kind === "sub";
		active.set(ctx.agent.id, { provider: model.provider, since: Date.now(), name: sub ? ctx.agent.id : "main", sub });
	});
	pi.on("before_provider_request", (_event, ctx) => {
		const run = active.get(ctx.agent.id);
		if (run && ctx.model) run.provider = ctx.model.provider;
		return undefined;
	});
	pi.on("agent_end", (_event, ctx) => {
		active.delete(ctx.agent.id);
	});
	pi.on("turn_end", (_event, ctx) => {
		if (ctx.model) turns.push({ provider: ctx.model.provider, at: Date.now() });
	});
	// Every agent's current step: the tool it runs and the intent it gave for it.
	pi.on("tool_execution_start", (event, ctx) => {
		const run = active.get(ctx.agent.id);
		const args: unknown = event.args;
		const intent = args && typeof args === "object" && "i" in args && typeof args.i === "string" ? args.i : undefined;
		if (run) Object.assign(run, { tool: event.toolName, intent, toolSince: Date.now(), toolDone: false });
		// The main session's `task` calls: how many subagents are out on the delegate right now.
		if (ctx.agent.id !== mainId || event.toolName !== "task") return;
		const tasks = args && typeof args === "object" && "tasks" in args && Array.isArray(args.tasks) ? args.tasks.length : 1;
		taskCalls.set(event.toolCallId, tasks);
		delegateSince ??= Date.now();
	});
	pi.on("tool_execution_end", (event, ctx) => {
		const run = active.get(ctx.agent.id);
		if (run) Object.assign(run, { toolDone: true, toolSince: Date.now() });
		if (ctx.agent.id !== mainId || !taskCalls.delete(event.toolCallId)) return;
		if (taskCalls.size === 0) delegateSince = undefined;
	});

	pi.on("session_start", async (_event, ctx) => {
		// Only the interactive main session draws the widget.
		if (!ctx.sessionModes || ctx.agent.kind !== "main") return;
		mainId = ctx.agent.id;
		let quotas = new Map<string, Limit[]>();
		let requestRender: (() => void) | undefined;
		let frame = 0;

		// Seed the work share with this session's own turns from the last 5 h (a resumed session).
		const since = Date.now() - WORK_WINDOW_MS;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const at = Date.parse(entry.timestamp);
			if (at >= since && entry.message.provider) turns.push({ provider: entry.message.provider, at });
		}

		const setting = (id: string): unknown => {
			try {
				return lookup(id)?.get(pi.pi.settings);
			} catch {
				return undefined;
			}
		};

		const roles = (): Role[] => {
			const out: Role[] = [];
			const main = ctx.models.current();
			if (main) out.push({ label: "main", provider: main.provider, model: main.name ?? main.id });
			// The delegate stays listed even when it shares the main model's provider: running `task` calls
			// belong to its row.
			const delegate = ctx.models.resolve("@delegate");
			if (delegate) out.push({ label: "delegate", provider: delegate.provider, model: delegate.name ?? delegate.id });
			// Every other provider with usage data, with the model you would switch to.
			const seen = new Set(out.map(r => r.provider));
			const preferred = ctx.models.resolve("@default");
			for (const provider of [...quotas.keys()].filter(p => !seen.has(p)).sort()) {
				const model = (preferred?.provider === provider ? preferred : undefined) ?? ctx.models.list().find(m => m.provider === provider);
				out.push({ label: "available", provider, model: model?.name ?? model?.id ?? provider });
			}
			return out;
		};

		const workShare = (): Map<string, number> | undefined => {
			const cutoff = Date.now() - WORK_WINDOW_MS;
			while (turns.length && turns[0].at < cutoff) turns.shift();
			if (turns.length === 0) return undefined;
			const counts = new Map<string, number>();
			for (const t of turns) counts.set(t.provider, (counts.get(t.provider) ?? 0) + 1);
			return new Map([...counts].map(([p, n]) => [p, Math.round((n / turns.length) * 100)]));
		};

		const rows = (width: number): string[] => {
			const theme = currentTheme();
			const sym = (key: string) => theme.symbols.symbol(key);
			const spinner = theme.symbols.spinnerFrames;
			const spin = () => theme.fg("accent", spinner[frame % spinner.length]);
			const now = Date.now();
			const mode = width >= 110 ? "full" : width >= 72 ? "medium" : "compact";
			const providers = roles();
			const share = mode === "full" ? workShare() : undefined;
			const windows = providers.map(role => {
				const list = (quotas.get(role.provider) ?? []).filter(l => WINDOWS[l.window.id]);
				return mode === "compact" ? list.slice(0, 1) : list;
			});
			const columns = Math.max(0, ...windows.map(w => w.length));

			const build = (barWidth: number): string[][] =>
				providers.map((role, i) => {
					const brand = BRANDS[role.provider];
					// Only this role's own agents: main counts itself, the delegate its subagents (plus dispatched
					// task calls that have not started yet).
					const users = [...active.values()].filter(a => a.provider === role.provider && a.sub === (role.label === "delegate"));
					let agents = users.length;
					let start = users.length ? Math.min(...users.map(a => a.since)) : undefined;
					if (role.label === "delegate" && taskCalls.size) {
						agents = Math.max(agents, [...taskCalls.values()].reduce((a, n) => a + n, 0));
						start = Math.min(start ?? Infinity, delegateSince ?? now);
					}
					const state =
						start === undefined
							? theme.fg("dim", ICON.idle)
							: `${spin()} ${theme.fg("muted", clock(now - start))}${role.label === "delegate" && agents ? theme.fg("dim", ` ${ICON.agents}${agents}`) : ""}`;
					// The chip already names the brand: "Claude Opus 5.5" → "Opus 5.5".
					const model = brand && role.model.startsWith(`${brand.name} `) ? role.model.slice(brand.name.length + 1) : role.model;
					const title =
						mode === "compact"
							? theme.fg("text", model)
							: `${theme.fg("text", model)} ${theme.fg(role.label === "available" ? "dim" : "muted", role.label)}`;

					const cells = [brand ? (mode === "compact" ? brand.logo : `${brand.logo} ${brand.name}`) : role.provider, title, state];
					for (let c = 0; c < columns; c++) {
						const limit = windows[i][c];
						if (!limit) {
							cells.push("");
							continue;
						}
						const used = limit.amount.usedFraction;
						const tone = used < 0.5 ? "success" : used < 0.8 ? "warning" : "error";
						const filled = Math.round(used * barWidth);
						const bar = theme.fg(tone, "━".repeat(filled)) + theme.fg("dim", "─".repeat(barWidth - filled));
						let text = `${theme.fg("muted", WINDOWS[limit.window.id])} ${bar} ${theme.fg(tone, `${String(Math.round(used * 100)).padStart(3)}%`)}`;
						if (mode === "full" && limit.window.resetsAt) text += theme.fg("dim", ` ${ICON.reset} ${until(limit.window.resetsAt - now)}`);
						cells.push(text);
					}
					if (share) cells.push(`${theme.fg("dim", ICON.work)} ${theme.fg("text", `${String(share.get(role.provider) ?? 0).padStart(3)}%`)}`);
					return cells;
				});

			// The row's chrome: chip, powerline cap, and a separator between cells.
			const style = String(setting("statusLine.separator") ?? "powerline-thin");
			const arrow = style.startsWith("powerline") ? sym("sep.powerlineLeft") : "";
			const sepGlyph = style.startsWith("powerline") ? sym("sep.powerlineThinLeft") : sym("sep.pipe");
			const sep = ` ${theme.fg("statusLineSep", sepGlyph)} `;
			const sepWidth = visibleWidth(sep);
			const widthOf = (cells: string[]) => 2 + cells.reduce((w, c) => w + visibleWidth(c), 0) + visibleWidth(arrow) + 2 + (cells.length - 2) * sepWidth;

			// Bars grow to fill the terminal: measure at the minimum, then hand the spare width to the bar columns.
			let table = align(build(BAR_MIN));
			if (mode !== "compact" && columns > 0) {
				const spare = width - Math.max(...table.map(widthOf)) - 1;
				const bar = Math.min(BAR_MAX, BAR_MIN + Math.floor(Math.max(0, spare) / columns));
				if (bar > BAR_MIN) table = align(build(bar));
			}

			const bandRgb = rgbOf(theme.hex("statusLineBg"));
			const band = `\x1b[48;2;${bandRgb}m`;
			// One band row: a lead (chip, or the agent marker), the cap, cells split by the separator, then the
			// band filled to the full width and closed with the cap.
			const bandRow = (lead: string, rgb: string, cells: string[]) => {
				const body = `${band}\x1b[38;2;${rgb}m${arrow}\x1b[39m ${cells.join(`${band}${sep}${band}`)}`;
				const line = truncate(`${lead}${body}`, width - visibleWidth(arrow));
				const fill = Math.max(0, width - visibleWidth(line) - visibleWidth(arrow));
				return `${line}${band}${" ".repeat(fill)}\x1b[49m\x1b[38;2;${bandRgb}m${arrow}\x1b[39m`;
			};
			const rgbFor = (provider: string) => (BRANDS[provider]?.rgb ?? [160, 160, 160]).join(";");
			const chipWidth = table.length ? visibleWidth(table[0][0]) + 2 : 0;
			const providerRows = table.map((cells, i) => {
				const rgb = rgbFor(providers[i].provider);
				const [head, ...rest] = cells;
				return bandRow(`\x1b[48;2;${rgb}m\x1b[38;2;16;16;16m\x1b[1m ${head} \x1b[22m`, rgb, rest);
			});

			// Under each provider, one band row per agent working on it, in the same design: the chip column
			// holds a tree marker in the provider's colour, then the agent, its current step, intent and times.
			const agentRows = (provider: string, delegate: boolean): string[] => {
				if (!showAgents) return [];
				const runs = [...active.values()]
					.filter(a => a.provider === provider && a.sub === delegate)
					.sort((a, b) => a.since - b.since);
				const lines = runs.map(run => {
					const working = run.tool && !run.toolDone;
					const step = working ? `${spin()} ${theme.fg("muted", run.tool ?? "")}` : `${theme.fg("dim", "…")} ${theme.fg("muted", "thinking")}`;
					const cells = [theme.fg("text", run.name), step];
					if (mode !== "compact") cells.push(working && run.intent ? theme.fg("text", run.intent) : "");
					cells.push(theme.fg("dim", `${clock(now - (run.toolSince ?? run.since))} / ${clock(now - run.since)}`));
					return cells;
				});
				const started = runs.filter(r => r.sub).length;
				const queued = delegate ? [...taskCalls.values()].reduce((a, n) => a + n, 0) - started : 0;
				if (queued > 0) lines.push([theme.fg("text", `+${queued}`), theme.fg("dim", `${ICON.queued} starting`)]);
				const rgb = rgbFor(provider);
				const branch = sym("tree.branch") || "├─";
				const last = sym("tree.last") || "└─";
				return align(lines).map((cells, i) => {
					const marker = i === lines.length - 1 ? last : branch;
					const lead = `${" ".repeat(Math.max(0, chipWidth - visibleWidth(marker) - 1))}\x1b[38;2;${rgb}m${marker}\x1b[39m `;
					return bandRow(lead, rgb, cells);
				});
			};

			return providers.flatMap((role, i) => [providerRows[i], ...agentRows(role.provider, role.label === "delegate")]);
		};

		ctx.ui.setWidget(
			"providers",
			ui => {
				requestRender = () => ui.requestRender();
				repaint = requestRender;
				return { render: rows };
			},
			{ placement: "belowEditor" },
		);

		// The same reports /usage shows: the host's usage cache, no subprocess.
		const fetch = async () => {
			try {
				const reports = (await ctx.modelRegistry.authStorage.usage.reports()) ?? [];
				quotas = new Map(reports.map(r => [r.provider, r.limits]));
				requestRender?.();
			} catch {
				// Keep the last quotas when a provider's usage endpoint fails.
			}
		};
		await fetch();
		const refresh = REFRESH_MS[String(setting("usage.refreshInterval") ?? "5m")];
		if (refresh) ctx.setInterval(fetch, refresh);

		// Spinner frames while anything works; countdowns once a second otherwise.
		let last = 0;
		ctx.setInterval(() => {
			// The session's own idle state is the authority for the main agent (covers a missed agent_end).
			if (ctx.isIdle()) active.delete(ctx.agent.id);
			const busy = active.size > 0 || taskCalls.size > 0;
			frame++;
			if (busy || Date.now() - last >= TICK_MS) {
				last = Date.now();
				requestRender?.();
			}
		}, SPIN_MS);
	});
}
