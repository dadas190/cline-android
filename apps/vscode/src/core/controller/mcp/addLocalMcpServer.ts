import type { AddLocalMcpServerRequest, McpServers } from "@shared/proto/cline/mcp"
import { Logger } from "@/shared/services/Logger"
import type { Controller } from "../index"

/**
 * Adds a server that runs as a process on the machine Cline is working on.
 *
 * This exists for hosts with no editor to open — Android adds its stdio servers through a form because the settings file
 * lives inside Termux, where the user cannot reach it. VS Code shows that file in an editor instead (`openMcpSettings`),
 * which is how a local server is configured here: a command line typed into a second UI would have to re-implement the
 * validation and previews the file already gets, and nothing on this host calls the RPC.
 *
 * @param controller The controller instance
 * @param request The request carrying the name, command, args and environment of the process to run
 * @returns never — this always throws on this host
 */
export async function addLocalMcpServer(_controller: Controller, request: AddLocalMcpServerRequest): Promise<McpServers> {
	Logger.error(`addLocalMcpServer is not supported in VS Code (server "${request.serverName}")`)

	throw new Error(
		"Add a local MCP server by editing cline_mcp_settings.json — open it from the MCP panel. This form is for hosts without a file editor.",
	)
}
