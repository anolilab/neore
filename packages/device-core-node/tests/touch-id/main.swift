// Run by `src/touch_id.rs`: the keychain and the encryption of `src/touch_id.swift` with a real key of the Secure Enclave that wants no finger, which no
// test can give. A key that wants the person must refuse when nobody may be asked.

import CryptoKit
import CryptoTokenKit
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

// A keychain of the test's own. The person's is neither read nor asked about.
SecKeychainSetUserInteractionAllowed(false)

let folder = FileManager.default.temporaryDirectory.appendingPathComponent("neore-touch-id-\(getpid())")

try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

var made: SecKeychain?

check(
    SecKeychainCreate(folder.appendingPathComponent("test.keychain").path, 4, "test", false, nil, &made) == errSecSuccess,
    "a keychain for the test")

let keychain = made!
let (first, second) = (Data([1, 2]), Data([3]))

check(kept(account: "a", in: keychain).0 == errSecItemNotFound && forget(account: "a", in: keychain) == errSecSuccess, "none is there")
check(keep(first, account: "a", in: keychain) == errSecSuccess && kept(account: "a", in: keychain).1 == first, "it is kept")
check(keep(second, account: "b", in: keychain) == errSecSuccess, "another account has its own")
check(keep(second, account: "a", in: keychain) == errSecDuplicateItem, "an item that is there is not written into")
check(kept(account: "a", in: keychain).1 == first, "nor changed")
check(forget(account: "a", in: keychain) == errSecSuccess && kept(account: "a", in: keychain).0 == errSecItemNotFound, "it is deleted")
check(kept(account: "b", in: keychain).1 == second, "and only it")

// An item that lets no program read it without asking the person, as another build's does.
let foreign = Process()

foreign.executableURL = URL(fileURLWithPath: "/usr/bin/security")
foreign.arguments = [
    "add-generic-password", "-s", "dev.neore.sudo", "-a", "c", "-w", "x", "-T", "", folder.appendingPathComponent("test.keychain").path,
]
try foreign.run()
foreign.waitUntilExit()
check(foreign.terminationStatus == 0, "an item of another program")
check(kept(account: "c", in: keychain).0 != errSecSuccess, "its data is not for this program")
check(forget(account: "c", in: keychain) == errSecSuccess, "and it is deleted without asking for that")
SecKeychainDelete(keychain)
try FileManager.default.removeItem(at: folder)

check(!isSealedApp(), "a program without a team is not a sealed app")
check(isStartedPlainly(["/Applications/Neore.app/Contents/MacOS/Neore", "neore://chat"]), "a link is no switch")
check(!isStartedPlainly(["Neore", "neore://chat", "--remote-debugging-port=9222"]) && !isStartedPlainly(["Neore", "-x"]), "a switch is one")
check(code(of: TKError(.canceledByUser)) == .cancelled && code(of: TKError(.communicationError)) == .notNow, "what passes keeps the record")
check(code(of: TKError(.corruptedData)) == .unusable && code(of: CryptoKitError.authenticationFailure) == .unusable, "what lasts does not")

guard SecureEnclave.isAvailable else {
    print("skipped: no Secure Enclave")
    exit(0)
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
