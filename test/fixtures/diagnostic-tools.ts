import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function diagnosticTools(pi: ExtensionAPI): void {
	for (const name of ["diagnostic_active", "diagnostic_inactive"]) {
		pi.registerTool({
			name,
			label: name,
			description: "Test tool for MCP projection diagnostics",
			parameters: Type.Object({}),
			defaultActive: name === "diagnostic_active",
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	}
}
