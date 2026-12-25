// The Mac's side of the `sudo` password saved for Touch ID (`touch_id.rs` calls it, `device_core::touch_id` says what for).
//
// CryptoKit keeps the key's private half in the Secure Enclave and hands out a wrapped copy that only this Mac's Enclave can use.
// Such a key needs no keychain entitlement, and so no provisioning profile, which a key the keychain holds itself would.
// The idea of a password behind `biometryCurrentSet`, bound to its target, is from https://github.com/BrennerSpear/t3-approve.

import CryptoKit
import Foundation
import LocalAuthentication
import Security

typealias EnclaveKey = SecureEnclave.P256.KeyAgreement.PrivateKey

/// What the calls answer; `touch_id.rs` knows the same numbers.
enum Code: Int32 {
    case done = 0
    case cancelled = 1
    case lockedOut = 2
    case notNow = 3
    case noFingers = 4
    case missing = 5
    case unusable = 6
}

struct Refused: Error {
    let code: Code
}

/// The length of a P-256 public key in its X9.63 form.
let peerLength = 65

func code(of error: Error) -> Code {
    if let refused = error as? Refused {
        return refused.code
    }

    let error = error as NSError

    // What macOS says of a finger, a click or the sensor. Everything else is said of the key or the record.
    guard error.domain == LAError.errorDomain else {
        return .unusable
    }

    switch LAError.Code(rawValue: error.code) {
    case .userCancel, .appCancel, .systemCancel, .userFallback, .invalidContext: return .cancelled
    case .biometryLockout: return .lockedOut
    case .biometryNotEnrolled: return .noFingers
    default: return .notNow
    }
}

/// Takes only a finger that is set up now: no password in its place, no watch, and no finger added later.
func onlyTheseFingers() throws -> SecAccessControl {
    guard
        let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], nil)
    else { throw Refused(code: .missing) }

    return access
}

func derived(_ shared: SharedSecret, peer: Data, context: Data) -> SymmetricKey {
    shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: peer, sharedInfo: context, outputByteCount: 32)
}

/// A checksum, the wrapped key with its length in front, the public half of a key used once, and the secret under what the two
/// agree on. The checksum is no protection: CryptoKit ends the whole app over some damaged keys instead of throwing.
func seal(_ secret: UnsafeRawBufferPointer, context: Data, access: SecAccessControl) throws -> Data {
    let key = try EnclaveKey(accessControl: access)
    let once = P256.KeyAgreement.PrivateKey()
    let peer = once.publicKey.x963Representation
    let shared = try once.sharedSecretFromKeyAgreement(with: key.publicKey)
    let box = try AES.GCM.seal(secret, using: derived(shared, peer: peer, context: context), authenticating: context)

    guard let sealed = box.combined else { throw Refused(code: .unusable) }

    let wrapped = key.dataRepresentation

    let record = withUnsafeBytes(of: UInt32(wrapped.count).littleEndian) { Data($0) } + wrapped + peer + sealed

    return Data(SHA256.hash(data: record)) + record
}

/// Asks for the finger when `sealed` holds a key that wants one, and waits for it.
func open(_ sealed: Data, context: Data, authentication: LAContext) throws -> Data {
    let record = sealed.dropFirst(SHA256.byteCount)

    guard record.count > 4, SHA256.hash(data: record) == sealed.prefix(SHA256.byteCount) else { throw Refused(code: .unusable) }

    let length = record.prefix(4).enumerated().reduce(0) { $0 | Int($1.element) << (8 * $1.offset) }
    let rest = record.dropFirst(4)

    guard rest.count > length + peerLength else { throw Refused(code: .unusable) }

    let peer = Data(rest.dropFirst(length).prefix(peerLength))
    let box = try AES.GCM.SealedBox(combined: rest.dropFirst(length + peerLength))
    let key = try EnclaveKey(dataRepresentation: Data(rest.prefix(length)), authenticationContext: authentication)
    let shared = try key.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: peer))

    return try AES.GCM.open(box, using: derived(shared, peer: peer, context: context), authenticating: context)
}

/// Copies `data` out, and says how much it is. False when there is no room for it.
func copy(_ data: Data, to out: UnsafeMutableRawPointer, room: Int, length: UnsafeMutablePointer<Int>) -> Bool {
    guard data.count <= room else { return false }

    data.withUnsafeBytes { bytes in
        if let base = bytes.baseAddress {
            out.copyMemory(from: base, byteCount: bytes.count)
        }
    }
    length.pointee = data.count

    return true
}

/// Whether a finger can be asked for now, and what stands for the fingers set up.
@_cdecl("neore_touch_id_readiness")
public func readiness(out: UnsafeMutableRawPointer, room: Int, length: UnsafeMutablePointer<Int>) -> Int32 {
    guard SecureEnclave.isAvailable else { return Code.missing.rawValue }

    let context = LAContext()
    var error: NSError?

    guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
        // Told apart by the kind: a Mac without the sensor says "not available" as one with its lid closed does.
        guard context.biometryType == .touchID else { return Code.missing.rawValue }

        return error.map { code(of: $0) }.flatMap { $0 == .cancelled ? .notNow : $0 }?.rawValue ?? Code.notNow.rawValue
    }

    guard context.biometryType == .touchID, let fingers = context.evaluatedPolicyDomainState else {
        return Code.missing.rawValue
    }

    return copy(fingers, to: out, room: room, length: length) ? Code.done.rawValue : Code.missing.rawValue
}

@_cdecl("neore_touch_id_seal")
public func sealForTouchId(
    secret: UnsafeRawPointer, secretLength: Int, context: UnsafeRawPointer, contextLength: Int,
    out: UnsafeMutableRawPointer, room: Int, length: UnsafeMutablePointer<Int>
) -> Int32 {
    do {
        let sealed = try seal(
            UnsafeRawBufferPointer(start: secret, count: secretLength), context: Data(bytes: context, count: contextLength),
            access: onlyTheseFingers())

        return copy(sealed, to: out, room: room, length: length) ? Code.done.rawValue : Code.unusable.rawValue
    } catch {
        return code(of: error).rawValue
    }
}

/// One question for a finger, which `neore_touch_id_cancel` takes back from another thread. Ends with `neore_touch_id_free`.
@_cdecl("neore_touch_id_question")
public func question() -> UnsafeMutableRawPointer {
    let context = LAContext()

    // No button for the Mac's password in place of the finger: the key would not take it.
    context.localizedFallbackTitle = ""
    context.localizedCancelTitle = "Type password"
    // A finger that unlocked the Mac a moment ago said nothing about this command.
    context.touchIDAuthenticationAllowableReuseDuration = 0

    return Unmanaged.passRetained(context).toOpaque()
}

@_cdecl("neore_touch_id_cancel")
public func cancel(question: UnsafeRawPointer) {
    Unmanaged<LAContext>.fromOpaque(question).takeUnretainedValue().invalidate()
}

@_cdecl("neore_touch_id_free")
public func free(question: UnsafeRawPointer) {
    let context = Unmanaged<LAContext>.fromOpaque(question).takeRetainedValue()

    context.invalidate()
}

@_cdecl("neore_touch_id_open")
public func openWithTouchId(
    question: UnsafeRawPointer, sealed: UnsafeRawPointer, sealedLength: Int, context: UnsafeRawPointer, contextLength: Int,
    reason: UnsafeRawPointer, reasonLength: Int, out: UnsafeMutableRawPointer, room: Int, length: UnsafeMutablePointer<Int>
) -> Int32 {
    let authentication = Unmanaged<LAContext>.fromOpaque(question).takeUnretainedValue()

    authentication.localizedReason = String(decoding: UnsafeRawBufferPointer(start: reason, count: reasonLength), as: UTF8.self)

    do {
        var secret = try open(
            Data(bytes: sealed, count: sealedLength), context: Data(bytes: context, count: contextLength),
            authentication: authentication)

        defer { secret.resetBytes(in: 0..<secret.count) }

        return copy(secret, to: out, room: room, length: length) ? Code.done.rawValue : Code.unusable.rawValue
    } catch {
        return code(of: error).rawValue
    }
}
