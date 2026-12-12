import { useSyncExternalStore } from "react"

import { Progress } from "@/components/ui/progress"

import { attachmentOpenProgress } from "./attachmentOpenProgress"

/**
 * The bar a tapped file streams behind.
 *
 * A tap copies the file straight to the phone's disk and opens it in the viewer; between the tap and the viewer a
 * big file leaves the page staring at nothing for seconds. The app frames that transfer on the same rail the upload
 * list uses, named by the file's name, and this bar is what those frames draw: one fixed card over whatever view the
 * tap happened in, with the percentage moving while bytes move.
 */
export function AttachmentOpenProgressBar(): JSX.Element | null {
	const progress = useSyncExternalStore(
		attachmentOpenProgress.subscribe,
		attachmentOpenProgress.get,
		attachmentOpenProgress.get,
	)
	if (!progress) {
		return null
	}
	const percent = Math.min(100, Math.max(0, Math.round((progress.sentBytes / progress.totalBytes) * 100)))
	return (
		<div
			aria-live="polite"
			className="fixed bottom-4 left-1/2 z-50 w-80 -translate-x-1/2 rounded-lg border bg-background p-3 shadow-lg"
			role="status">
			<div className="mb-2 flex items-baseline justify-between gap-2 text-xs">
				<span className="truncate font-medium">Opening {progress.fileName}</span>
				<span className="shrink-0 tabular-nums text-muted-foreground">{percent}%</span>
			</div>
			<Progress className="h-1.5" value={percent} />
		</div>
	)
}
