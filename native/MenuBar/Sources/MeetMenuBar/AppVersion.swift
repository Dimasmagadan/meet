import Foundation

// The version shown in the menu and the Settings window. It is the CLI's
// version: scripts/build-app.sh copies package.json's "version" into the
// bundle's Info.plist, so the two cannot drift. Outside a bundle (swift run,
// --self-test-*) there is no Info.plist — "dev" rather than an empty string.
enum AppVersion {
    static let display: String = {
        guard let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              !version.isEmpty else { return "dev" }
        return version
    }()
}
