import type { AuthState, UserOrganization } from "@shared/proto/cline/account"
import { EmptyRequest } from "@shared/proto/cline/common"
import deepEqual from "fast-deep-equal"
import type React from "react"
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { AccountServiceClient } from "@/services/grpc-client"

// Define User type (you may need to adjust this based on your actual User type)
export interface ClineUser {
	uid: string
	email?: string
	displayName?: string
	photoUrl?: string
	appBaseUrl?: string
	dataPrivacyPath?: string
}

export interface ClineAuthContextType {
	clineUser: ClineUser | null
	organizations: UserOrganization[] | null
	activeOrganization: UserOrganization | null
	accountSwitch: { organizationId: string | undefined; slow: boolean } | null
	accountSwitchError: string | null
	/**
	 * Why a sign-in the host started ended without an account (`AuthState.signInError`), or null when nothing failed.
	 * A phone shows a device code while it waits for the browser, and that code says nothing once the flow is over —
	 * this is what replaces it so a spent code is not offered as though it still worked.
	 */
	signInError: string | null
	/** Forget the failure, because the user has just started another attempt. */
	clearSignInError: () => void
	switchOrganization: (organizationId?: string) => Promise<boolean>
}

export const ClineAuthContext = createContext<ClineAuthContextType | undefined>(undefined)

export const ClineAuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
	const [user, setUser] = useState<ClineUser | null>(null)
	const [userOrganizations, setUserOrganizations] = useState<UserOrganization[] | null>(null)
	const organizationsRequestIdRef = useRef(0)
	const userIdRef = useRef<string | undefined>(undefined)
	const switchRequestRef = useRef<object | null>(null)
	// A switch that reported an error may still commit on the server. Its error is
	// retracted once the newest read shows the requested account active.
	const unconfirmedSwitchRef = useRef<{ organizationId: string | undefined } | null>(null)
	const [accountSwitch, setAccountSwitch] = useState<ClineAuthContextType["accountSwitch"]>(null)
	const [accountSwitchError, setAccountSwitchError] = useState<string | null>(null)
	const [signInError, setSignInError] = useState<string | null>(null)
	const clearSignInError = useCallback(() => setSignInError(null), [])

	// Only the newest read may write context state, but every read returns the
	// server's answer: a switch confirms itself with a read that the switch's
	// own auth-status update can overtake, and that answer is still current.
	const getUserOrganizations = useCallback(async () => {
		const requestId = ++organizationsRequestIdRef.current
		try {
			const response = await AccountServiceClient.getUserOrganizations(EmptyRequest.create())
			if (requestId === organizationsRequestIdRef.current) {
				setUserOrganizations((old) => (deepEqual(response.organizations, old) ? old : response.organizations))
				const unconfirmed = unconfirmedSwitchRef.current
				const activeId = response.organizations.find((org) => org.active)?.organizationId ?? undefined
				if (unconfirmed && activeId === unconfirmed.organizationId) {
					unconfirmedSwitchRef.current = null
					setAccountSwitchError(null)
				}
			}
			return response.organizations
		} catch (error) {
			console.error("Failed to fetch user organizations:", error)
			if (requestId === organizationsRequestIdRef.current && switchRequestRef.current) {
				setAccountSwitchError("Could not confirm the active account. Check your connection and reopen Account.")
			}
			return undefined
		}
	}, [])

	// The provider outlives AccountView, including navigation from host-owned
	// toolbar buttons. A switch remains owned until its RPC actually settles.
	const switchOrganization = useCallback(
		async (organizationId?: string) => {
			if (switchRequestRef.current) return false
			const request = {}
			switchRequestRef.current = request
			setAccountSwitch({ organizationId, slow: false })
			setAccountSwitchError(null)
			unconfirmedSwitchRef.current = null
			const timer = setTimeout(() => {
				if (switchRequestRef.current === request) setAccountSwitch({ organizationId, slow: true })
			}, 10_000)
			let succeeded = false
			try {
				await AccountServiceClient.setUserOrganization({ organizationId })
				succeeded = true
			} catch (error) {
				if (switchRequestRef.current === request) {
					unconfirmedSwitchRef.current = { organizationId }
					setAccountSwitchError(error instanceof Error ? error.message : String(error))
				}
			} finally {
				if (switchRequestRef.current === request) {
					// Failure does not imply rollback: the PUT may have succeeded before
					// auth refresh failed. Re-read the server instead of assuming rollback.
					const organizations = await getUserOrganizations()
					succeeded =
						succeeded &&
						!!organizations &&
						(organizations.find((org) => org.active)?.organizationId ?? undefined) === organizationId
					if (switchRequestRef.current === request) {
						switchRequestRef.current = null
						setAccountSwitch(null)
					} else {
						succeeded = false
					}
				} else {
					succeeded = false
				}
				clearTimeout(timer)
			}
			return succeeded
		},
		[getUserOrganizations],
	)

	const activeOrganization = useMemo(() => {
		return userOrganizations?.find((org) => org.active) ?? null
	}, [userOrganizations])

	useEffect(() => {
		console.log("Extension: ClineAuthContext: user updated:", user?.uid)
	}, [user?.uid])

	// Handle auth status update events
	useEffect(() => {
		const cancelSubscription = AccountServiceClient.subscribeToAuthStatusUpdate(EmptyRequest.create(), {
			onResponse: (response: AuthState) => {
				// A host that gave up on a sign-in says so on this same stream. The text it replaces is the device code
				// the page was told to show, which by now can never be approved. Hosts that complete sign-in out of band
				// never set the field, so for them this stays null and nothing changes.
				setSignInError(response.signInError ?? null)
				const responseUser = response.user
				if (userIdRef.current !== responseUser?.uid) {
					userIdRef.current = responseUser?.uid
					switchRequestRef.current = null
					unconfirmedSwitchRef.current = null
					setAccountSwitch(null)
					setAccountSwitchError(null)
					setUserOrganizations(null)
				}
				if (!responseUser?.uid) {
					organizationsRequestIdRef.current++
					switchRequestRef.current = null
					setAccountSwitch(null)
					setAccountSwitchError(null)
					setUser(null)
					setUserOrganizations(null)
					return
				}

				// Refresh organizations on every auth status update, not just user
				// changes. Switching organizations doesn't change the uid, so gating
				// this on uid changes leaves stale `active` flags — which reset the
				// account view's org dropdown on remount. The deepEqual guard in
				// getUserOrganizations prevents no-op re-renders.
				getUserOrganizations()

				setUser((oldUser) => (deepEqual(oldUser, responseUser) ? oldUser : responseUser))
			},
			onError: (error: Error) => {
				console.error("Error in auth callback subscription:", error)
			},
			onComplete: () => {
				console.log("Auth callback subscription completed")
			},
		})

		// Cleanup function to cancel subscription when component unmounts
		return () => {
			organizationsRequestIdRef.current++
			switchRequestRef.current = null
			cancelSubscription()
		}
	}, [getUserOrganizations])

	return (
		<ClineAuthContext.Provider
			value={{
				clineUser: user,
				organizations: userOrganizations,
				activeOrganization,
				accountSwitch,
				accountSwitchError,
				signInError,
				clearSignInError,
				switchOrganization,
			}}>
			{children}
		</ClineAuthContext.Provider>
	)
}

export const useClineAuth = () => {
	const context = useContext(ClineAuthContext)
	if (context === undefined) {
		throw new Error("useClineAuth must be used within a ClineAuthProvider")
	}
	return context
}

export const useClineSignIn = () => {
	const [isLoading, setIsLoading] = useState(false)
	const [authStatusMessage, setAuthStatusMessage] = useState<string | null>(null)
	// The host's verdict outranks the text this page is holding, because once a sign-in has died that text is a device
	// code nobody can approve any more. Tapping Sign in clears it first, so a fresh code shows at once instead of
	// waiting behind yesterday's failure.
	const { signInError, clearSignInError } = useClineAuth()

	const handleSignIn = useCallback(() => {
		try {
			setIsLoading(true)
			setAuthStatusMessage(null)
			clearSignInError()

			AccountServiceClient.accountLoginClicked(EmptyRequest.create())
				.then((response) => {
					setAuthStatusMessage(response.value || "Complete sign-in in your browser.")
				})
				.catch((err) => {
					console.error("Failed to start login:", err)
					setAuthStatusMessage("Unable to start sign-in. Please try again.")
				})
				.finally(() => {
					setIsLoading(false)
				})
		} catch (error) {
			console.error("Error signing in:", error)
			setAuthStatusMessage("Unable to start sign-in. Please try again.")
			setIsLoading(false)
		}
	}, [clearSignInError])

	return {
		isLoginLoading: isLoading,
		authStatusMessage: signInError ?? authStatusMessage,
		handleSignIn,
	}
}

export const handleSignOut = async () => {
	try {
		await AccountServiceClient.accountLogoutClicked(EmptyRequest.create()).catch((err) =>
			console.error("Failed to logout:", err),
		)
	} catch (error) {
		console.error("Error signing out:", error)
		throw error
	}
}
