package com.margelo.nitro.app.background

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.invoke
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer
import java.lang.ref.WeakReference

/** This tracks the current Activity and whether the app is in the foreground. */
object BackgroundModule : NitroActivityInitializer {
  lateinit var context: Context
    private set
  var activity = WeakReference<NitroActivity>(null)
    private set
  var visible = false
    private set
  internal var onVisibleChanged: Callback<(visible: Boolean) -> Unit>? = null
  internal var onOpen: Callback<(tag: String) -> Unit>? = null
    set(value) {
      field = value
      opened?.let(::open)
    }

  internal var onCall: Callback<(tag: String, answer: Boolean) -> Unit>? = null

  /** Notification tag of the call that is currently ringing, if any. */
  internal var ringing: String? = null

  /** This holds the tag of a tapped notification until [onOpen] is registered. */
  private var opened: String? = null

  override fun onCreate(activity: NitroActivity) {
    context = activity.applicationContext
    this.activity = WeakReference(activity)
    activity.lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onStart(owner: LifecycleOwner) = setVisible(true)

      // Re-post the service notification on resume, just in case the user granted notification permission.
      override fun onResume(owner: LifecycleOwner) {
        if (ConnectionService.running) ContextCompat.startForegroundService(context, Intent(context, ConnectionService::class.java))
      }

      override fun onStop(owner: LifecycleOwner) = setVisible(false)
    })
    activity.intent?.let(::opened)
    activity.addOnNewIntentListener(::opened)
  }

  private fun opened(intent: Intent) {
    intent.getStringExtra(EXTRA_ANSWER)?.let { tag ->
      intent.removeExtra(EXTRA_ANSWER)
      call(tag, true)
    }
    val tag = intent.getStringExtra(EXTRA_TAG) ?: return
    // Clear the extra so that a rotation does not open the chat again.
    intent.removeExtra(EXTRA_TAG)
    open(tag)
  }

  private fun open(tag: String) {
    val callback = onOpen
    opened = if (callback == null) tag else null
    callback?.invoke(tag)
  }

  internal fun call(
    tag: String,
    answer: Boolean,
  ) {
    onCall?.invoke(tag, answer)
  }

  /** Show the Activity over the lock screen while a call is ringing or active. */
  internal fun overLockScreen(on: Boolean) {
    val activity = activity.get() ?: return
    activity.runOnUiThread {
      activity.setShowWhenLocked(on)
      activity.setTurnScreenOn(on)
    }
  }

  private fun setVisible(visible: Boolean) {
    this.visible = visible
    onVisibleChanged?.invoke(visible)
  }
}
