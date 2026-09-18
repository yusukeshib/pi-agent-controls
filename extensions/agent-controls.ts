import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

const setThinkingLevelSchema = Type.Object({
	level: StringEnum(THINKING_LEVELS, {
		description: "Thinking level to use for subsequent model calls",
	}),
});

type SetThinkingLevelInput = Static<typeof setThinkingLevelSchema>;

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
	thinking_level_after: Type.Optional(
		StringEnum(THINKING_LEVELS, {
			description:
				"Thinking level to apply after compaction, before the continuation starts",
		}),
	),
});

type CompactContextInput = Static<typeof compactContextSchema>;

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "get_thinking_level",
		label: "Get Thinking Level",
		description:
			"Get pi's current effective thinking level without changing it.",
		promptSnippet: "Get the current effective thinking level",
		parameters: Type.Object({}),
		async execute() {
			const effectiveLevel = pi.getThinkingLevel();
			return {
				content: [
					{ type: "text", text: `Current thinking level: ${effectiveLevel}.` },
				],
				details: { effectiveLevel },
			};
		},
	});

	pi.registerTool({
		name: "set_thinking_level",
		label: "Set Thinking Level",
		description:
			"Change pi's thinking level for subsequent model calls. The selected level may be clamped to the active model's capabilities.",
		promptSnippet: "Change the thinking level for subsequent model calls",
		promptGuidelines: [
			"Use set_thinking_level when task instructions call for a different reasoning level; report the effective level returned by the tool if it differs from the request.",
		],
		parameters: setThinkingLevelSchema,
		async execute(_toolCallId, params: SetThinkingLevelInput) {
			pi.setThinkingLevel(params.level);
			const effectiveLevel = pi.getThinkingLevel();
			return {
				content: [
					{
						type: "text",
						text: `Thinking level set to ${effectiveLevel}${effectiveLevel === params.level ? "" : ` (requested ${params.level})`}.`,
					},
				],
				details: { requestedLevel: params.level, effectiveLevel },
			};
		},
	});

	pi.registerTool({
		name: "compact_context",
		label: "Compact Context",
		description:
			"Compact the current pi session, optionally change the thinking level, then resume from an explicit continuation prompt. Compaction aborts the current agent turn.",
		promptSnippet:
			"Compact context and resume from an explicit continuation prompt",
		promptGuidelines: [
			"Call compact_context by itself, never in parallel with other tools, because compaction aborts the current agent turn.",
			"Before calling compact_context, persist any exact state that must survive lossy compaction and include the next action in continuation.",
		],
		parameters: compactContextSchema,
		async execute(
			_toolCallId,
			params: CompactContextInput,
			_signal,
			_onUpdate,
			ctx,
		) {
			const resume = (status: string) => {
				if (params.thinking_level_after) {
					pi.setThinkingLevel(params.thinking_level_after);
				}
				// compact() can finish while the tool's originating prompt is still
				// unwinding. Defer the new prompt to avoid the prompt-in-progress guard.
				setTimeout(() => {
					pi.sendUserMessage(`${status}\n\n${params.continuation}`, {
						deliverAs: "followUp",
					});
				}, 0);
			};

			ctx.compact({
				customInstructions: params.instructions,
				onComplete: () => resume("Context compaction completed."),
				onError: (error) =>
					resume(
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
					thinkingLevelAfter: params.thinking_level_after,
					hasCustomInstructions: Boolean(params.instructions),
				},
				terminate: true,
			};
		},
	});
}
