import ExpoModulesCore
import Foundation

/// Why there is no key or no signature, by a code that the app has words for.
enum T3YesKeyError {
  static func stopped() -> Exception {
    Exception(name: "YesKeyStopped", description: "Nothing was signed.", code: "ERR_YES_KEY_STOPPED")
  }

  static func gone() -> Exception {
    Exception(name: "YesKeyGone", description: "This phone has no key to sign with.", code: "ERR_YES_KEY_GONE")
  }

  static func noPasscode() -> Exception {
    Exception(name: "YesKeyNoPasscode", description: "This phone has no passcode.", code: "ERR_YES_KEY_NO_PASSCODE")
  }
}

#if !targetEnvironment(simulator)
import LocalAuthentication
import Security

/// The key that signs the owner's Yes: P-256, made in the Secure Enclave, which never gives it out
/// and signs with it only after Face ID, Touch ID or the passcode, each time.
enum T3YesKey {
  private static let tag = Data("v3studio.yes-key.1".utf8)

  /// The public key as its 65-byte uncompressed point; nil when there is none.
  static func publicKey() throws -> Data? {
    try find(LAContext()).map(point)
  }

  /// The public key, of a key made now when there was none.
  static func create() throws -> Data {
    if let made = try publicKey() { return made }
    guard LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
      throw T3YesKeyError.noPasscode()
    }
    var error: Unmanaged<CFError>?
    // Gone with the passcode, and never in a backup or on another phone.
    guard let access = SecAccessControlCreateWithFlags(
      nil,
      kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
      [.privateKeyUsage, .userPresence],
      &error
    ) else { throw failure(error) }
    let attributes: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits: 256,
      kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
      kSecPrivateKeyAttrs: [
        kSecAttrIsPermanent: true,
        kSecAttrApplicationTag: tag,
        kSecAttrAccessControl: access,
      ] as [CFString: Any],
    ]
    guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else { throw failure(error) }
    return try point(key)
  }

  /// ECDSA with SHA-256 over `message`, in DER. The system asks for the person first, saying `reason`.
  static func sign(message: Data, reason: String) throws -> Data {
    let context = LAContext()
    context.localizedReason = reason
    guard let key = try find(context) else { throw T3YesKeyError.gone() }
    var error: Unmanaged<CFError>?
    guard let signature = SecKeyCreateSignature(
      key,
      .ecdsaSignatureMessageX962SHA256,
      message as CFData,
      &error
    ) else { throw failure(error) }
    return signature as Data
  }

  private static func find(_ context: LAContext) throws -> SecKey? {
    let query: [CFString: Any] = [
      kSecClass: kSecClassKey,
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
      kSecAttrApplicationTag: tag,
      kSecUseAuthenticationContext: context,
      kSecReturnRef: true,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let item, CFGetTypeID(item) == SecKeyGetTypeID() else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    // Its type is checked above; Swift has no `as?` for a Core Foundation type.
    // swiftlint:disable:next force_cast
    return (item as! SecKey)
  }

  private static func point(_ key: SecKey) throws -> Data {
    var error: Unmanaged<CFError>?
    guard let publicKey = SecKeyCopyPublicKey(key),
      let bytes = SecKeyCopyExternalRepresentation(publicKey, &error)
    else { throw failure(error) }
    return bytes as Data
  }

  private static func failure(_ error: Unmanaged<CFError>?) -> Error {
    guard let error = error?.takeRetainedValue() else { return T3YesKeyError.gone() }
    let cause = error as Error as NSError
    if cause.domain == LAError.errorDomain {
      return cause.code == LAError.passcodeNotSet.rawValue ? T3YesKeyError.noPasscode() : T3YesKeyError.stopped()
    }
    if cause.domain == NSOSStatusErrorDomain {
      switch OSStatus(cause.code) {
      case errSecUserCanceled, errSecAuthFailed: return T3YesKeyError.stopped()
      case errSecItemNotFound: return T3YesKeyError.gone()
      default: break
      }
    }
    return cause
  }
}
#endif
