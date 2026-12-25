// The Mac's side of the `sudo` password saved for Touch ID (`touch_id.rs` calls it, `device_core::touch_id` says what for).
//
// CryptoKit keeps the key's private half in the Secure Enclave and hands out a wrapped copy that only this Mac's Enclave can use.
// Such a key needs no keychain entitlement, and so no provisioning profile, which a key the keychain holds itself would.
// The idea of a password behind `biometryCurrentSet`, bound to its target, is from https://github.com/BrennerSpear/t3-approve.

import CryptoKit
import CryptoTokenKit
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
    case unsigned = 7
    case withSwitches = 8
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

    // What the Secure Enclave says for the moment. The rest of it is said of the key.
    if error.domain == TKErrorDomain {
        switch TKError.Code(rawValue: error.code) {
        case .canceledByUser: return .cancelled
        case .communicationError, .authenticationFailed, .authenticationNeeded, .tokenNotFound: return .notNow
        default: return .unusable
        }
    }

    // What macOS says of a finger, a click or the sensor. Everything else is said of the record.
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

/// Whether this very process is a signed app that takes in no code of others: a Developer ID or the like, with the hardened runtime and no
/// exception for foreign libraries. In any other build, a program of the same user (a coding agent is one) can start this app with a
/// library of its own, read the saved record as the app, and ask for a finger with no command on show.
func isSealedApp() -> Bool {
    var code: SecCode?
    var file: SecStaticCode?
    var information: CFDictionary?

    guard
        SecCodeCopySelf([], &code) == errSecSuccess, let code,
        SecCodeCheckValidity(code, [], nil) == errSecSuccess,
        SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file,
        SecCodeCopySigningInformation(file, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess,
        let signing = information as? [CFString: Any],
        signing[kSecCodeInfoTeamIdentifier] is String,
        let flags = signing[kSecCodeInfoFlags] as? UInt32,
        SecCodeSignatureFlags(rawValue: flags).isSuperset(of: .runtime)
    else { return false }

    let entitlements = signing[kSecCodeInfoEntitlementsDict] as? [String: Any] ?? [:]

    return ![
        "com.apple.security.cs.allow-dyld-environment-variables", "com.apple.security.cs.disable-library-validation",
        "com.apple.security.get-task-allow",
    ].contains { entitlements[$0] as? Bool == true }
}

/// Whether the app was started like a person starts it. A switch on its command line can give the window to others, however well the app is
/// signed: with `--remote-debugging-port`, a program could show another command than the one the finger is for. The app never starts itself
/// with one, so none is let through and there is no list to forget one on.
func isStartedPlainly(_ arguments: [String]) -> Bool {
    !arguments.dropFirst().contains { $0.hasPrefix("-") }
}

/// Neither changes while the process runs.
let sealedApp = isSealedApp()
let startedPlainly = isStartedPlainly(CommandLine.arguments)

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
    guard sealedApp else { return Code.unsigned.rawValue }
    guard startedPlainly else { return Code.withSwitches.rawValue }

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

    authentication.localizedReason = text(reason, reasonLength)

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

/// The login keychain, which is not synced. By its place and not as the default one: any program can make a keychain it has the password of
/// the default.
func loginKeychain() -> SecKeychain? {
    guard let person = getpwuid(geteuid()), let home = person.pointee.pw_dir else { return nil }

    var keychain: SecKeychain?
    var status = SecKeychainStatus()

    guard
        SecKeychainOpen(String(cString: home) + "/Library/Keychains/login.keychain-db", &keychain) == errSecSuccess,
        SecKeychainGetStatus(keychain, &status) == errSecSuccess
    else { return nil }

    return keychain
}

/// The one item an account has in `keychain`.
func item(_ account: String, in keychain: SecKeychain) -> [CFString: Any] {
    [
        kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.neore.sudo", kSecAttrAccount: account,
        kSecMatchSearchList: [keychain],
    ]
}

/// Only ever makes a new item: one that is there keeps the list of programs that may read it, whoever put it there.
func keep(_ sealed: Data, account: String, in keychain: SecKeychain) -> OSStatus {
    var made = item(account, in: keychain)

    made[kSecMatchSearchList] = nil
    made[kSecUseKeychain] = keychain
    made[kSecAttrLabel] = "Neore sudo password"
    made[kSecValueData] = sealed

    return SecItemAdd(made as CFDictionary, nil)
}

func kept(account: String, in keychain: SecKeychain) -> (OSStatus, Data?) {
    var query = item(account, in: keychain)
    var found: CFTypeRef?

    query[kSecReturnData] = true

    let status = SecItemCopyMatching(query as CFDictionary, &found)

    return (status, found as? Data)
}

/// Deletes without reading, which would need the consent of the item's list of programs, and looks whether it is gone.
func forget(account: String, in keychain: SecKeychain) -> OSStatus {
    let deleted = SecItemDelete(item(account, in: keychain) as CFDictionary)

    guard deleted == errSecSuccess || deleted == errSecItemNotFound else { return deleted }

    let left = SecItemCopyMatching(item(account, in: keychain) as CFDictionary, nil)

    return left == errSecItemNotFound ? errSecSuccess : (left == errSecSuccess ? errSecDuplicateItem : left)
}

func text(_ bytes: UnsafeRawPointer, _ length: Int) -> String {
    String(decoding: UnsafeRawBufferPointer(start: bytes, count: length), as: UTF8.self)
}

@_cdecl("neore_touch_id_keep")
public func keepRecord(account: UnsafeRawPointer, accountLength: Int, sealed: UnsafeRawPointer, sealedLength: Int) -> Int32 {
    guard let keychain = loginKeychain() else { return errSecNoSuchKeychain }

    return keep(Data(bytes: sealed, count: sealedLength), account: text(account, accountLength), in: keychain)
}

@_cdecl("neore_touch_id_kept")
public func keptRecord(
    account: UnsafeRawPointer, accountLength: Int, out: UnsafeMutableRawPointer, room: Int, length: UnsafeMutablePointer<Int>
) -> Int32 {
    guard let keychain = loginKeychain() else { return errSecNoSuchKeychain }

    let (status, record) = kept(account: text(account, accountLength), in: keychain)

    guard status == errSecSuccess else { return status }
    guard let record, copy(record, to: out, room: room, length: length) else { return errSecDecode }

    return errSecSuccess
}

@_cdecl("neore_touch_id_forget")
public func forgetRecord(account: UnsafeRawPointer, accountLength: Int) -> Int32 {
    // Without that keychain nothing was ever put into it.
    guard let keychain = loginKeychain() else { return errSecSuccess }

    return forget(account: text(account, accountLength), in: keychain)
}

/// What a status of the keychain means, in the person's language.
@_cdecl("neore_touch_id_status_text")
public func statusText(status: Int32, out: UnsafeMutableRawPointer, room: Int, length: UnsafeMutablePointer<Int>) {
    let words = SecCopyErrorMessageString(status, nil) as String? ?? "error \(status)"

    if !copy(Data(words.utf8), to: out, room: room, length: length) {
        length.pointee = 0
    }
}
