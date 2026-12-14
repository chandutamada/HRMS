package com.hrms.mobile.mobile

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityTokenRequest
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

class MainActivity : FlutterFragmentActivity() {

    companion object {
        private const val TAG = "HRMS_MainActivity"
        private const val CHANNEL_NAME = "com.hrms.mobile/native_tracking"
        private const val SECURITY_CHANNEL_NAME = "com.hrms.mobile/device_security"
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val DEVICE_KEY_ALIAS = "hrms_punch_ec_key_v1"
        private const val ACTIVITY_RECOGNITION_REQUEST_CODE = 4401
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var isAutoRestartedFromBoot: Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent?.getBooleanExtra(BootReceiver.EXTRA_RESTART_TRACKING, false) == true) {
            isAutoRestartedFromBoot = true
            Log.i(TAG, "Application started with EXTRA_RESTART_TRACKING flag from BootReceiver.")
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL_NAME).setMethodCallHandler { call, result ->
            when (call.method) {
                "acquireWakeLock" -> {
                    acquirePartialWakeLock()
                    result.success(true)
                }
                "releaseWakeLock" -> {
                    releasePartialWakeLock()
                    result.success(true)
                }
                "isRebootRestart" -> {
                    val wasReboot = isAutoRestartedFromBoot
                    isAutoRestartedFromBoot = false // Reset after query
                    result.success(wasReboot)
                }
                "requestActivityRecognition" -> {
                    requestActivityRecognitionPermission()
                    result.success(hasActivityRecognitionPermission())
                }
                "hasActivityRecognitionPermission" -> {
                    result.success(hasActivityRecognitionPermission())
                }
                else -> result.notImplemented()
            }
        }

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, SECURITY_CHANNEL_NAME).setMethodCallHandler { call, result ->
            when (call.method) {
                "getOrCreateDeviceIdentity" -> {
                    try {
                        result.success(getOrCreateDeviceIdentity())
                    } catch (e: Exception) {
                        Log.e(TAG, "Failed to get/create device identity", e)
                        result.error("KEYSTORE_ERROR", e.message, null)
                    }
                }
                "signPunchPayload" -> {
                    try {
                        val basePayload = call.argument<String>("basePayload") ?: ""
                        val photoDataUri = call.argument<String>("photoDataUri")
                        val signatureB64 = signPunchPayload(basePayload, photoDataUri)
                        result.success(signatureB64)
                    } catch (e: Exception) {
                        Log.e(TAG, "Failed to sign punch payload", e)
                        result.error("SIGN_ERROR", e.message, null)
                    }
                }
                "requestPlayIntegrityToken" -> {
                    val nonce = call.argument<String>("nonce") ?: ""
                    requestPlayIntegrityToken(nonce, result)
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun ensureDeviceKeyPair(): KeyStore.PrivateKeyEntry {
        val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val existing = keyStore.getEntry(DEVICE_KEY_ALIAS, null)
        if (existing is KeyStore.PrivateKeyEntry) {
            return existing
        }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            throw IllegalStateException("Android 6.0+ (API 23) is required for Keystore EC keys")
        }

        val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            DEVICE_KEY_ALIAS,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
        )
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .build()
        kpg.initialize(spec)
        kpg.generateKeyPair()

        return keyStore.getEntry(DEVICE_KEY_ALIAS, null) as KeyStore.PrivateKeyEntry
    }

    private fun getOrCreateDeviceIdentity(): Map<String, String> {
        val entry = ensureDeviceKeyPair()
        val spkiBytes = entry.certificate.publicKey.encoded
        val b64 = Base64.encodeToString(spkiBytes, Base64.NO_WRAP)
        val pemBody = b64.chunked(64).joinToString("\n")
        val publicKeyPem = "-----BEGIN PUBLIC KEY-----\n$pemBody\n-----END PUBLIC KEY-----"

        val digest = MessageDigest.getInstance("SHA-256").digest(spkiBytes)
        val hexId = digest.joinToString("") { "%02x".format(it) }.take(24)

        return mapOf(
            "deviceId" to "android-$hexId",
            "publicKeyPem" to publicKeyPem,
            "deviceModel" to "${Build.MANUFACTURER} ${Build.MODEL}".trim(),
            "osVersion" to "Android ${Build.VERSION.RELEASE}".trim()
        )
    }

    private fun signPunchPayload(basePayload: String, photoDataUri: String?): String {
        val entry = ensureDeviceKeyPair()
        var selfieSha256 = ""
        if (!photoDataUri.isNullOrBlank()) {
            val rawB64 = photoDataUri.substringAfter("base64,", photoDataUri).trim()
            val imageBytes = Base64.decode(rawB64, Base64.DEFAULT)
            val digest = MessageDigest.getInstance("SHA-256").digest(imageBytes)
            selfieSha256 = digest.joinToString("") { "%02x".format(it) }
        }

        val fullPayload = "$basePayload|$selfieSha256"
        val signer = Signature.getInstance("SHA256withECDSA")
        signer.initSign(entry.privateKey as PrivateKey)
        signer.update(fullPayload.toByteArray(Charsets.UTF_8))
        val sigBytes = signer.sign()
        return Base64.encodeToString(sigBytes, Base64.NO_WRAP)
    }

    private fun requestPlayIntegrityToken(nonce: String, result: MethodChannel.Result) {
        if (nonce.isBlank()) {
            result.success(null)
            return
        }
        try {
            val appInfo = packageManager.getApplicationInfo(packageName, PackageManager.GET_META_DATA)
            val rawProjectNum = appInfo.metaData?.get("com.hrms.mobile.PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER")?.toString()?.trim()
            val projectNum = rawProjectNum?.toLongOrNull()

            val integrityManager = IntegrityManagerFactory.create(applicationContext)
            val reqBuilder = IntegrityTokenRequest.builder().setNonce(nonce)
            if (projectNum != null && projectNum > 0L) {
                reqBuilder.setCloudProjectNumber(projectNum)
            }

            integrityManager.requestIntegrityToken(reqBuilder.build())
                .addOnSuccessListener { response ->
                    result.success(response.token())
                }
                .addOnFailureListener { e ->
                    Log.w(TAG, "Play Integrity token request failed: ${e.message}")
                    result.success(null)
                }
        } catch (e: Exception) {
            Log.w(TAG, "Play Integrity unavailable: ${e.message}")
            result.success(null)
        }
    }

    @Synchronized
    private fun acquirePartialWakeLock() {
        if (wakeLock == null) {
            val powerManager = getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = powerManager?.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "hrms:ActiveShiftWakeLock"
            )?.apply {
                setReferenceCounted(false)
            }
        }

        if (wakeLock?.isHeld == false) {
            wakeLock?.acquire()
            Log.i(TAG, "Acquired PARTIAL_WAKE_LOCK for active shift tracking.")
        }
    }

    @Synchronized
    private fun releasePartialWakeLock() {
        if (wakeLock?.isHeld == true) {
            wakeLock?.release()
            Log.i(TAG, "Released PARTIAL_WAKE_LOCK.")
        }
    }

    private fun hasActivityRecognitionPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.ACTIVITY_RECOGNITION
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    private fun requestActivityRecognitionPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !hasActivityRecognitionPermission()) {
            ActivityCompat.requestPermissions(
                this,
                arrayOf(Manifest.permission.ACTIVITY_RECOGNITION),
                ACTIVITY_RECOGNITION_REQUEST_CODE
            )
        }
    }

    override fun onDestroy() {
        releasePartialWakeLock()
        super.onDestroy()
    }
}
