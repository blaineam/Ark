// mac-window-id.swift — print the CGWindowID of an app's largest on-screen
// window, given a process name (substring, case-insensitive) or a PID.
//
//   swift mac-window-id.swift "MyApp"     # by owner name
//   swift mac-window-id.swift 12345        # by pid
//
// Used by capture-lib.sh's macOS path: resolve the window id, then capture it
// with `screencapture -l<id>` (system-handled, honors Screen Recording perms).
// Prints the id to stdout, or exits non-zero if no normal window is found.
import Cocoa

let args = CommandLine.arguments
guard args.count >= 2 else {
	FileHandle.standardError.write(Data("usage: mac-window-id.swift <ownerName|pid>\n".utf8))
	exit(2)
}
let target = args[1]
let pid = Int(target)

let info = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
				kCGNullWindowID) as? [[String: Any]]) ?? []

var best: (id: Int, area: CGFloat)?
for w in info {
	// Layer 0 = normal app windows (skip menus, status items, panels).
	if (w[kCGWindowLayer as String] as? Int ?? 0) != 0 { continue }
	let ownerPid = w[kCGWindowOwnerPID as String] as? Int ?? -1
	let ownerName = w[kCGWindowOwnerName as String] as? String ?? ""
	let match = pid != nil ? (ownerPid == pid!) : ownerName.range(of: target, options: .caseInsensitive) != nil
	if !match { continue }
	guard let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
	let area = (b["Width"] ?? 0) * (b["Height"] ?? 0)
	let id = w[kCGWindowNumber as String] as? Int ?? 0
	if best == nil || area > best!.area { best = (id, area) }
}

if let b = best { print(b.id) }
else {
	FileHandle.standardError.write(Data("no on-screen window found for \"\(target)\"\n".utf8))
	exit(1)
}
