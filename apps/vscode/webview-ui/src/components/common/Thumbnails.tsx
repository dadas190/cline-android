import { cn } from "@heroui/react"
import { StringRequest } from "@shared/proto/cline/common"
import React, { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useWindowSize } from "react-use"
import { FileServiceClient } from "@/services/grpc-client"

interface ThumbnailsProps {
	images: string[]
	files: string[]
	style?: React.CSSProperties
	setImages?: React.Dispatch<React.SetStateAction<string[]>>
	setFiles?: React.Dispatch<React.SetStateAction<string[]>>
	onHeightChange?: (height: number) => void
	className?: string
	/** The selected model has no image input: mark image thumbnails as going to be ignored. */
	imagesUnsupported?: boolean
}

const Thumbnails = ({
	images,
	files,
	style,
	setImages,
	setFiles,
	onHeightChange,
	className,
	imagesUnsupported = false,
}: ThumbnailsProps) => {
	const [hoveredIndex, setHoveredIndex] = useState<string | null>(null)
	const [openError, setOpenError] = useState<string | null>(null)
	/** The data URL of the image the lightbox is showing, or null when it is closed. */
	const [lightboxSrc, setLightboxSrc] = useState<string | null>(null)
	const containerRef = useRef<HTMLDivElement>(null)
	const { width } = useWindowSize()

	// Escape closes the preview, the way every image viewer on every platform agrees it should.
	useEffect(() => {
		if (!lightboxSrc) {
			return
		}
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setLightboxSrc(null)
			}
		}
		window.addEventListener("keydown", onKeyDown)
		return () => window.removeEventListener("keydown", onKeyDown)
	}, [lightboxSrc])

	useLayoutEffect(() => {
		if (containerRef.current) {
			let height = containerRef.current.clientHeight
			// some browsers return 0 for clientHeight
			if (!height) {
				height = containerRef.current.getBoundingClientRect().height
			}
			onHeightChange?.(height)
		}
		setHoveredIndex(null)
	}, [images, files, width, onHeightChange])

	const handleDeleteImages = (index: number) => {
		setImages?.((prevImages) => prevImages.filter((_, i) => i !== index))
	}

	const handleDeleteFiles = (index: number) => {
		setFiles?.((prevFiles) => prevFiles.filter((_, i) => i !== index))
	}

	const isDeletableImages = setImages !== undefined
	const isDeletableFiles = setFiles !== undefined

	/**
	 * A tap that fails has to say why where the tap happened. The host's refusal is a sentence worth reading - which
	 * gate is closed, which path could not be opened - and the desktop integration shows an error dialog for the same
	 * moment; swallowing the rejection here (console only) made an Android tap look ignored.
	 */
	const openAndReport = (request: Promise<unknown>, consoleMessage: string): void => {
		setOpenError(null)
		request.catch((err: unknown) => {
			console.error(consoleMessage, err)
			setOpenError(err instanceof Error ? err.message : String(err))
		})
	}

	/**
	 * Tapping a thumbnail enlarges it in the app: the bytes are already here (the data URL the page sent), so the
	 * preview needs no round trip and works whatever kind of workspace this is - an SSH one has no viewer app on the
	 * phone to hand it to, and asking the host anyway only stages bytes on a machine that cannot open them. Handing
	 * the image to an external viewer stays available as an explicit action inside the preview, for the devices that
	 * have one.
	 */
	const handleImageClick = (image: string) => {
		setLightboxSrc(image)
	}

	const handleOpenExternal = (): void => {
		if (!lightboxSrc) {
			return
		}
		setOpenError(null)
		FileServiceClient.openImage(StringRequest.create({ value: lightboxSrc }))
			.then(() => {
				// A viewer took it over; the in-app preview has nothing left to do.
				setLightboxSrc(null)
			})
			.catch((err: unknown) => {
				console.error("Failed to open image:", err)
				setOpenError(err instanceof Error ? err.message : String(err))
			})
	}

	const handleFileClick = (filePath: string) => {
		openAndReport(FileServiceClient.openFile(StringRequest.create({ value: filePath })), "Failed to open file:")
	}

	return (
		<div
			className={cn("flex flex-wrap", className)}
			ref={containerRef}
			style={{
				gap: 5,
				rowGap: 3,
				...style,
			}}>
			{images.map((image, index) => (
				<div
					key={`image-${index}`}
					onMouseEnter={() => setHoveredIndex(`image-${index}`)}
					onMouseLeave={() => setHoveredIndex(null)}
					style={{ position: "relative" }}>
					<img
						alt={`Thumbnail image-${index + 1}`}
						onClick={() => handleImageClick(image)}
						src={image}
						style={{
							width: 34,
							height: 34,
							objectFit: "cover",
							borderRadius: 4,
							cursor: "pointer",
							opacity: imagesUnsupported ? 0.55 : 1,
						}}
					/>
					{imagesUnsupported && (
						<div
							data-testid="image-unsupported-badge"
							style={{
								position: "absolute",
								top: -4,
								left: -4,
								width: 13,
								height: 13,
								borderRadius: "50%",
								backgroundColor: "var(--vscode-editorWarning-foreground)",
								display: "flex",
								justifyContent: "center",
								alignItems: "center",
							}}
							title="The selected model doesn't support images, so this image will be ignored.">
							<span
								className="codicon codicon-warning"
								style={{ color: "var(--vscode-editor-background)", fontSize: 9, fontWeight: "bold" }}
							/>
						</div>
					)}
					{isDeletableImages && hoveredIndex === `image-${index}` && (
						<div
							onClick={() => handleDeleteImages(index)}
							style={{
								position: "absolute",
								top: -4,
								right: -4,
								width: 13,
								height: 13,
								borderRadius: "50%",
								backgroundColor: "var(--vscode-badge-background)",
								display: "flex",
								justifyContent: "center",
								alignItems: "center",
								cursor: "pointer",
							}}>
							<span
								className="codicon codicon-close"
								style={{
									color: "var(--vscode-foreground)",
									fontSize: 10,
									fontWeight: "bold",
								}}
							/>
						</div>
					)}
				</div>
			))}

			{files.map((filePath, index) => {
				const fileName = filePath.split(/[\\/]/).pop() || filePath

				return (
					<div
						key={`file-${index}`}
						onMouseEnter={() => setHoveredIndex(`file-${index}`)}
						onMouseLeave={() => setHoveredIndex(null)}
						style={{ position: "relative" }}>
						<div
							onClick={() => handleFileClick(filePath)}
							style={{
								width: 34,
								height: 34,
								borderRadius: 4,
								cursor: "pointer",
								backgroundColor: "var(--vscode-editor-background)",
								border: "1px solid var(--vscode-input-border)",
								display: "flex",
								flexDirection: "column",
								alignItems: "center",
								justifyContent: "center",
							}}>
							<span
								className="codicon codicon-file"
								style={{
									fontSize: 16,
									color: "var(--vscode-foreground)",
								}}
							/>
							<span
								style={{
									fontSize: 7,
									marginTop: 1,
									overflow: "hidden",
									textOverflow: "ellipsis",
									maxWidth: "90%",
									whiteSpace: "nowrap",
									textAlign: "center",
								}}
								title={fileName}>
								{fileName}
							</span>
						</div>
						{isDeletableFiles && hoveredIndex === `file-${index}` && (
							<div
								onClick={() => handleDeleteFiles(index)}
								style={{
									position: "absolute",
									top: -4,
									right: -4,
									width: 13,
									height: 13,
									borderRadius: "50%",
									backgroundColor: "var(--vscode-badge-background)",
									display: "flex",
									justifyContent: "center",
									alignItems: "center",
									cursor: "pointer",
								}}>
								<span
									className="codicon codicon-close"
									style={{
										color: "var(--vscode-foreground)",
										fontSize: 10,
										fontWeight: "bold",
									}}
								/>
							</div>
						)}
					</div>
				)
			})}
			{openError && !lightboxSrc && (
				<div
					data-testid="thumbnails-open-error"
					style={{
						width: "100%",
						fontSize: 11,
						lineHeight: 1.3,
						color: "var(--vscode-editorError-foreground, #f14c4c)",
					}}>
					{openError}
				</div>
			)}
			{lightboxSrc &&
				createPortal(
					<div
						data-testid="image-lightbox"
						onClick={() => setLightboxSrc(null)}
						style={{
							position: "fixed",
							inset: 0,
							zIndex: 1000,
							backgroundColor: "rgba(0, 0, 0, 0.85)",
							display: "flex",
							flexDirection: "column",
							alignItems: "center",
							justifyContent: "center",
							gap: 8,
						}}>
						<img
							alt="Attachment preview"
							onClick={(event) => event.stopPropagation()}
							src={lightboxSrc}
							style={{
								maxWidth: "92vw",
								maxHeight: "78vh",
								objectFit: "contain",
								borderRadius: 4,
							}}
						/>
						<div
							onClick={(event) => event.stopPropagation()}
							style={{ display: "flex", alignItems: "center", gap: 8 }}>
							<button
								data-testid="lightbox-open-external"
								onClick={handleOpenExternal}
								style={{
									display: "flex",
									alignItems: "center",
									gap: 4,
									padding: "4px 10px",
									borderRadius: 4,
									border: "1px solid var(--vscode-button-border, transparent)",
									backgroundColor: "var(--vscode-button-background, #0e639c)",
									color: "var(--vscode-button-foreground, #ffffff)",
									fontSize: 12,
									cursor: "pointer",
								}}>
								<span className="codicon codicon-export" style={{ fontSize: 12 }} />
								Open in external viewer
							</button>
						</div>
						{openError && (
							<div
								data-testid="lightbox-open-error"
								style={{
									maxWidth: "80vw",
									fontSize: 11,
									lineHeight: 1.3,
									textAlign: "center",
									color: "var(--vscode-editorError-foreground, #f14c4c)",
								}}>
								{openError}
							</div>
						)}
						<button
							aria-label="Close preview"
							data-testid="lightbox-close"
							onClick={() => setLightboxSrc(null)}
							style={{
								position: "absolute",
								top: 12,
								right: 12,
								padding: 4,
								borderRadius: 4,
								border: "none",
								backgroundColor: "var(--vscode-button-secondaryBackground, #3a3d41)",
								color: "var(--vscode-button-secondaryForeground, #ffffff)",
								cursor: "pointer",
							}}>
							<span className="codicon codicon-close" style={{ fontSize: 14 }} />
						</button>
					</div>,
					document.body,
				)}
		</div>
	)
}

export default memo(Thumbnails)
