import { getSettingsListTheme, type ExtensionAPI, type ExtensionContext, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { SettingsList, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { discoverAgents, modelReference, resolveAgentThinking, splitModel } from "./agents.ts";
import { mergeSettings, modelConfigPath, readRoleSettings, roleOverride, thinkingLevels, updateRoleSettings } from "./model-config.ts";

const reset = "";
const oneLine = (text: string) => stripTerminalSequences(text).replace(/\s+/g, " ");

function selectModel(ctx: ExtensionContext, role: string, current = reset) {
	const refs = [...new Set(ctx.modelRegistry.getAvailable().map(modelReference))].sort();
	if (current && !refs.includes(current)) refs.unshift(current);
	const title = refs.length ? `${role}：选择子代理模型` : `${role}：无可用模型，请先用 /login 配置凭据`;
	const options = [{ id: reset, label: "清除此级设置（继承上级）" }, ...refs.map((id) => ({ id, label: oneLine(id) }))];
	return ctx.ui.custom<string | undefined>((_tui, theme, _keys, done) => {
		const items = options.map(({ id, label }) => ({ id, label, currentValue: id === current ? "当前" : "", values: [id] }));
		const list = new SettingsList(items, 10, getSettingsListTheme(), done, () => done(undefined), { enableSearch: true });
		if (current) list.selectItem(current);
		return {
			capturesViewportInput: list.capturesViewportInput,
			render: (width) => [theme.fg("accent", truncateToWidth(title, width)), ...list.render(width)],
			invalidate: () => list.invalidate(),
			handleInput: (data) => list.handleInput(data),
		};
	}, { blocked: { kind: "question", message: title } });
}

async function selectThinking(ctx: ExtensionContext, role: string, current?: string) {
	const model = ctx.modelRegistry.getAvailable().find((item) => modelReference(item) === current);
	const levels = model ? getSupportedThinkingLevels(model) : thinkingLevels;
	const clear = "清除此级设置（继承上级）";
	const value = await ctx.ui.select(`${role} · ${oneLine(current ?? "继承")} · 选择思考深度`, [clear, ...levels]);
	return value === clear ? reset : value;
}

export const modelSettingsCommand: Parameters<ExtensionAPI["registerCommand"]>[1] = {
	description: "Set model and thinking level per subagent role",
	async handler(args, ctx) {
		const scope = args.trim() || "local";
		if (scope !== "local" && scope !== "global") return ctx.ui.notify("用法：/subagents [local|global] on|off，或 /subagents [local|global] 配置角色模型", "warning");
		const file = modelConfigPath(scope === "local" ? ctx.cwd : undefined);
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			const message = `/subagents 仅支持 Pi TUI。也可编辑 ${file} 的 models 和 thinkingLevels 配置。`;
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else process.stderr.write(`${message}\n`);
			return;
		}
		try {
			const settings = readRoleSettings(file);
			const draft = structuredClone(settings);
			const defaults = scope === "local" ? readRoleSettings() : { models: {}, thinkingLevels: {} };
			while (true) {
				const effective = mergeSettings(defaults, draft);
				const inherited = ctx.model && modelReference(ctx.model);
				const rows = discoverAgents(ctx.cwd, "user", effective).agents.map((agent) => {
					const role = agent.name;
					const override = roleOverride(draft.models, role);
					const current = typeof override === "string" ? override.trim() : reset;
					const parsed = splitModel(agent.model);
					const model = parsed.model ?? (inherited && `${inherited}（继承 Master）`);
					const level = resolveAgentThinking(agent, ctx.thinkingLevel) ?? parsed.level;
					const label = oneLine(`${role} · ${model ?? "继承"} · ${level ?? "继承"}`);
					return { role, current, label };
				});
				if (!rows.length) return ctx.ui.notify("没有可配置的子代理角色。", "warning");
				const choice = await ctx.ui.select(`${scope} · 角色 · Model · Thinking level · Esc 保存退出`, rows.map(({ label }) => label));
				const selected = rows.find(({ label }) => label === choice);
				if (!selected) break;
				const { role, current } = selected;
				const model = await selectModel(ctx, oneLine(role), current);
				if (model === undefined) continue;
				const target = model || discoverAgents(ctx.cwd, "user", defaults).agents.find((a) => a.name === role)?.model || inherited;
				const level = await selectThinking(ctx, oneLine(role), splitModel(target).model);
				if (level === undefined) continue;
				for (const [key, value] of [["models", model], ["thinkingLevels", level]] as const) {
					if (value) draft[key] = { ...draft[key], [role]: value };
					else delete draft[key][role];
				}
			}
			const changed = await withFileMutationQueue(file, async () => updateRoleSettings(file, settings, draft));
			if (changed) ctx.ui.notify(`${scope} · 设置已保存，仅对新派任务生效。`, "info");
		} catch (error) {
			ctx.ui.notify(`${file}：${error instanceof Error ? error.message : String(error)}`, "error");
		}
	},
};
