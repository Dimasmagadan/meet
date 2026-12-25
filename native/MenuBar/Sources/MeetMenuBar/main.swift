import SwiftUI

// An unrecognized --self-test-* flag must not fall through to app.run(): a
// script that loops over flags (or a stale binary behind a failed build) would
// otherwise silently launch the menu bar app instead of testing anything.
let knownSelfTests: Set<String> = [
    "--self-test-notch", "--self-test-notch-views", "--self-test-calendar", "--self-test-recording",
]
if let unknown = CommandLine.arguments.first(where: { $0.hasPrefix("--self-test") && !knownSelfTests.contains($0) }) {
    FileHandle.standardError.write("unknown self-test flag: \(unknown)\n".data(using: .utf8)!)
    exit(2)
}

if CommandLine.arguments.contains("--self-test-notch") {
    NotchPanelController.selfCheckTailExtraction()
    NoteMarker.selfCheck()
    exit(0)
}

// Manual only (not in test-swift.sh): builds real AppKit views and types into them.
if CommandLine.arguments.contains("--self-test-notch-views") {
    NotchPanelController.selfCheckViews()
    exit(0)
}

if CommandLine.arguments.contains("--self-test-calendar") {
    CalendarMatch.selfCheck()
    exit(0)
}

if CommandLine.arguments.contains("--self-test-recording") {
    RecordingStatePure.selfCheck()
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
