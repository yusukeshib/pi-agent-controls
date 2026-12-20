import { StringEnum } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";

const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const SETTINGS_KEY = "agentControls";

interface Preset {
	name: string;
	provider: string;
	modelId: string;
	thinking: ThinkingLevel;
	description?: string;
}

interface PresetConfig {
	presets: Preset[];
	errors: string[];
}

type ModelLike = { provider: string; id: string; contextWindow?: number };

/** Number of other tool calls in the assistant message that issued `toolCallId`. */
function countSiblingToolCalls(
	ctx: Pick<ExtensionContext, "sessionManager">,
	toolCallId: string,
): number {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as {
			type: string;
			message?: { role?: string; content?: unknown };
		};
		if (entry.type !== "message" || entry.message?.role !== "assistant")
			continue;
		const content = Array.isArray(entry.message.content)
			? (entry.message.content as { type?: string; id?: string }[])
			: [];
		const calls = content.filter((c) => c.type === "toolCall");
		if (calls.some((c) => c.id === toolCallId)) return calls.length - 1;
	}
	return 0;
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return (
		typeof value === "string" &&
		(THINKING_LEVELS as readonly string[]).includes(value)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read and validate presets from `settings.json`:
 *
 * "agentControls": { "presets": { "<name>": { "model": "provider/id", "thinking": "low", "description": "..." } } }
 *
 * Invalid entries are dropped and reported so the agent can only select presets
 * that resolve to a known model and a valid thinking level.
 */
function loadPresets(pi: ExtensionAPI, ctx: ExtensionContext): PresetConfig {
	const settings = pi.getSettings() as unknown as Record<string, unknown>;
	const section = settings[SETTINGS_KEY];
	const errors: string[] = [];
	if (section === undefined) return { presets: [], errors };
	if (!isRecord(section)) {
		return { presets: [], errors: [`${SETTINGS_KEY} must be an object.`] };
	}
	const rawPresets = section.presets;
	if (rawPresets === undefined) return { presets: [], errors };
	if (!isRecord(rawPresets)) {
		return {
			presets: [],
			errors: [
				`${SETTINGS_KEY}.presets must be an object keyed by preset name.`,
			],
		};
	}

	const presets: Preset[] = [];
	for (const [name, raw] of Object.entries(rawPresets)) {
		const where = `${SETTINGS_KEY}.presets.${name}`;
		if (!name.trim()) {
			errors.push(`${SETTINGS_KEY}.presets has an empty preset name.`);
			continue;
		}
		if (!isRecord(raw)) {
			errors.push(`${where} must be an object.`);
			continue;
		}
		const { model, thinking, description } = raw;
		if (typeof model !== "string") {
			errors.push(`${where}.model must be a "provider/model-id" string.`);
			continue;
		}
		const slash = model.indexOf("/");
		if (slash <= 0 || slash === model.length - 1) {
			errors.push(`${where}.model "${model}" must be "provider/model-id".`);
			continue;
		}
		const provider = model.slice(0, slash);
		const modelId = model.slice(slash + 1);
		if (!ctx.modelRegistry.find(provider, modelId)) {
			errors.push(`${where}.model "${model}" is not a known model.`);
			continue;
		}
		if (!isThinkingLevel(thinking)) {
			errors.push(
				`${where}.thinking must be one of ${THINKING_LEVELS.join(", ")}.`,
			);
			continue;
		}
		if (description !== undefined && typeof description !== "string") {
			errors.push(`${where}.description must be a string.`);
			continue;
		}
		presets.push({ name, provider, modelId, thinking, description });
	}
	return { presets, errors };
}

function modelRef(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

function describePreset(preset: Preset): string {
	const base = `${preset.name}: ${preset.provider}/${preset.modelId}, thinking ${preset.thinking}`;
	return preset.description ? `${base} (${preset.description})` : base;
}

function findActivePreset(
	presets: Preset[],
	model: ModelLike | undefined,
	thinking: string,
): Preset | undefined {
	if (!model) return undefined;
	return presets.find(
		(preset) =>
			preset.provider === model.provider &&
			preset.modelId === model.id &&
			preset.thinking === thinking,
	);
}

interface AppliedPreset {
	preset: string;
	model: string;
	thinkingLevel: string;
	warnings: string[];
}

/** Switch model first: pi.setModel() re-derives the thinking level for the new model. */
async function applyPreset(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	preset: Preset,
): Promise<AppliedPreset> {
	const model = ctx.modelRegistry.find(preset.provider, preset.modelId);
	if (!model) {
		throw new Error(
			`Preset ${preset.name} model ${preset.provider}/${preset.modelId} is no longer available.`,
		);
	}
	const switched = await pi.setModel(model);
	if (!switched) {
		throw new Error(
			`Could not switch to ${modelRef(model)} for preset ${preset.name}: authentication is not configured for ${model.provider}.`,
		);
	}
	pi.setThinkingLevel(preset.thinking);
	const thinkingLevel = pi.getThinkingLevel();
	const warnings: string[] = [];
	if (thinkingLevel !== preset.thinking) {
		warnings.push(
			`Thinking level was clamped to ${thinkingLevel} (preset requests ${preset.thinking}).`,
		);
	}
	const tokens = ctx.getContextUsage()?.tokens;
	if (
		typeof tokens === "number" &&
		model.contextWindow > 0 &&
		tokens > model.contextWindow
	) {
		warnings.push(
			`Current context (~${tokens} tokens) exceeds ${modelRef(model)}'s context window (${model.contextWindow}); compact before continuing.`,
		);
	}
	return {
		preset: preset.name,
		model: modelRef(model),
		thinkingLevel,
		warnings,
	};
}

function formatApplied(applied: AppliedPreset): string {
	const lines = [
		`Preset ${applied.preset} active: ${applied.model}, thinking ${applied.thinkingLevel}.`,
		...applied.warnings,
	];
	return lines.join("\n");
}

function presetNameSchema(presets: Preset[], description: string): TSchema {
	const names = presets.map((preset) => preset.name);
	return StringEnum(names as [string, ...string[]], { description });
}

export default function (pi: ExtensionAPI) {
	let config: PresetConfig = { presets: [], errors: [] };

	const getPreset = (name: string): Preset => {
		const preset = config.presets.find((candidate) => candidate.name === name);
		if (!preset) {
			throw new Error(
				`Unknown preset "${name}". Available presets: ${config.presets.map((p) => p.name).join(", ") || "none"}.`,
			);
		}
		return preset;
	};

	const registerTools = () => {
		const { presets } = config;
		const hasPresets = presets.length > 0;
		const presetList = hasPresets
			? presets.map((preset) => `- ${describePreset(preset)}`).join("\n")
			: "No presets are configured.";

		pi.registerTool({
			name: "get_preset",
			label: "Get Preset",
			description: `Get the current model, effective thinking level, the matching preset, and the configured presets.\n\nPresets:\n${presetList}`,
			promptSnippet:
				"Get the current model/thinking preset and the configured presets",
			parameters: Type.Object({}),
			async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
				const model = ctx.model;
				const thinkingLevel = pi.getThinkingLevel();
				const active = findActivePreset(presets, model, thinkingLevel);
				const current = model ? modelRef(model) : "none";
				const lines = [
					`Current: ${current}, thinking ${thinkingLevel} (preset: ${active?.name ?? "custom"}).`,
					"",
					"Presets:",
					presetList,
				];
				if (config.errors.length > 0) {
					lines.push("", "Ignored invalid presets:", ...config.errors);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						model: model ? modelRef(model) : undefined,
						thinkingLevel,
						activePreset: active?.name,
						presets: presets.map((preset) => preset.name),
						errors: config.errors,
					},
				};
			},
		});

		const setPresetSchema = hasPresets
			? Type.Object({
					name: presetNameSchema(presets, "Preset to activate"),
				})
			: Type.Object({});

		pi.registerTool({
			name: "set_preset",
			label: "Set Preset",
			description: `Switch the model and thinking level for subsequent model calls to a configured preset. Only configured presets can be selected.\n\nPresets:\n${presetList}`,
			promptSnippet: "Switch model and thinking level to a configured preset",
			promptGuidelines: [
				"Use set_preset when task instructions call for a different preset; report the effective model and thinking level if they differ from the preset.",
			],
			parameters: setPresetSchema,
			exposure: hasPresets ? "direct" : "hidden",
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const { name } = params as { name?: string };
				if (!name) throw new Error("No presets are configured.");
				const applied = await applyPreset(pi, ctx, getPreset(name));
				return {
					content: [{ type: "text", text: formatApplied(applied) }],
					details: applied,
				};
			},
		});

		const compactContextSchema = Type.Object({
			instructions: Type.Optional(
				Type.String({
					description:
						"Optional instructions describing what the compaction summary must preserve",
				}),
			),
			continuation: Type.String({
				minLength: 1,
				description:
					"Prompt to send after compaction finishes. Include the exact next action and any plan-document path needed to resume safely.",
			}),
			...(hasPresets
				? {
						preset_after: Type.Optional(
							presetNameSchema(
								presets,
								"Preset to activate after compaction, before the continuation starts",
							),
						),
					}
				: {}),
		});
		type CompactContextInput = Static<typeof compactContextSchema> & {
			preset_after?: string;
		};

		pi.registerTool({
			name: "compact_context",
			label: "Compact Context",
			description: hasPresets
				? "Compact the current pi session, optionally switch to a configured preset, then resume from an explicit continuation prompt. Compaction aborts the current agent turn."
				: "Compact the current pi session, then resume from an explicit continuation prompt. Compaction aborts the current agent turn.",
			promptSnippet:
				"Compact context and resume from an explicit continuation prompt",
			promptGuidelines: [
				"Call compact_context by itself, never in parallel with other tools, because compaction aborts the current agent turn.",
				"Before calling compact_context, persist any exact state that must survive lossy compaction and include the next action in continuation.",
			],
			parameters: compactContextSchema,
			async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
				const params = rawParams as CompactContextInput;
				// Validate before compacting so a bad preset does not cost a compaction.
				const presetAfter = params.preset_after
					? getPreset(params.preset_after)
					: undefined;

				const resume = async (status: string) => {
					let presetStatus = "";
					if (presetAfter) {
						try {
							presetStatus = `\n${formatApplied(await applyPreset(pi, ctx, presetAfter))}`;
						} catch (error) {
							presetStatus = `\nFailed to activate preset ${presetAfter.name}: ${error instanceof Error ? error.message : String(error)}`;
						}
					}
					// compact() can finish while the tool's originating prompt is still
					// unwinding. Defer the new prompt to avoid the prompt-in-progress guard.
					setTimeout(() => {
						pi.sendUserMessage(
							`${status}${presetStatus}\n\n${params.continuation}`,
							{ deliverAs: "followUp" },
						);
					}, 0);
				};

				ctx.compact({
					customInstructions: params.instructions,
					onComplete: () => void resume("Context compaction completed."),
					onError: (error) =>
						void resume(
							`Context compaction failed: ${error.message}\nContinue without retrying compaction.`,
						),
				});

				return {
					content: [
						{
							type: "text",
							text: "Compaction started. This turn will stop and the supplied continuation will resume the session when compaction finishes.",
						},
					],
					details: {
						presetAfter: presetAfter?.name,
						hasCustomInstructions: Boolean(params.instructions),
					},
					terminate: true,
				};
			},
		});
	};

	// compact_context aborts the turn, so sibling calls from the same assistant
	// message can be cut off mid-run (for example a handoff-file write). Block it
	// when batched; the siblings still run and the model can retry it alone.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "compact_context") return;
		const siblings = countSiblingToolCalls(ctx, event.toolCallId);
		if (siblings > 0) {
			return {
				block: true,
				reason: `compact_context was called together with ${siblings} other tool call(s). Compaction aborts the turn and could cut them off, so it was not started. Let those calls finish, then call compact_context alone in its own message.`,
			};
		}
	});

	// Settings and the model registry are only available once a session is bound,
	// so tools are (re)registered per session with the presets as a closed enum.
	pi.on("session_start", async (_event, ctx) => {
		config = loadPresets(pi, ctx);
		registerTools();
		if (config.errors.length > 0 && ctx.hasUI) {
			ctx.ui.notify(
				`agent-controls: ignored invalid presets\n${config.errors.join("\n")}`,
				"warning",
			);
		}
	});
}
