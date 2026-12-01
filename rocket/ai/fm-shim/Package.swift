// swift-tools-version: 6.0
// fm-shim — Rocket's on-device AI shim (Apple Foundation Models).
// Deliberately dumb: one prompt on stdin → one response on stdout.
// Deployment target is macOS 14 ON PURPOSE: FoundationModels is weak-linked
// via #available guards so the binary still runs (and exits with the
// "OS too old" code) on pre-26 systems instead of failing to launch.
import PackageDescription

let package = Package(
    name: "fm-shim",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "fm-shim", path: "Sources/fm-shim")
    ]
)
