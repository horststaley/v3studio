// The simulator has no Secure Enclave, so tests and pictures sign with this stand-in: an ordinary
// key, and an alert in place of Face ID. A build for a phone holds none of this file.
#if targetEnvironment(simulator)
import CryptoKit
import Foundation
import UIKit

enum T3YesKey {
  private static let stored = "v3studio.simulator-yes-key"

  static func publicKey() throws -> Data? {
    try find()?.publicKey.x963Representation
  }

  static func create() throws -> Data {
    if let made = try publicKey() { return made }
    let key = P256.Signing.PrivateKey()
    UserDefaults.standard.set(key.rawRepresentation, forKey: stored)
    return key.publicKey.x963Representation
  }

  static func sign(message: Data, reason: String) throws -> Data {
    guard let key = try find() else { throw T3YesKeyError.gone() }
    guard ask(reason) else { throw T3YesKeyError.stopped() }
    return try key.signature(for: message).derRepresentation
  }

  private static func find() throws -> P256.Signing.PrivateKey? {
    try UserDefaults.standard.data(forKey: stored).map { try P256.Signing.PrivateKey(rawRepresentation: $0) }
  }

  private final class Pressed: @unchecked Sendable {
    let signal = DispatchSemaphore(value: 0)
    var matches = false
  }

  /// Waits off the main queue for a press in the alert.
  private static func ask(_ reason: String) -> Bool {
    let pressed = Pressed()
    DispatchQueue.main.async {
      let window = UIApplication.shared.connectedScenes
        .compactMap { ($0 as? UIWindowScene)?.keyWindow }
        .first
      guard var presenter = window?.rootViewController else {
        pressed.signal.signal()
        return
      }
      while let presented = presenter.presentedViewController { presenter = presented }
      let alert = UIAlertController(title: "Simulated Face ID", message: reason, preferredStyle: .alert)
      alert.addAction(UIAlertAction(title: "Not my face", style: .cancel) { _ in pressed.signal.signal() })
      alert.addAction(UIAlertAction(title: "My face", style: .default) { _ in
        pressed.matches = true
        pressed.signal.signal()
      })
      presenter.present(alert, animated: true)
    }
    pressed.signal.wait()
    return pressed.matches
  }
}
#endif
