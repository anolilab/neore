// Run by `src/touch_id.rs`: the encryption of `src/touch_id.swift` with a real key of the Secure Enclave that wants no finger, which no
// test can give. A key that wants the person must refuse when nobody may be asked.

import Foundation
import LocalAuthentication
import Security

func check(_ holds: Bool, _ what: String) {
    if !holds {
        FileHandle.standardError.write(Data("failed: \(what)\n".utf8))
        exit(1)
    }
}

func access(_ flags: SecAccessControlCreateFlags) -> SecAccessControl {
    SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, nil)!
}

/// Nil when it opens, else what it is refused with.
func refusal(_ sealed: Data, _ context: Data, _ authentication: LAContext = LAContext()) -> Code? {
    do {
        _ = try open(sealed, context: context, authentication: authentication)

        return nil
    } catch {
        return code(of: error)
    }
}

let secret = Data("correct horse".utf8)
let context = Data("this user, this Mac".utf8)
let sealed = try secret.withUnsafeBytes { try seal($0, context: context, access: access(.privateKeyUsage)) }

check(try open(sealed, context: context, authentication: LAContext()) == secret, "it reads what it wrote")
check(sealed.range(of: secret) == nil, "the secret is not in the record")
check(refusal(sealed, Data("another user".utf8)) == .unusable, "another context is refused")

// CryptoKit ends the program over a damaged key, so every byte counts and not only the encrypted ones.
let nobody = LAContext()

for index in sealed.indices {
    var changed = sealed

    changed[index] ^= 1
    check(refusal(changed, context, nobody) == .unusable, "a changed byte at \(index) is refused")
}

let guarded = try secret.withUnsafeBytes { try seal($0, context: context, access: access([.privateKeyUsage, .userPresence])) }
let alone = LAContext()

alone.interactionNotAllowed = true
check(refusal(guarded, context, alone) == .notNow, "a key that wants the person refuses without them")
check(code(of: LAError(.userCancel)) == .cancelled && code(of: LAError(.appCancel)) == .cancelled, "a click on cancel keeps the record")
check(code(of: LAError(.biometryLockout)) == .lockedOut, "too many tries keep the record")
check(code(of: LAError(.authenticationFailed)) == .notNow, "a wrong finger keeps the record")
