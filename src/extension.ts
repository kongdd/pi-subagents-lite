import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import upstream from "./index.ts";
import { discoverAgents } from "./agents/agents.ts";

export default function (pi: ExtensionAPI) {
	// 拦截上游的工具注册，其他 API 原样转发。
	const wrapped = new Proxy(pi, {
		get(target, key, receiver) {
			if (key !== "registerTool") return Reflect.get(target, key, receiver);
			return (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => {
				if (tool.name !== "subagent") return target.registerTool(tool);
				const register = (cwd: string) => {
					// 将用户级 Agent 的名称和说明加入工具描述，供模型选择。
					const agents = discoverAgents(cwd, "user").agents;
					const names = agents.map((agent) => `${agent.name}: ${agent.description}`).join("; ") || "none";
					target.registerTool({ ...tool, description: `${tool.description} Available user agents: ${names}.` });
				};
				register(process.cwd());
				// 会话启动后使用实际工作目录重新发现并注册。
				target.on("session_start", (_event, ctx) => register(ctx.cwd));
			};
		},
	});
	// 由上游实现注册 subagent，执行逻辑保持不变。
	upstream(wrapped);
}
