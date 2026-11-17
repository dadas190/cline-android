package ai.cline.host

import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

/**
 * The workspace picker: where Cline runs its commands, chosen once and remembered.
 *
 * It is a separate Activity rather than a screen inside the WebView because the reused webview knows nothing about
 * Android execution targets — every change there has to be made in shared code and mirrored by an RPC (see
 * `host/test/rpc-surface-parity.test.ts`) — and this decision exists precisely because the host must know the target
 * before the runtime starts.
 *
 * Views are built in code, as in [MainActivity]: the app carries no layout XML and no Material dependency, only
 * appcompat, so plain widgets on a dark surface are what matches the rest of the app.
 */
class WorkspaceSelectorActivity : AppCompatActivity() {

	private val store by lazy { WorkspaceStore(this) }

	private lateinit var kindGroup: RadioGroup
	private lateinit var hintView: TextView
	private lateinit var detailFields: LinearLayout
	private lateinit var rootInput: EditText
	private lateinit var distroInput: EditText
	private lateinit var prootUserInput: EditText
	private lateinit var sshHostInput: EditText
	private lateinit var sshPortInput: EditText
	private lateinit var sshUserInput: EditText
	private lateinit var errorView: TextView

	/** Guards [selectKind] against the listener its own `isChecked` writes fire. */
	private var applyingKind = false

	/** The path this picker prefilled last, so switching kind replaces it but never overwrites a typed one. */
	private var lastPrefill: String? = null

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		setContentView(buildView())
		// Open on whatever was used last rather than always on Termux, so switching back to a distro is one tap.
		selectKind(store.recents().firstOrNull()?.kind ?: WorkspaceKind.TERMUX)
	}

	/** Show only the fields the chosen kind needs, and prefill a path that usually works for it. */
	private fun selectKind(kind: WorkspaceKind) {
		// Setting `isChecked` programmatically re-enters the group's listener. Without this guard the second pass runs
		// with the fields already rebuilt, which is harmless today but quietly doubles whatever it does next.
		if (applyingKind) {
			return
		}
		applyingKind = true
		try {
			for (index in 0 until kindGroup.childCount) {
				val button = kindGroup.getChildAt(index) as? RadioButton ?: continue
				button.isChecked = button.tag == kind
			}
		} finally {
			applyingKind = false
		}
		hintView.text = kind.hint
		detailFields.removeAllViews()
		when (kind) {
			WorkspaceKind.TERMUX -> Unit
			WorkspaceKind.PROOT -> {
				detailFields.addView(distroInput)
				detailFields.addView(prootUserInput)
			}
			WorkspaceKind.SSH -> {
				detailFields.addView(sshHostInput)
				detailFields.addView(sshPortInput)
				detailFields.addView(sshUserInput)
			}
		}
		// Swap the prefilled path only while it is still a prefill: switching from a distro to SSH with a guest path
		// left in the box would otherwise save a directory that cannot exist on the remote host.
		val current = rootInput.text.toString()
		if (current.isBlank() || current == lastPrefill) {
			rootInput.setText(defaultRootFor(kind))
		}
		lastPrefill = defaultRootFor(kind)
		rootInput.hint = lastPrefill
		errorView.visibility = View.GONE
	}

	private fun defaultRootFor(kind: WorkspaceKind): String =
		when (kind) {
			WorkspaceKind.TERMUX -> ClineHostEngine.DEFAULT_WORKSPACE_ROOT
			// proot-distro shows Termux's home to the guest at `/root`, so a project under it usually lands here.
			WorkspaceKind.PROOT -> DEFAULT_PROOT_ROOT
			WorkspaceKind.SSH -> DEFAULT_SSH_ROOT
		}

	private fun saveAndFinish(profile: WorkspaceProfile) {
		store.saveActive(profile)
		setResult(RESULT_OK)
		finish()
	}

	private fun buildView(): View {
		val column = LinearLayout(this).apply {
			orientation = LinearLayout.VERTICAL
			setPadding(dp(20), dp(28), dp(20), dp(24))
		}

		column.addView(label("Where should Cline run?", 22f, bold = true).apply { setPadding(0, 0, 0, dp(6)) })
		column.addView(
			body(
				"Cline runs its commands somewhere with a shell. Pick the machine or environment your project " +
					"lives in; it can be changed later.",
			).apply { setPadding(0, 0, 0, dp(18)) },
		)

		kindGroup = RadioGroup(this)
		for (kind in WorkspaceKind.values()) {
			kindGroup.addView(
				RadioButton(this).apply {
					tag = kind
					text = kind.label
					id = View.generateViewId()
					setTextColor(Color.WHITE)
					textSize = 16f
				},
			)
		}
		kindGroup.setOnCheckedChangeListener { group, checkedId ->
			val button = group.findViewById<RadioButton>(checkedId)
			selectKind((button?.tag as? WorkspaceKind) ?: WorkspaceKind.TERMUX)
		}
		column.addView(kindGroup)

		hintView = body("").apply { setPadding(dp(4), dp(6), 0, dp(18)) }
		column.addView(hintView)

		distroInput = field("Distro name, as `proot-distro list` shows it")
		prootUserInput = field("User inside the distro (optional; defaults to root)")
		sshHostInput = field("Host address, or a name from Termux's ~/.ssh/config")
		sshPortInput = field("Port (optional; default 22)").apply { inputType = InputType.TYPE_CLASS_NUMBER }
		sshUserInput = field("SSH user (optional)")
		detailFields = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
		column.addView(detailFields)

		column.addView(label("Workspace path on that target", 14f, bold = true).apply { setPadding(0, dp(10), 0, dp(4)) })
		rootInput = field(ClineHostEngine.DEFAULT_WORKSPACE_ROOT)
		column.addView(rootInput)

		errorView = body("").apply {
			setTextColor(COLOR_ERROR)
			setPadding(0, dp(12), 0, 0)
			visibility = View.GONE
		}
		column.addView(errorView)

		column.addView(
			Button(this).apply {
				text = "Use this workspace"
				setOnClickListener { confirm() }
			}.apply { setPadding(0, dp(20), 0, 0) },
		)

		val recents = store.recents()
		if (recents.isNotEmpty()) {
			column.addView(label("Recently used", 14f, bold = true).apply { setPadding(0, dp(28), 0, dp(4)) })
			for (profile in recents) {
				column.addView(
					Button(this).apply {
						text = profile.summary()
						isAllCaps = false
						background = null
						gravity = Gravity.START
						setTextColor(COLOR_LINK)
						setOnClickListener { saveAndFinish(profile) }
					},
				)
			}
		}

		return ScrollView(this).apply {
			addView(column)
			setBackgroundColor(DARK_SURFACE)
		}
	}

	/** Build what the widgets say, reject it out loud if it cannot work, and otherwise remember it. */
	private fun confirm() {
		val button = kindGroup.findViewById<RadioButton>(kindGroup.checkedRadioButtonId)
		val kind = (button?.tag as? WorkspaceKind) ?: WorkspaceKind.TERMUX
		val profile = WorkspaceProfile(
			id = "workspace-" + kind.wireName,
			name = kind.label,
			kind = kind,
			workspaceRoot = rootInput.text.toString().trim(),
			prootDistro = distroInput.text.toString().trim().takeIf { it.isNotEmpty() },
			prootUser = prootUserInput.text.toString().trim().takeIf { it.isNotEmpty() },
			sshHost = sshHostInput.text.toString().trim().takeIf { it.isNotEmpty() },
			sshPort = sshPortInput.text.toString().trim().toIntOrNull(),
			sshUser = sshUserInput.text.toString().trim().takeIf { it.isNotEmpty() },
		)
		val problem = profile.problem()
		if (problem != null) {
			errorView.text = problem
			errorView.visibility = View.VISIBLE
			return
		}
		saveAndFinish(profile)
	}

	private fun label(text: String, size: Float, bold: Boolean = false): TextView =
		TextView(this).apply {
			this.text = text
			setTextColor(Color.WHITE)
			setTypeface(typeface, if (bold) Typeface.BOLD else Typeface.NORMAL)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
		}

	private fun body(text: String): TextView =
		TextView(this).apply {
			this.text = text
			setTextColor(COLOR_MUTED)
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
		}

	private fun field(hint: String): EditText =
		EditText(this).apply {
			this.hint = hint
			setHintTextColor(COLOR_MUTED)
			setTextColor(Color.WHITE)
			inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
			isSingleLine = true
			setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
		}

	private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

	companion object {
		private const val DARK_SURFACE = 0xFF1F1F1F.toInt()
		private const val COLOR_MUTED = 0xFFB0B0B0.toInt()
		private const val COLOR_ERROR = 0xFFFF8A80.toInt()
		private const val COLOR_LINK = 0xFF7FB2FF.toInt()
		private const val DEFAULT_PROOT_ROOT = "/root/cline-workspace"
		private const val DEFAULT_SSH_ROOT = "~/cline-workspace"
	}
}
