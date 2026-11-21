import { EmptyRequest } from "@shared/proto/cline/common"
import { AddLocalMcpServerRequest, AddRemoteMcpServerRequest, McpServers } from "@shared/proto/cline/mcp"
import { convertProtoMcpServersToMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import { VSCodeButton, VSCodeLink, VSCodeRadio, VSCodeRadioGroup, VSCodeTextField } from "@vscode/webview-ui-toolkit/react"
import { useState } from "react"
import { PLATFORM_CONFIG, PlatformType } from "@/config/platform.config"
import { LINKS } from "@/constants"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { McpServiceClient } from "@/services/grpc-client"

type TransportType = "streamableHttp" | "sse" | "stdio"

/**
 * `KEY=value` pairs separated by newlines or semicolons — the shape the settings file stores.
 *
 * Semicolons matter on a phone: the argument and environment fields are single-line inputs there, so a newline cannot be
 * typed at all, and "one per line" would make both unreachable. A malformed pair is an error rather than something to skip:
 * a token typed without its name would otherwise reach the server as nothing, and show up as an auth failure three screens
 * away.
 */
export function parseEnvPairs(text: string): { env: Record<string, string>; error: string } {
	const env: Record<string, string> = {}
	for (const raw of text.split(/[\n;]/)) {
		const line = raw.trim()
		if (!line || line.startsWith("#")) {
			continue
		}
		const separator = line.indexOf("=")
		const key = separator === -1 ? "" : line.slice(0, separator).trim()
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
			return { env: {}, error: `"${line}" is not KEY=value with a valid variable name` }
		}
		env[key] = line.slice(separator + 1).trim()
	}
	return { env, error: "" }
}

type AddRemoteServerFormProps = {
	onServerAdded: () => void
	onCancel?: () => void
	showEditConfiguration?: boolean
	/**
	 * Open the form already on one transport. A phone has a separate "Add Local Server" entry point, and making someone pick
	 * the third radio button in a form titled "Remote Server" to reach the command fields they came for is how an option ends
	 * up invisible.
	 */
	initialTransport?: TransportType
}

const AddRemoteServerForm = ({
	onCancel,
	onServerAdded,
	showEditConfiguration = true,
	initialTransport = "streamableHttp",
}: AddRemoteServerFormProps) => {
	const [serverName, setServerName] = useState("")
	const [serverUrl, setServerUrl] = useState("")
	const [command, setCommand] = useState("")
	const [argsText, setArgsText] = useState("")
	const [envText, setEnvText] = useState("")
	const [transportType, setTransportType] = useState<TransportType>(initialTransport)
	const [isSubmitting, setIsSubmitting] = useState(false)
	const [error, setError] = useState("")
	const { setMcpServers } = useExtensionState()

	// A server that runs as a process can only be started by a host that owns the machine it runs on. On VS Code the file
	// editor below is how a local server is configured, so the option is not offered there.
	const isStandalone = PLATFORM_CONFIG.type === PlatformType.STANDALONE
	// Newline or semicolon: on a phone these fields are single-line, so "one per line" alone would leave an argument unreachable.
	const args = argsText
		.split(/[\n;]/)
		.map((arg) => arg.trim())
		.filter((arg) => arg.length > 0)

	const applyServers = (servers: McpServers) => {
		setMcpServers(convertProtoMcpServersToMcpServers(servers.mcpServers))
		setServerName("")
		setServerUrl("")
		setCommand("")
		setArgsText("")
		setEnvText("")
		onServerAdded()
	}

	const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
		e.preventDefault()

		if (!serverName.trim()) {
			setError("Server name is required")
			return
		}

		if (transportType === "stdio") {
			if (!command.trim()) {
				setError("Command is required")
				return
			}
			const parsedEnv = parseEnvPairs(envText)
			if (parsedEnv.error) {
				setError(parsedEnv.error)
				return
			}
			setError("")
			setIsSubmitting(true)
			try {
				const servers: McpServers = await McpServiceClient.addLocalMcpServer(
					AddLocalMcpServerRequest.create({
						serverName: serverName.trim(),
						command: command.trim(),
						args,
						env: parsedEnv.env,
					}),
				)
				setIsSubmitting(false)
				applyServers(servers)
			} catch (error) {
				setIsSubmitting(false)
				setError(error instanceof Error ? error.message : "Failed to add server")
			}
			return
		}

		if (!serverUrl.trim()) {
			setError("Server URL is required")
			return
		}

		try {
			new URL(serverUrl)
		} catch (_err) {
			setError("Invalid URL format")
			return
		}

		setError("")
		setIsSubmitting(true)

		try {
			const servers: McpServers = await McpServiceClient.addRemoteMcpServer(
				AddRemoteMcpServerRequest.create({
					serverName: serverName.trim(),
					serverUrl: serverUrl.trim(),
					transportType: transportType,
				}),
			)

			setIsSubmitting(false)

			applyServers(servers)
		} catch (error) {
			setIsSubmitting(false)
			setError(error instanceof Error ? error.message : "Failed to add server")
		}
	}

	return (
		<div className="p-4 px-5">
			<div className="text-(--vscode-foreground) mb-2">
				Add a remote MCP server by providing a name and its URL endpoint. Learn more{" "}
				<VSCodeLink href={LINKS.DOCUMENTATION.REMOTE_MCP_SERVER_DOCS} style={{ display: "inline" }}>
					here.
				</VSCodeLink>
			</div>

			<form onSubmit={handleSubmit}>
				<div className="mb-2">
					<VSCodeTextField
						className="w-full"
						disabled={isSubmitting}
						onChange={(e) => {
							setServerName((e.target as HTMLInputElement).value)
							setError("")
						}}
						placeholder="mcp-server"
						value={serverName}>
						Server Name
					</VSCodeTextField>
				</div>

				{transportType !== "stdio" && (
					<div className="mb-2">
						<VSCodeTextField
							className="w-full mr-4"
							disabled={isSubmitting}
							onChange={(e) => {
								setServerUrl((e.target as HTMLInputElement).value)
								setError("")
							}}
							placeholder="https://example.com/mcp-server"
							value={serverUrl}>
							Server URL
						</VSCodeTextField>
					</div>
				)}

				<div className="mb-3">
					<label className={`block text-sm font-medium mb-2 ${isSubmitting ? "opacity-50" : ""}`}>Transport Type</label>
					<VSCodeRadioGroup
						disabled={isSubmitting}
						onChange={(e) => {
							const value = (e.target as HTMLInputElement).value as TransportType
							setTransportType(value)
						}}
						value={transportType}>
						<VSCodeRadio checked={transportType === "streamableHttp"} value="streamableHttp">
							Streamable HTTP
						</VSCodeRadio>
						<VSCodeRadio checked={transportType === "sse"} value="sse">
							SSE (Legacy)
						</VSCodeRadio>
						{isStandalone && <VSCodeRadio value="stdio">Local process (stdio)</VSCodeRadio>}
					</VSCodeRadioGroup>
				</div>

				{transportType === "stdio" && (
					<>
						<div className="mb-2">
							<VSCodeTextField
								className="w-full"
								disabled={isSubmitting}
								onChange={(e) => {
									setCommand((e.target as HTMLInputElement).value)
									setError("")
								}}
								placeholder="node"
								value={command}>
								Command
							</VSCodeTextField>
						</div>

						<div className="mb-2">
							<VSCodeTextField
								className="w-full"
								disabled={isSubmitting}
								onChange={(e) => {
									setArgsText((e.target as HTMLInputElement).value)
									setError("")
								}}
								placeholder="/data/data/com.termux/files/home/server.js"
								value={argsText}>
								Arguments, one per line
							</VSCodeTextField>
						</div>

						<div className="mb-2">
							<VSCodeTextField
								className="w-full"
								disabled={isSubmitting}
								onChange={(e) => {
									setEnvText((e.target as HTMLInputElement).value)
									setError("")
								}}
								placeholder="API_KEY=...;TIMEOUT=30">
								Environment variables, separated by ; (optional)
							</VSCodeTextField>
						</div>

						<div className="mb-3 text-xs opacity-80">
							The server runs where your workspace does, and Cline talks to it over its standard input and output.
							Anything you set here is stored in the settings file on this device.
						</div>
					</>
				)}

				{error && <div className="mb-3 text-(--vscode-errorForeground)">{error}</div>}

				<VSCodeButton className="w-full" disabled={isSubmitting} type="submit">
					{isSubmitting ? "Connecting..." : "Add Server"}
				</VSCodeButton>

				{onCancel && (
					<VSCodeButton
						appearance="secondary"
						className="w-full"
						disabled={isSubmitting}
						onClick={onCancel}
						style={{ marginTop: "8px" }}
						type="button">
						Cancel
					</VSCodeButton>
				)}

				{showEditConfiguration && (
					<VSCodeButton
						appearance="secondary"
						onClick={() => {
							McpServiceClient.openMcpSettings(EmptyRequest.create({})).catch((error) => {
								console.error("Error opening MCP settings:", error)
							})
						}}
						style={{ width: "100%", marginBottom: "5px", marginTop: 15 }}>
						Edit Configuration
					</VSCodeButton>
				)}
			</form>
		</div>
	)
}

export default AddRemoteServerForm
