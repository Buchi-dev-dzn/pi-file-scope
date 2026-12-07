/**
 * TEST-ONLY extension: registers a scripted, offline "faux" model provider so the
 * smoke test can drive real tool calls through Pi without any API or network.
 *
 * A user prompt of the form `TOOLS <json array of {name, arguments}>` makes the
 * model emit exactly those tool calls; after tool results it replies "done".
 */
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function textOf(message: any): string {
	if (typeof message?.content === "string") return message.content;
	if (Array.isArray(message?.content)) {
		return message.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
	}
	return "";
}

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-scope", name: "Faux scope test model" }] });
	let counter = 0;
	const respond = (context: any) => {
		faux.appendResponses([respond]); // re-arm for the next request
		const messages: any[] = context?.messages ?? [];
		const last = messages.at(-1);
		if (last?.role === "user") {
			const text = textOf(last).trim();
			if (text.startsWith("TOOLS ")) {
				const calls = JSON.parse(text.slice(6)) as { name: string; arguments: Record<string, unknown> }[];
				return fauxAssistantMessage(
					calls.map((c) => fauxToolCall(c.name, c.arguments, { id: `call_${++counter}` })),
					{ stopReason: "toolUse" },
				);
			}
		}
		return fauxAssistantMessage(fauxText("done"));
	};
	faux.setResponses([respond]);
	pi.registerProvider(faux.provider as any);
}
