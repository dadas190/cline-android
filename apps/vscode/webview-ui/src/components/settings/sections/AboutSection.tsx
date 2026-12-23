import { EmptyRequest } from "@shared/proto/cline/common"
import { VSCodeLink } from "@vscode/webview-ui-toolkit/react"
import { isAndroidHost, PLATFORM_CONFIG } from "@/config/platform.config"
import { FileServiceClient } from "@/services/grpc-client"
import Section from "../Section"

interface AboutSectionProps {
	version: string
	/** The Android release tag (e.g. `17-dec-26-85`); only the Android host seeds it. */
	androidBuildTag?: string
	extensionVariant?: "legacy" | "next"
	renderSectionHeader: (tabId: string) => JSX.Element | null
}

const VARIANT_LABELS: Record<"legacy" | "next", string> = {
	legacy: "Legacy",
	next: "Next",
}

const ANDROID_REPOSITORY_URL = "https://github.com/dadas190/cline-android"

const AboutSection = ({ version, androidBuildTag, extensionVariant, renderSectionHeader }: AboutSectionProps) => {
	return (
		<div>
			{renderSectionHeader("about")}
			<Section>
				<div className="flex px-4 flex-col gap-2">
					<h2 className="text-lg font-semibold">
						Cline v{version}
						{extensionVariant && (
							<span className="ml-2 text-sm font-normal text-description">
								({VARIANT_LABELS[extensionVariant]})
							</span>
						)}
					</h2>
					{androidBuildTag && <p className="text-xs text-description">Android release {androidBuildTag}</p>}
					<p>
						An AI assistant that can use your CLI and Editor. Cline can handle complex software development tasks
						step-by-step with tools that let him create & edit files, explore large projects, use the browser, and
						execute terminal commands (after you grant permission).
					</p>

					<h3 className="text-md font-semibold">Community & Support</h3>
					<p>
						<VSCodeLink href="https://x.com/cline">X</VSCodeLink>
						{" • "}
						<VSCodeLink href="https://discord.gg/cline">Discord</VSCodeLink>
						{" • "}
						<VSCodeLink href="https://www.reddit.com/r/cline/"> r/cline</VSCodeLink>
					</p>

					<h3 className="text-md font-semibold">Development</h3>
					<p>
						<VSCodeLink href="https://github.com/cline/cline">GitHub</VSCodeLink>
						{" • "}
						<VSCodeLink href="https://github.com/cline/cline/issues"> Issues</VSCodeLink>
						{" • "}
						<VSCodeLink href="https://github.com/cline/cline/discussions/categories/feature-requests?discussions_q=is%3Aopen+category%3A%22Feature+Requests%22+sort%3Atop">
							{" "}
							Feature Requests
						</VSCodeLink>
					</p>
					{isAndroidHost() && (
						<p>
							<VSCodeLink href={ANDROID_REPOSITORY_URL}>Android on GitHub</VSCodeLink>
						</p>
					)}

					<h3 className="text-md font-semibold">Resources</h3>
					<p>
						<VSCodeLink href="https://docs.cline.bot/">Documentation</VSCodeLink>
						{" • "}
						<VSCodeLink href="https://cline.bot/">https://cline.bot</VSCodeLink>
						{PLATFORM_CONFIG.supportsThirdPartyNotices && (
							<>
								{" • "}
								<VSCodeLink
									href="#"
									onClick={(e) => {
										e.preventDefault()
										FileServiceClient.openThirdPartyNotices(EmptyRequest.create()).catch(console.error)
									}}>
									Third-Party Notices
								</VSCodeLink>
							</>
						)}
					</p>
				</div>
			</Section>
		</div>
	)
}

export default AboutSection
