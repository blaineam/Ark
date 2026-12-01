// vmprep — guest-side helper for clean App Store captures. Runs in the guest's logged-in session
// (sudo launchctl asuser $(id -u) vmprep …). Needs no TCC grant except `place` (Accessibility).
//   vmprep quit-others <keepPid> [keepBundleId …]   terminate every other regular GUI app (Terminal, System Settings…)
//   vmprep windows <pid> [any]                            on-screen layer-0 windows of pid: "id x y w h"
//   vmprep wallpaper get | set <image>              desktop image (all screens)
//   vmprep place <pid> <w> <h> [x y]                resize/move the app's front window via Accessibility
//   vmprep windows-all                              every on-screen window: "pid owner layer id x y w h name" (diagnosis)
//   vmprep ax-click <button-regex> [timeoutSec] [ownerNameRegex]     poll every GUI/UI-agent process for a button whose title/description
//                                                   matches (case-insens.) and press it; exit 0 if pressed, 1 on timeout
//   vmprep ax-toggle <regex> [timeoutSec] [ownerNameRegex]   like ax-click but for checkboxes/switches/radio buttons too (title,
//                                                   description or accessibility identifier); a checkbox already on is left alone
//   vmprep key <keycode> [cmd,shift,alt,ctrl] [repeat]     post a key press (CGEvent) — the trusted way to drive an app from a hook
//   vmprep type <text>                              type text (CGEvent unicode keystrokes)
//   vmprep click <x> <y>                            left-click at screen point (CGEvent)
//   vmprep ax-focus <pid> [roleRegex]               focus the app's first text area (or first element whose role matches)
//   vmprep statusitem <pid> [index]                 press the app's menu-bar status item (AX extras menu bar), exit 0 if pressed
//   vmprep activate <pid>                           bring the app to the front (active window chrome in captures)
//   vmprep trusted                                  AX + screen-capture permission status
import AppKit
import ApplicationServices

let a = CommandLine.arguments
func die(_ s: String, _ c: Int32 = 1) -> Never { FileHandle.standardError.write((s + "\n").data(using: .utf8)!); exit(c) }
guard a.count > 1 else { die("usage: vmprep quit-others|windows|wallpaper|place|trusted", 2) }

switch a[1] {
case "quit-others":
    guard a.count > 2, let keep = Int32(a[2]) else { die("quit-others <keepPid> [bundleId…]", 2) }
    let keepIds = Set(a.dropFirst(3) + ["com.apple.finder", "com.apple.loginwindow"])
    let victims = NSWorkspace.shared.runningApplications.filter {
        $0.activationPolicy == .regular && $0.processIdentifier != keep && !keepIds.contains($0.bundleIdentifier ?? "") && $0.processIdentifier != getpid()
    }
    for v in victims { print("quit \(v.localizedName ?? "?") (\(v.bundleIdentifier ?? "?"))"); v.terminate() }
    Thread.sleep(forTimeInterval: 2)
    for v in victims where !v.isTerminated { print("force \(v.localizedName ?? "?")"); v.forceTerminate() }
case "windows":
    guard a.count > 2, let pid = Int32(a[2]) else { die("windows <pid> [any]", 2) }
    let anyLayer = a.count > 3 && a[3] == "any"   // include popovers / panels (layer > 0)
    let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
    for w in list where (w[kCGWindowOwnerPID as String] as? Int32) == pid && (anyLayer ? ((w[kCGWindowLayer as String] as? Int) ?? 0) >= 0 : (w[kCGWindowLayer as String] as? Int) == 0) {
        let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
        let alpha = w[kCGWindowAlpha as String] as? Double ?? 1
        if (b["Width"] ?? 0) >= 100 && (b["Height"] ?? 0) >= 100 && alpha > 0 {
            print("\(w[kCGWindowNumber as String] as? Int ?? 0) \(Int(b["X"] ?? 0)) \(Int(b["Y"] ?? 0)) \(Int(b["Width"] ?? 0)) \(Int(b["Height"] ?? 0))")
        }
    }
case "wallpaper":
    guard a.count > 2 else { die("wallpaper get|set <image>", 2) }
    if a[2] == "get" { if let s = NSScreen.main, let u = NSWorkspace.shared.desktopImageURL(for: s) { print(u.path) } }
    else if a[2] == "set", a.count > 3 {
        for s in NSScreen.screens {
            do { try NSWorkspace.shared.setDesktopImageURL(URL(fileURLWithPath: a[3]), for: s, options: [:]) } catch { die("wallpaper: \(error)") }
        }
    } else { die("wallpaper get|set <image>", 2) }
case "place":
    guard a.count > 4, let pid = Int32(a[2]), let w = Double(a[3]), let h = Double(a[4]) else { die("place <pid> w h [x y]", 2) }
    guard AXIsProcessTrusted() else { die("Accessibility is not granted to this process (System Settings → Privacy & Security → Accessibility)", 4) }
    let x = a.count > 6 ? Double(a[5]) ?? 80 : 80, y = a.count > 6 ? Double(a[6]) ?? 80 : 80
    let app = AXUIElementCreateApplication(pid)
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &ref) == .success, let wins = ref as? [AXUIElement], let win = wins.first else { die("no window for pid \(pid)", 3) }
    var size = CGSize(width: w, height: h), pos = CGPoint(x: x, y: y)
    AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!)
    AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, AXValueCreate(.cgPoint, &pos)!)
    print("placed \(Int(w))x\(Int(h)) at \(Int(x)),\(Int(y))")
case "windows-all":
    let all = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
    for w in all {
        let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
        print("\(w[kCGWindowOwnerPID as String] as? Int ?? 0) \(w[kCGWindowOwnerName as String] as? String ?? "?") layer=\(w[kCGWindowLayer as String] as? Int ?? 0) id=\(w[kCGWindowNumber as String] as? Int ?? 0) \(Int(b["X"] ?? 0)),\(Int(b["Y"] ?? 0)) \(Int(b["Width"] ?? 0))x\(Int(b["Height"] ?? 0)) \(w[kCGWindowName as String] as? String ?? "")")
    }
case "ax-click":
    guard a.count > 2, let re = try? NSRegularExpression(pattern: a[2], options: .caseInsensitive) else { die("ax-click <regex> [timeout]", 2) }
    guard AXIsProcessTrusted() else { die("Accessibility not granted", 4) }
    let timeout = a.count > 3 ? Double(a[3]) ?? 10 : 10
    // Optional: only look inside processes whose name matches (e.g. UserNotificationCenter), so an app's own "Allow" is left alone.
    let ownerRe: NSRegularExpression? = a.count > 4 ? try? NSRegularExpression(pattern: a[4], options: .caseInsensitive) : nil
    func attr(_ e: AXUIElement, _ n: String) -> CFTypeRef? { var r: CFTypeRef?; return AXUIElementCopyAttributeValue(e, n as CFString, &r) == .success ? r : nil }
    func find(_ e: AXUIElement, _ depth: Int) -> AXUIElement? {
        if depth > 12 { return nil }
        if (attr(e, kAXRoleAttribute) as? String) == kAXButtonRole as String {
            for k in [kAXTitleAttribute, kAXDescriptionAttribute] {
                if let t = attr(e, k) as? String, re.firstMatch(in: t, range: NSRange(t.startIndex..., in: t)) != nil { return e }
            }
        }
        for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { if let f = find(c, depth + 1) { return f } }
        return nil
    }
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
        // Owners of any on-screen window above the normal layer (system dialogs/agents) plus regular apps.
        var pids = Set<Int32>()
        for w in (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? [] {
            if let p = w[kCGWindowOwnerPID as String] as? Int32 {
                if let re = ownerRe { let n = w[kCGWindowOwnerName as String] as? String ?? ""; if re.firstMatch(in: n, range: NSRange(n.startIndex..., in: n)) == nil { continue } }
                pids.insert(p)
            }
        }
        for p in pids {
            let app = AXUIElementCreateApplication(p)
            if let btn = find(app, 0) {
                if AXUIElementPerformAction(btn, kAXPressAction as CFString) == .success { let who = NSRunningApplication(processIdentifier: p)?.localizedName ?? "pid \(p)"; var t = ""; for k in [kAXTitleAttribute, kAXDescriptionAttribute] { if let v = attr(btn, k) as? String { t = v; break } }; print("pressed \"\(t)\" in \(who)"); exit(0) }
            }
        }
        Thread.sleep(forTimeInterval: 0.5)
    } while Date() < deadline
    exit(1)
case "ax-toggle":
    guard a.count > 2, let re = try? NSRegularExpression(pattern: a[2], options: .caseInsensitive) else { die("ax-toggle <regex> [timeout] [ownerRegex]", 2) }
    guard AXIsProcessTrusted() else { die("Accessibility not granted", 4) }
    let timeout = a.count > 3 ? Double(a[3]) ?? 10 : 10
    let ownerRe: NSRegularExpression? = a.count > 4 ? try? NSRegularExpression(pattern: a[4], options: .caseInsensitive) : nil
    func attr(_ e: AXUIElement, _ n: String) -> CFTypeRef? { var r: CFTypeRef?; return AXUIElementCopyAttributeValue(e, n as CFString, &r) == .success ? r : nil }
    let roles: Set<String> = [kAXCheckBoxRole as String, kAXButtonRole as String, kAXRadioButtonRole as String, "AXSwitch", kAXMenuItemRole as String]
    func find(_ e: AXUIElement, _ depth: Int) -> AXUIElement? {
        if depth > 16 { return nil }
        if let role = attr(e, kAXRoleAttribute) as? String, roles.contains(role) {
            for k in [kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute, kAXValueAttribute] {
                if let t = attr(e, k) as? String, re.firstMatch(in: t, range: NSRange(t.startIndex..., in: t)) != nil { return e }
            }
            // SwiftUI toggles often carry their label as a static-text child or a title UI element.
            if let te = attr(e, kAXTitleUIElementAttribute), CFGetTypeID(te) == AXUIElementGetTypeID(),
               let t = attr(te as! AXUIElement, kAXValueAttribute) as? String, re.firstMatch(in: t, range: NSRange(t.startIndex..., in: t)) != nil { return e }
        }
        for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { if let f = find(c, depth + 1) { return f } }
        return nil
    }
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
        var pids = Set<Int32>()
        for w in (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? [] {
            if let p = w[kCGWindowOwnerPID as String] as? Int32 {
                if let re = ownerRe { let n = w[kCGWindowOwnerName as String] as? String ?? ""; if re.firstMatch(in: n, range: NSRange(n.startIndex..., in: n)) == nil { continue } }
                pids.insert(p)
            }
        }
        for p in pids {
            let app = AXUIElementCreateApplication(p)
            if let el = find(app, 0) {
                let role = attr(el, kAXRoleAttribute) as? String ?? "?"
                let before = attr(el, kAXValueAttribute)
                if role == kAXCheckBoxRole as String || role == "AXSwitch", let v = before as? Int, v != 0 { print("already on (\(role))"); exit(0) }
                if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                    let who = NSRunningApplication(processIdentifier: p)?.localizedName ?? "pid \(p)"
                    print("pressed \(role) in \(who), value \(String(describing: before)) -> \(String(describing: attr(el, kAXValueAttribute)))"); exit(0)
                }
            }
        }
        Thread.sleep(forTimeInterval: 0.5)
    } while Date() < deadline
    exit(1)
case "key":
    guard a.count > 2, let code = UInt16(a[2]) else { die("key <keycode> [cmd,shift,alt,ctrl] [repeat]", 2) }
    var flags = CGEventFlags()
    if a.count > 3 { for m in a[3].split(separator: ",") { switch m { case "cmd": flags.insert(.maskCommand); case "shift": flags.insert(.maskShift); case "alt": flags.insert(.maskAlternate); case "ctrl": flags.insert(.maskControl); default: break } } }
    let n = a.count > 4 ? Int(a[4]) ?? 1 : 1
    let src = CGEventSource(stateID: .hidSystemState)
    for _ in 0..<n {
        guard let d = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true), let u = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else { die("event", 3) }
        d.flags = flags; u.flags = flags; d.post(tap: .cghidEventTap); usleep(20_000); u.post(tap: .cghidEventTap); usleep(40_000)
    }
    print("key \(code) x\(n)")
case "type":
    guard a.count > 2 else { die("type <text>", 2) }
    // US-layout virtual keycodes: real key presses (what SwiftUI text fields accept); anything unmapped goes
    // through the unicode-string path.
    let keymap: [Character: (UInt16, Bool)] = {
        var m: [Character: (UInt16, Bool)] = [:]
        let lower = "asdfhgzxcv bqwer yt123465=97-80]ou[ip lj'k;\\,/nm.`"
        let codes: [UInt16] = [0,1,2,3,4,5,6,7,8,9, 11,12,13,14,15, 16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35, 37,38,39,40,41,42,43,44,45,46,47,50]
        var i = 0
        for ch in lower where ch != " " { m[ch] = (codes[i], false); i += 1 }
        let upper = "ASDFHGZXCVBQWERYT!@#$^%+(&_*)}OU{IPLJ\"K:|<?NM>~"
        let upperOf = "asdfhgzxcvbqweryt123465=97-80]ou[iplj'k;\\,/nm.`"
        for (u, l) in zip(upper, upperOf) { if let c = m[l] { m[u] = (c.0, true) } }
        m[" "] = (49, false); m["\n"] = (36, false); m["\t"] = (48, false)
        return m
    }()
    let src = CGEventSource(stateID: .hidSystemState)
    for ch in a[2] {
        if let (code, shift) = keymap[ch] {
            guard let d = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true), let u = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else { die("event", 3) }
            if shift { d.flags = .maskShift; u.flags = .maskShift }
            d.post(tap: .cghidEventTap); usleep(12_000); u.post(tap: .cghidEventTap); usleep(18_000)
        } else {
            var u = Array(String(ch).utf16)
            guard let d = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true), let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else { die("event", 3) }
            d.keyboardSetUnicodeString(stringLength: u.count, unicodeString: &u); up.keyboardSetUnicodeString(stringLength: u.count, unicodeString: &u)
            d.post(tap: .cghidEventTap); usleep(12_000); up.post(tap: .cghidEventTap); usleep(18_000)
        }
    }
    print("typed \(a[2].count) chars")
case "click":
    guard a.count > 3, let x = Double(a[2]), let y = Double(a[3]) else { die("click <x> <y>", 2) }
    let pt = CGPoint(x: x, y: y); let src = CGEventSource(stateID: .hidSystemState)
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap); usleep(80_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap); usleep(60_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    print("clicked \(Int(x)),\(Int(y))")
case "ax-focus":
    guard a.count > 2, let pid = Int32(a[2]) else { die("ax-focus <pid> [roleRegex]", 2) }
    guard AXIsProcessTrusted() else { die("Accessibility not granted", 4) }
    let re = try? NSRegularExpression(pattern: a.count > 3 ? a[3] : "^AXTextArea$", options: .caseInsensitive)
    func attr(_ e: AXUIElement, _ n: String) -> CFTypeRef? { var r: CFTypeRef?; return AXUIElementCopyAttributeValue(e, n as CFString, &r) == .success ? r : nil }
    func find(_ e: AXUIElement, _ depth: Int) -> AXUIElement? {
        if depth > 20 { return nil }
        if let role = attr(e, kAXRoleAttribute) as? String, let re, re.firstMatch(in: role, range: NSRange(role.startIndex..., in: role)) != nil { return e }
        for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { if let f = find(c, depth + 1) { return f } }
        return nil
    }
    let app = AXUIElementCreateApplication(pid)
    NSRunningApplication(processIdentifier: pid)?.activate()
    guard let el = find(app, 0) else { die("no matching element", 3) }
    let r = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    var pos: CFTypeRef?; AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &pos)
    var p = CGPoint.zero; if let pos, CFGetTypeID(pos) == AXValueGetTypeID() { AXValueGetValue(pos as! AXValue, .cgPoint, &p) }
    print("focused \(attr(el, kAXRoleAttribute) as? String ?? "?") result \(r.rawValue) at \(Int(p.x)),\(Int(p.y))")
case "statusitem":
    guard a.count > 2, let pid = Int32(a[2]) else { die("statusitem <pid> [index]", 2) }
    guard AXIsProcessTrusted() else { die("Accessibility not granted", 4) }
    let idx = a.count > 3 ? Int(a[3]) ?? 0 : 0
    let app = AXUIElementCreateApplication(pid)
    var ref: CFTypeRef?
    // An app's status items live in its "extras" menu bar (AXExtrasMenuBar).
    guard AXUIElementCopyAttributeValue(app, "AXExtrasMenuBar" as CFString, &ref) == .success, let bar = ref else { die("no extras menu bar for pid \(pid)", 3) }
    var kids: CFTypeRef?
    guard AXUIElementCopyAttributeValue(bar as! AXUIElement, kAXChildrenAttribute as CFString, &kids) == .success, let items = kids as? [AXUIElement], idx < items.count else { die("no status item \(idx)", 3) }
    guard AXUIElementPerformAction(items[idx], kAXPressAction as CFString) == .success else { die("press failed", 3) }
    print("pressed status item \(idx)")
case "activate":
    guard a.count > 2, let pid = Int32(a[2]), let app = NSRunningApplication(processIdentifier: pid) else { die("activate <pid>", 2) }
    app.activate(options: [.activateAllWindows])
    print("activated \(app.localizedName ?? "?")")
case "trusted":
    print("accessibility:", AXIsProcessTrusted(), "screenCapture:", CGPreflightScreenCaptureAccess())
default: die("unknown command \(a[1])", 2)
}
