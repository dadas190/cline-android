package ai.cline.host

import com.caoccao.javet.interop.V8Runtime
import com.caoccao.javet.interop.callback.IJavetDirectCallable
import com.caoccao.javet.interop.callback.JavetCallbackContext
import com.caoccao.javet.interop.callback.JavetCallbackType
import com.caoccao.javet.values.V8Value
import com.caoccao.javet.values.primitive.V8ValueString

/**
 * The JS-visible half of the V8 &lt;-&gt; JVM boundary, bound onto `globalThis.ClineNative` by
 * [ClineHostEngine].
 *
 * Four methods, all strings in and Unit out. Nothing returns a Java object and nothing takes one:
 * Javet can marshal richer types, but every payload here is JSON text already, and keeping the
 * surface primitive means the JS side never depends on how a proxy resolves a method or when a
 * handle gets collected. Command results go back through `globalThis.__clineSettleCommand` (see
 * assets/host/boot.js) so that JS — not Java — owns the promise the agent awaits.
 */
class ClineNativeBridge(
	private val onFrame: (String) -> Unit,
	private val onLog: (level: String, message: String) -> Unit,
	private val onBeginCommand: (id: String, requestJson: String) -> Unit,
	private val onStarted: (statusJson: String) -> Unit,
) : IJavetDirectCallable {

	private var callbackContexts: Array<JavetCallbackContext>? = null

	override fun getCallbackContexts(): Array<JavetCallbackContext> {
		callbackContexts?.let { return it }
		val contexts = arrayOf(
			JavetCallbackContext(
				"postToWebView",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onFrame(args.stringAt(0)) },
			),
			JavetCallbackContext(
				"log",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args ->
					onLog(args.stringAt(0), args.stringAt(1))
				},
			),
			JavetCallbackContext(
				"beginCommand",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args ->
					onBeginCommand(args.stringAt(0), args.stringAt(1))
				},
			),
			JavetCallbackContext(
				"onStarted",
				this,
				JavetCallbackType.DirectCallNoThisAndNoResult,
				IJavetDirectCallable.NoThisAndNoResult<Exception> { args -> onStarted(args.stringAt(0)) },
			),
		)
		callbackContexts = contexts
		return contexts
	}

	override fun setV8Runtime(v8Runtime: V8Runtime) {
		// Nothing to hold: the engine owns the runtime and only calls back while it is alive.
	}
}

/**
 * Javet passes primitives as [V8ValueString]; anything else is stringified rather than thrown at,
 * because a frame that arrives as something unexpected is still text-shaped to the JS side.
 */
private fun Array<V8Value>.stringAt(index: Int): String = when (val value = getOrNull(index)) {
	is V8ValueString -> value.value ?: ""
	null -> ""
	else -> value.toString()
}
