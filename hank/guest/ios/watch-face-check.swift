// watch_check.swift <png> — exit 0 when a watch capture shows the app,
// 1 when it looks like a watch CLOCK FACE (a missed launch). A clock face's
// time is the largest text on screen; the app only shows the small status-bar
// clock. So: reject when any time-like string ("10:09", "22:41") is taller
// than 12% of the frame.
import Foundation
import Vision

let url = URL(fileURLWithPath: CommandLine.arguments[1])
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false
let handler = VNImageRequestHandler(url: url)
try handler.perform([req])
let timeLike = try NSRegularExpression(pattern: "^\\d{1,2}[:.]\\d{2}")
var reason: String?
for obs in req.results ?? [] {
    guard let s = obs.topCandidates(1).first?.string else { continue }
    let range = NSRange(s.startIndex..., in: s)
    if timeLike.firstMatch(in: s, range: range) != nil, obs.boundingBox.height > 0.12 {
        reason = "large clock text \"\(s)\" (\(Int(obs.boundingBox.height * 100))% tall)"
    }
}
if let reason {
    FileHandle.standardError.write("watch_check: \(url.lastPathComponent): \(reason) — looks like a clock face\n".data(using: .utf8)!)
    exit(1)
}
exit(0)
