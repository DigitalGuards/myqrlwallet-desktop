// KeychainHelper: a tiny Swift CLI that stores the wallet KEK in the macOS
// Keychain behind a user-presence (Touch ID / passcode) gate, with the item
// bound to this app's code signature.
//
// Why this exists: keytar is archived and never supported access-control
// flags, and @napi-rs/keyring only writes plain generic-password items without
// surfacing SecAccessControl. So src/keyvault/macKeychainVault.ts shells out to
// this binary, which calls the Security.framework primitives directly.
//
// Designated Requirement (DR) binding: for a Keychain item created by a signed
// app, macOS AUTOMATICALLY records the creating app's Designated Requirement
// and denies read access to any other app whose signature does not match
// (Apple Technical Note TN2206). We therefore do NOT set kSecAttrAccessGroup
// and do NOT add any explicit ACL application list: the default app-bound
// behaviour is exactly what we want. The .userPresence flag layered on top is
// the added Touch ID / passcode gate enforced on every read.
//
// This only works reliably in a properly codesigned + notarized build. In an
// unsigned dev run the DR is empty / ad-hoc and the prompts/binding are not
// trustworthy, which is why the TS vault reports itself unavailable unless the
// app is signed.
//
// Protocol (KEK transferred as hex on stdin/stdout so it never appears in argv
// or process listings):
//   store  <service> <account>           reads kek-hex from stdin  -> "ok"
//   get    <service> <account> <reason>  prints kek-hex on stdout  (prompts)
//   has    <service> <account>           -> "yes" | "no"
//   delete <service> <account>           -> "ok"
// Exit code 0 on success; non-zero with a short stderr message otherwise.

import Foundation
import Security
import LocalAuthentication

let EXPECTED_SERVICE = "com.digitalguards.qrlwallet.desktop.kek"
let EXPECTED_BUNDLE_ID = "com.digitalguards.qrlwallet.desktop"

// Print a short message to stderr and exit non-zero.
func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func isAsciiHexScalar(_ scalar: UnicodeScalar) -> Bool {
    let v = scalar.value
    return (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x46) || (v >= 0x61 && v <= 0x66)
}

func validateService(_ service: String) {
    if service != EXPECTED_SERVICE {
        fail("invalid keychain service")
    }
}

func validateAccount(_ account: String) -> (canonical: String, raw: String) {
    let scalars = Array(account.unicodeScalars)
    guard scalars.count == 129, scalars[0] == UnicodeScalar("Q") else {
        fail("invalid wallet account")
    }
    for i in 1..<scalars.count {
        if !isAsciiHexScalar(scalars[i]) {
            fail("invalid wallet account")
        }
    }
    return (canonical: account.lowercased(), raw: account)
}

func validateReason(_ reason: String) {
    let scalars = Array(reason.unicodeScalars)
    guard !scalars.isEmpty, scalars.count <= 256 else {
        fail("invalid prompt reason")
    }
    for scalar in scalars {
        if scalar.value < 0x20 || scalar.value == 0x7f {
            fail("invalid prompt reason")
        }
    }
}

func validateKekHex(_ kekHex: String) {
    let scalars = Array(kekHex.unicodeScalars)
    guard scalars.count == 64 else {
        fail("store: KEK must be 32 bytes hex")
    }
    for scalar in scalars {
        if !isAsciiHexScalar(scalar) {
            fail("store: KEK must be hex")
        }
    }
}

// Verify the invoking parent process has a valid code signature issued by the
// same Developer ID Team Identifier and carries the MyQRLWallet Desktop bundle
// identifier. This blocks unrelated same-user binaries from invoking the helper
// directly as a CLI oracle.
func verifyCallerMatchesSelf() {
    var selfCode: SecCode?
    guard SecCodeCopySelf(SecCSFlags(), &selfCode) == errSecSuccess, let selfSecCode = selfCode else {
        fail("caller: unable to inspect self code signature")
    }
    var selfStatic: SecStaticCode?
    guard SecCodeCopyStaticCode(selfSecCode, SecCSFlags(), &selfStatic) == errSecSuccess,
          let selfStaticCode = selfStatic else {
        fail("caller: unable to resolve self static code")
    }
    var selfInfoCF: CFDictionary?
    guard SecCodeCopySigningInformation(
        selfStaticCode,
        SecCSFlags(rawValue: kSecCSSigningInformation),
        &selfInfoCF
    ) == errSecSuccess,
          let selfInfo = selfInfoCF as? [String: Any],
          let expectedTeam = selfInfo[kSecCodeInfoTeamIdentifier as String] as? String,
          !expectedTeam.isEmpty else {
        fail("caller: helper must be signed with a Developer ID Team Identifier")
    }

    let attrs: [String: Any] = [kSecGuestAttributePid as String: NSNumber(value: getppid())]
    var parentCode: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, SecCSFlags(), &parentCode) == errSecSuccess,
          let parentSecCode = parentCode else {
        fail("caller: unable to inspect parent process code signature")
    }
    guard SecCodeCheckValidity(parentSecCode, SecCSFlags(), nil) == errSecSuccess else {
        fail("caller: parent process signature is invalid")
    }
    var parentStatic: SecStaticCode?
    guard SecCodeCopyStaticCode(parentSecCode, SecCSFlags(), &parentStatic) == errSecSuccess,
          let parentStaticCode = parentStatic else {
        fail("caller: unable to resolve parent static code")
    }
    var parentInfoCF: CFDictionary?
    guard SecCodeCopySigningInformation(
        parentStaticCode,
        SecCSFlags(rawValue: kSecCSSigningInformation),
        &parentInfoCF
    ) == errSecSuccess,
          let parentInfo = parentInfoCF as? [String: Any],
          let parentTeam = parentInfo[kSecCodeInfoTeamIdentifier as String] as? String,
          parentTeam == expectedTeam else {
        fail("caller: parent Team Identifier does not match helper")
    }
    guard let parentId = parentInfo[kSecCodeInfoIdentifier as String] as? String,
          parentId == EXPECTED_BUNDLE_ID || parentId.hasPrefix(EXPECTED_BUNDLE_ID + ".") else {
        fail("caller: parent bundle identifier is unauthorized")
    }
}

// Read all of stdin as a UTF-8 string (used to receive the KEK hex for store).
func readStdin() -> String {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    return String(decoding: data, as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

func baseQuery(service: String, account: String) -> [String: Any] {
    return [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: account,
    ]
}

func doStore(service: String, account: String) -> Never {
    verifyCallerMatchesSelf()
    validateService(service)
    let acct = validateAccount(account)
    let kekHex = readStdin()
    validateKekHex(kekHex)
    guard let valueData = kekHex.data(using: .utf8) else {
        fail("store: could not encode KEK")
    }

    // Build the access control: item is usable only while the device is
    // unlocked, never migrates to another device or backup
    // (kSecAttrAccessibleWhenUnlockedThisDeviceOnly), and every access requires
    // user presence (Touch ID, Apple Watch, or passcode). Note that
    // kSecAttrAccessControl and kSecAttrAccessible are mutually exclusive, so we
    // set ONLY the access control below.
    var acError: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
        kCFAllocatorDefault,
        kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        .userPresence,
        &acError
    ) else {
        let msg = acError?.takeRetainedValue().localizedDescription ?? "unknown"
        fail("store: SecAccessControlCreateWithFlags failed: \(msg)")
    }

    // Remove any prior item (canonical and legacy mixed-case) so SecItemAdd
    // does not return errSecDuplicateItem.
    SecItemDelete(baseQuery(service: service, account: acct.canonical) as CFDictionary)
    if acct.raw != acct.canonical {
        SecItemDelete(baseQuery(service: service, account: acct.raw) as CFDictionary)
    }

    var addQuery: [String: Any] = baseQuery(service: service, account: acct.canonical)
    addQuery[kSecValueData as String] = valueData
    addQuery[kSecAttrAccessControl as String] = access

    let status = SecItemAdd(addQuery as CFDictionary, nil)
    if status != errSecSuccess {
        fail("store: SecItemAdd failed: \(status)")
    }
    print("ok")
    exit(0)
}

func queryItemData(service: String, account: String, reason: String) -> (OSStatus, Data?) {
    let context = LAContext()
    context.localizedReason = reason

    var query: [String: Any] = baseQuery(service: service, account: account)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecUseOperationPrompt as String] = reason
    query[kSecUseAuthenticationContext as String] = context

    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    return (status, item as? Data)
}

func doGet(service: String, account: String, reason: String) -> Never {
    verifyCallerMatchesSelf()
    validateService(service)
    let acct = validateAccount(account)
    validateReason(reason)

    var (status, data) = queryItemData(service: service, account: acct.canonical, reason: reason)
    if status == errSecItemNotFound && acct.raw != acct.canonical {
        (status, data) = queryItemData(service: service, account: acct.raw, reason: reason)
    }
    if status != errSecSuccess {
        fail("get: SecItemCopyMatching failed: \(status)")
    }
    guard let recovered = data,
          let hex = String(data: recovered, encoding: .utf8) else {
        fail("get: recovered item was not valid UTF-8")
    }
    print(hex)
    exit(0)
}

func itemExists(service: String, account: String) -> Bool {
    var query: [String: Any] = baseQuery(service: service, account: account)
    query[kSecReturnData as String] = false
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUISkip

    let status = SecItemCopyMatching(query as CFDictionary, nil)
    return status == errSecSuccess || status == errSecInteractionNotAllowed
}

func doHas(service: String, account: String) -> Never {
    verifyCallerMatchesSelf()
    validateService(service)
    let acct = validateAccount(account)
    let present = itemExists(service: service, account: acct.canonical) ||
        (acct.raw != acct.canonical && itemExists(service: service, account: acct.raw))
    print(present ? "yes" : "no")
    exit(0)
}

func doDelete(service: String, account: String) -> Never {
    verifyCallerMatchesSelf()
    validateService(service)
    let acct = validateAccount(account)
    let status = SecItemDelete(baseQuery(service: service, account: acct.canonical) as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound {
        fail("delete: SecItemDelete failed: \(status)")
    }
    if acct.raw != acct.canonical {
        let legacyStatus = SecItemDelete(baseQuery(service: service, account: acct.raw) as CFDictionary)
        if legacyStatus != errSecSuccess && legacyStatus != errSecItemNotFound {
            fail("delete: SecItemDelete failed: \(legacyStatus)")
        }
    }
    print("ok")
    exit(0)
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    fail("usage: qrl-keychain-helper <store|get|has|delete> <service> <account> [reason]")
}

let verb = args[1]
switch verb {
case "store":
    guard args.count >= 4 else { fail("store: usage: store <service> <account>") }
    doStore(service: args[2], account: args[3])
case "get":
    guard args.count >= 5 else { fail("get: usage: get <service> <account> <reason>") }
    doGet(service: args[2], account: args[3], reason: args[4])
case "has":
    guard args.count >= 4 else { fail("has: usage: has <service> <account>") }
    doHas(service: args[2], account: args[3])
case "delete":
    guard args.count >= 4 else { fail("delete: usage: delete <service> <account>") }
    doDelete(service: args[2], account: args[3])
default:
    fail("unknown verb: \(verb)")
}
