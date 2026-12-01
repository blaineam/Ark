// fm-shim — Rocket 🦝 on-device AI shim.
//
//   echo "prompt" | fm-shim [--instructions <text>]
//
// Reads ONE prompt from stdin, generates ONE response with Apple's on-device
// Foundation Models, prints the response text to stdout. That's the whole
// contract — Rocket's lib/ai.mjs does everything else.
//
// Uses an async @main (NOT main.swift top-level code): top-level code is
// implicitly @MainActor, and any Task + semaphore-park bridge there deadlocks
// against the blocked main thread. An async main lets the runtime drive the
// main actor properly while we await the model.
//
// Exit codes (lib/ai.mjs maps these to friendly errors — keep them in sync):
//   0  success (response on stdout)
//   1  generation failed (error on stderr)
//   2  macOS too old — FoundationModels needs macOS 26+
//   3  device not eligible for Apple Intelligence
//   4  Apple Intelligence is not enabled (Settings → Apple Intelligence & Siri)
//   5  model assets not ready (still downloading — retry later)
//   6  model unavailable for another/unknown reason
//   64 usage error (bad flags / empty prompt)

import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

func die(_ code: Int32, _ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

@main
struct FMShim {
    static func main() async {
        // ---- args ----------------------------------------------------------
        var instructions: String? = nil
        var args = Array(CommandLine.arguments.dropFirst())
        while !args.isEmpty {
            let a = args.removeFirst()
            switch a {
            case "--instructions":
                guard !args.isEmpty else { die(64, "usage: fm-shim [--instructions <text>]  (prompt on stdin)") }
                instructions = args.removeFirst()
            case "--help", "-h":
                print("usage: echo \"prompt\" | fm-shim [--instructions <text>]")
                exit(0)
            default:
                die(64, "fm-shim: unknown argument \(a) (prompt goes on stdin)")
            }
        }

        let promptData = FileHandle.standardInput.readDataToEndOfFile()
        guard let prompt = String(data: promptData, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
              !prompt.isEmpty else {
            die(64, "fm-shim: empty prompt on stdin")
        }

        // ---- availability + one-shot generation -----------------------------
        guard #available(macOS 26.0, *) else {
            die(2, "fm-shim: FoundationModels requires macOS 26 or newer")
        }

        #if canImport(FoundationModels)
        let model = SystemLanguageModel.default
        switch model.availability {
        case .available:
            break
        case .unavailable(.deviceNotEligible):
            die(3, "fm-shim: this device is not eligible for Apple Intelligence")
        case .unavailable(.appleIntelligenceNotEnabled):
            die(4, "fm-shim: Apple Intelligence is not enabled (Settings → Apple Intelligence & Siri)")
        case .unavailable(.modelNotReady):
            die(5, "fm-shim: the on-device model is still downloading — try again in a bit")
        case .unavailable(let reason):
            die(6, "fm-shim: model unavailable (\(reason))")
        }
        do {
            let session: LanguageModelSession
            if let instructions, !instructions.isEmpty {
                session = LanguageModelSession(instructions: instructions)
            } else {
                session = LanguageModelSession()
            }
            let response = try await session.respond(to: prompt)
            print(response.content)
            exit(0)
        } catch {
            die(1, "fm-shim: generation failed — \(error.localizedDescription)")
        }
        #else
        die(2, "fm-shim: built without the FoundationModels SDK — rebuild with Xcode 26+")
        #endif
    }
}
