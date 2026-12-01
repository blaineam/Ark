#!/usr/bin/env swift
//
// statusbar-guard.swift — fail a capture that leaked another app's UI into the
// status bar.
//
// The bug this exists to catch: when an app is launched *from another app*
// (openURL, share sheet, a UI-test runner), SpringBoard draws a "back to
// <App>" breadcrumb in the leading status-bar slot — e.g. "◀ OtherApp" sitting
// under the 9:41. `simctl status_bar override` CANNOT clear it (there is no
// flag for it; see `xcrun simctl help status_bar`), so a capture can come out
// carrying a *different app's name* and still look fine at a glance. Those go
// straight to App Store submissions.
//
// This scans the top strip of a captured PNG with Vision OCR and fails loudly
// on any text that isn't the status bar we deliberately configured.
//
// Usage:
//   swift statusbar-guard.swift <image.png> [options]
//
// Options:
//   --time <str>      expected clock text (default "9:41")
//   --strip <frac>    fraction of image height to scan (default 0.06)
//   --zone <frac>     fraction of width treated as the breadcrumb zone,
//                     measured from the leading edge (default 0.35). The
//                     breadcrumb always hugs the leading edge; keeping the zone
//                     tight is what stops an app's own top-of-screen copy
//                     (a title, a centred label) from reading as a leak.
//   --app-name <str>  the app being captured. iPadOS prints the FOREGROUND
//                     app's own name in the status bar, which is legitimate —
//                     name it here so only OTHER apps' names trip the guard.
//   --allow <a,b,c>   extra literal tokens to accept (per-app escape hatch)
//   --quiet           only print on failure
//   --json            emit machine-readable result
//
// Exit codes: 0 clean · 1 contaminated · 2 usage/IO error
//

import Foundation
import CoreGraphics
import ImageIO
import Vision
import UniformTypeIdentifiers

// ── args ────────────────────────────────────────────────────────────────────
var path: String?
var expectedTime = "9:41"
var stripFrac = 0.06
var zoneFrac = 0.35
var extraAllow: [String] = []
var appName = ""
var quiet = false
var wantJSON = false

var args = Array(CommandLine.arguments.dropFirst())
while let a = args.first {
    args.removeFirst()
    switch a {
    case "--time":  expectedTime = args.isEmpty ? expectedTime : args.removeFirst()
    case "--strip": stripFrac = Double(args.isEmpty ? "" : args.removeFirst()) ?? stripFrac
    case "--zone":  zoneFrac = Double(args.isEmpty ? "" : args.removeFirst()) ?? zoneFrac
    case "--allow":
        let raw = args.isEmpty ? "" : args.removeFirst()
        extraAllow = raw.split(separator: ",").map {
            $0.trimmingCharacters(in: .whitespaces)
        }.filter { !$0.isEmpty }
    case "--app-name": appName = args.isEmpty ? appName : args.removeFirst()
    case "--quiet": quiet = true
    case "--json":  wantJSON = true
    case "-h", "--help":
        print("usage: statusbar-guard.swift <image.png> [--time 9:41] [--strip 0.06] [--zone 0.35] [--app-name Name] [--allow A,B] [--quiet] [--json]")
        exit(0)
    default:
        if path == nil { path = a } else {
            FileHandle.standardError.write("unexpected argument: \(a)\n".data(using: .utf8)!)
            exit(2)
        }
    }
}

guard let imagePath = path else {
    FileHandle.standardError.write("usage: statusbar-guard.swift <image.png> [options]\n".data(using: .utf8)!)
    exit(2)
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("statusbar-guard: \(msg)\n".data(using: .utf8)!)
    exit(2)
}

// ── load + crop the top strip ───────────────────────────────────────────────
let url = URL(fileURLWithPath: imagePath)
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let full = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    fail("could not read image at \(imagePath)")
}

let W = full.width, H = full.height
let stripH = max(1, Int((Double(H) * stripFrac).rounded()))
guard let strip = full.cropping(to: CGRect(x: 0, y: 0, width: W, height: stripH)) else {
    fail("could not crop top strip")
}

// Vision is far more reliable on a status bar when the glyphs are big; the
// strip is tiny relative to the frame, so upscale before recognizing.
let scale = 3
let sw = strip.width * scale, sh = strip.height * scale
guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
      let ctx = CGContext(data: nil, width: sw, height: sh, bitsPerComponent: 8,
                          bytesPerRow: 0, space: cs,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
    fail("could not create bitmap context")
}
ctx.interpolationQuality = .high
ctx.draw(strip, in: CGRect(x: 0, y: 0, width: sw, height: sh))
guard let upscaled = ctx.makeImage() else { fail("could not upscale strip") }

// ── OCR ─────────────────────────────────────────────────────────────────────
struct Found {
    let text: String
    let minX: Double   // 0..1 across the strip, leading edge = 0
    let confidence: Double
}

var found: [Found] = []
let request = VNRecognizeTextRequest { req, _ in
    for obs in (req.results as? [VNRecognizedTextObservation] ?? []) {
        guard let top = obs.topCandidates(1).first else { continue }
        let t = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { continue }
        found.append(Found(text: t,
                           minX: Double(obs.boundingBox.minX),
                           confidence: Double(top.confidence)))
    }
}
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false

do {
    try VNImageRequestHandler(cgImage: upscaled, options: [:]).perform([request])
} catch {
    fail("Vision failed: \(error.localizedDescription)")
}

// ── classify ────────────────────────────────────────────────────────────────
// Everything the rig deliberately puts in the status bar is allowed. Anything
// else appearing in the leading zone is treated as a leak — that is exactly
// where the "back to <App>" breadcrumb lands.
func normalize(_ s: String) -> String {
    s.replacingOccurrences(of: "\u{202F}", with: " ")   // narrow nbsp
     .replacingOccurrences(of: "\u{00A0}", with: " ")
     .trimmingCharacters(in: .whitespacesAndNewlines)
}

let backGlyphs: Set<Character> = ["◀", "◂", "‹", "<", "◄", "❮", "▶"]

// The clock as the status bar can render it: the pinned time, an optional
// meridiem, and on iPad an optional trailing date ("9:41 AM Sat Jul 18").
let clockCore: String = {
    // A 24-hour locale pads the pinned hour: de/es/fr/zh render "09:41".
    let t = "0?" + NSRegularExpression.escapedPattern(for: expectedTime)
    let weekday = "(Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)[a-z]*"
    let month = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*"
    let date = "(\\s+\(weekday))?(\\s+\(month)\\s+[0-9]{1,2})?"
    return "\(t)\\s*(AM|PM)?\(date)"
}()

func isAllowed(_ raw: String) -> Bool {
    let s = normalize(raw)
    if s.caseInsensitiveCompare(expectedTime) == .orderedSame { return true }
    for tok in extraAllow where s.caseInsensitiveCompare(tok) == .orderedSame { return true }
    // Page-indicator dots (a tutorial's pager) OCR as runs of dots/bullets — never a breadcrumb.
    if !s.isEmpty && s.unicodeScalars.allSatisfy({ ".•·●○…".unicodeScalars.contains($0) || $0 == " " }) { return true }

    // iPadOS prints the foreground app's OWN name in the status bar. That is
    // legitimate; a DIFFERENT app's name is the leak we are hunting.
    if !appName.isEmpty {
        if s.caseInsensitiveCompare(appName) == .orderedSame { return true }
        // …and it shares the line with the clock/date on iPad.
        if s.range(of: "\\b\(NSRegularExpression.escapedPattern(for: appName))\\b",
                   options: [.regularExpression, .caseInsensitive]) != nil,
           s.range(of: "^\(clockCore)", options: [.regularExpression, .caseInsensitive]) != nil {
            return true
        }
    }

    let patterns = [
        // The clock, alone or trailed by the date — iPad renders
        // "9:41 AM Sat Jul 18" as a single recognized line.
        "^\(clockCore)$",
        "^[0-9]{1,3}\\s*%$",          // battery
        "^[0-9]+$",                    // stray numerics (bars, etc.)
    ]
    for p in patterns {
        if s.range(of: p, options: [.regularExpression, .caseInsensitive]) != nil { return true }
    }
    return false
}

var violations: [Found] = []
for f in found {
    if isAllowed(f.text) { continue }
    // Low-confidence specks from app artwork bleeding into the strip are noise;
    // a real breadcrumb reads cleanly.
    if f.confidence < 0.4 { continue }
    // Only the leading zone matters — that's the breadcrumb slot.
    if f.minX > zoneFrac { continue }
    violations.append(f)
}

// A leading back-glyph is conclusive anywhere in the LEADING HALF of the strip.
//
// This rule is deliberately looser than the zone check above (lower confidence
// bar, wider than `zoneFrac`) because a real breadcrumb is worth catching even
// when Vision reads it poorly or drifts its bounding box. But it must stop
// short of the trailing icon cluster: the signal/wifi/battery glyphs are not
// text, and Vision routinely hallucinates a leading "<" out of them (observed
// on iPad as "< ÷W" at x≈0.90, conf 0.30, which failed a verifiably clean
// frame). A breadcrumb is only ever drawn in the leading slot — x≈0.02–0.15 —
// so half the width is still an enormous margin, and nothing that could
// actually be a breadcrumb is given up.
let backGlyphZone = 0.5
for f in found where f.confidence >= 0.3 && f.minX <= backGlyphZone {
    guard let first = normalize(f.text).first, backGlyphs.contains(first) else { continue }
    if !violations.contains(where: { $0.text == f.text }) { violations.append(f) }
}

// ── report ──────────────────────────────────────────────────────────────────
let name = url.lastPathComponent
if wantJSON {
    let items = violations.map { "{\"text\":\"\($0.text.replacingOccurrences(of: "\"", with: "\\\""))\",\"minX\":\($0.minX)}" }
    print("{\"image\":\"\(name)\",\"clean\":\(violations.isEmpty),\"violations\":[\(items.joined(separator: ","))]}")
} else if !violations.isEmpty {
    FileHandle.standardError.write("""
    ✗ STATUS BAR LEAK  \(name)
      unexpected text in the status-bar strip (top \(Int(stripFrac * 100))% of \(W)×\(H)):
    \(violations.map { "    • \"\($0.text)\"  (x≈\(String(format: "%.2f", $0.minX)), conf \(String(format: "%.2f", $0.confidence)))" }.joined(separator: "\n"))
      This usually means the app was launched FROM another app and iOS drew a
      "back to <App>" breadcrumb. simctl status_bar override cannot clear it —
      the originating app must be TERMINATED before the capture.

    """.data(using: .utf8)!)
} else if !quiet {
    print("✓ status bar clean  \(name)")
}

exit(violations.isEmpty ? 0 : 1)
