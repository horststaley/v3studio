package expo.modules.t3nativecontrols

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import androidx.annotation.RequiresApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import java.security.GeneralSecurityException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.UnrecoverableKeyException
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

// Why there is no key or no signature, by a code that the app has words for.
internal class YesKeyStoppedException :
  CodedException("ERR_YES_KEY_STOPPED", "Nothing was signed.", null)

internal class YesKeyGoneException :
  CodedException("ERR_YES_KEY_GONE", "This phone has no key to sign with.", null)

internal class YesKeyNoPasscodeException :
  CodedException("ERR_YES_KEY_NO_PASSCODE", "This phone has no screen lock.", null)

internal class YesKeyUnsupportedException :
  CodedException("ERR_YES_KEY_UNSUPPORTED", "Signing needs Android 11 or later.", null)

/**
 * The key that signs the owner's Yes: P-256, made in the Android Keystore, which never gives it out
 * and signs with it only after a fingerprint, a face or the screen lock, each time. Before Android
 * 11 a key can't ask for either of them each time.
 */
@RequiresApi(Build.VERSION_CODES.R)
internal object T3YesKey {
  private const val STORE = "AndroidKeyStore"
  private const val ALIAS = "v3studio.yes-key.1"
  private const val ALGORITHM = "SHA256withECDSA"

  private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

  /** Ready to sign once the person is known; null without a key, or with one the system ended. */
  private fun signature(): Signature? = try {
    (store().getKey(ALIAS, null) as? PrivateKey)?.let { key ->
      Signature.getInstance(ALGORITHM).apply { initSign(key) }
    }
  } catch (_: KeyPermanentlyInvalidatedException) {
    null
  } catch (_: UnrecoverableKeyException) {
    null
  }

  /** The public key as its 65-byte uncompressed point; null when there is none. */
  fun publicKey(): ByteArray? {
    if (signature() == null) return null
    return T3DpopKeys.point(store().getCertificate(ALIAS).publicKey as ECPublicKey)
  }

  /** The public key, of a key made now when there was none, in place of one the system ended. */
  fun create(context: Context): ByteArray {
    publicKey()?.let { return it }
    if (!context.getSystemService(KeyguardManager::class.java).isDeviceSecure) {
      throw YesKeyNoPasscodeException()
    }
    try {
      generate(strongBox = true)
    } catch (_: StrongBoxUnavailableException) {
      generate(strongBox = false)
    }
    return publicKey() ?: throw YesKeyGoneException()
  }

  private fun generate(strongBox: Boolean) {
    val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .setUserAuthenticationRequired(true)
      // No time in which it signs again without asking.
      .setUserAuthenticationParameters(
        0,
        KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL
      )
      .setIsStrongBoxBacked(strongBox)
      .build()
    KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).run {
      initialize(spec)
      generateKeyPair()
    }
  }

  /** ECDSA with SHA-256 over `message`, in DER. The system asks for the person first. */
  fun sign(activity: Activity, message: ByteArray, reason: String, promise: Promise) {
    val signature = signature() ?: throw YesKeyGoneException()
    val prompt = BiometricPrompt.Builder(activity)
      .setTitle(reason)
      .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
      .build()
    val answer = object : BiometricPrompt.AuthenticationCallback() {
      override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
        try {
          signature.update(message)
          promise.resolve(signature.sign())
        } catch (error: GeneralSecurityException) {
          promise.reject(CodedException(error))
        }
      }

      // One finger that didn't match asks again; this is the end of the asking.
      override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
        val noLock = errorCode == BiometricPrompt.BIOMETRIC_ERROR_NO_DEVICE_CREDENTIAL
        promise.reject(if (noLock) YesKeyNoPasscodeException() else YesKeyStoppedException())
      }
    }
    prompt.authenticate(
      BiometricPrompt.CryptoObject(signature),
      CancellationSignal(),
      activity.mainExecutor,
      answer
    )
  }
}
