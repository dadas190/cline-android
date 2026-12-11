package ai.cline.host

import java.net.InetAddress
import java.net.ServerSocket
import java.security.SecureRandom

/**
 * The loopback-only invariant the app's three listeners share, kept in one place.
 *
 * [LoopbackTransferServer], [McpPipeServer] and [McpOAuthListener] each speak a different protocol — slot HTTP, a raw
 * byte pump, a one-shot OAuth redirect — but they all make the same two promises to anything that can reach a socket on
 * the device: a peer that is not on 127.0.0.1 is closed without a word of the protocol, and a loopback peer still has to
 * prove a random token before its request is honored. That property is a security boundary, so it is one diff to audit
 * here rather than three copies to keep in step — the last thing this codebase needs is a listener that quietly stops
 * checking.
 *
 * What is deliberately *not* shared: the accept loops. Each server's request handling is the part that differs (and the
 * part under test), and folding three different protocols behind one abstraction would hide exactly what they are for.
 */
internal object LoopbackSockets {

	/** The only address any of the three binds, and the only peer range any of them answers. */
	const val LOOPBACK = "127.0.0.1"

	private val random = SecureRandom()

	/**
	 * Bind loopback only, on the kernel's port when [port] is 0 and on [port] otherwise, with the given accept backlog.
	 *
	 * The address is the whole point: `ServerSocket(port)` on all interfaces would make the slot tokens, pipe tokens and
	 * OAuth codes reachable from the network, which none of the three are designed to survive. Callers keep their own
	 * log line and their own failure sentence — what a bind failure means differs per server.
	 */
	fun bind(port: Int = 0, backlog: Int = 4): ServerSocket =
		ServerSocket(port, backlog, InetAddress.getByName(LOOPBACK))

	/** Whether an accepted connection's peer is on loopback. Null (a socket that died mid-accept) is not. */
	fun isLoopback(peer: InetAddress?): Boolean = peer != null && peer.isLoopbackAddress

	/**
	 * [bytes] random bytes, hex-encoded: the token a dial-in must present (or a URL must carry) before a server acts.
	 *
	 * `SecureRandom` rather than `Random` because the token is the only thing between a bound port and someone else's
	 * files, sign-in codes or stdio stream — and it travels command lines and URLs that Termux and logcat can read, so
	 * predictability would be a real hole, not a theoretical one.
	 */
	fun token(bytes: Int): String {
		val buffer = ByteArray(bytes)
		random.nextBytes(buffer)
		return buffer.joinToString("") { "%02x".format(it) }
	}
}