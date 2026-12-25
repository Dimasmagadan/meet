import Foundation

// Hand-off from the notch panel's "Заметка" composer to the live Recorder,
// which alone writes into the meeting folder (recorder.ts:flushNoteMarkers) —
// a mid-call retitle moves that folder out from under any other writer.
// One file per note, renamed into place atomically: two notes saved inside one
// 5s status tick must not overwrite each other the way a single shared marker
// (ask-request.json) would.
enum NoteMarker {
    static let filePrefix = "note-request-"

    private static let formatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    static func fileName(id: String) -> String {
        "\(filePrefix)\(id).json"
    }

    static func encode(id: String, text: String, createdAt: Date) -> Data? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, !trimmed.isEmpty else { return nil }
        return try? JSONSerialization.data(withJSONObject: [
            "id": id,
            "text": trimmed,
            "createdAt": formatter.string(from: createdAt),
        ])
    }

    // Drops the marker into the session dir; nil when the write fails.
    @discardableResult
    static func write(sessionDir: String, text: String, createdAt: Date) -> String? {
        let id = UUID().uuidString.lowercased()
        guard let data = encode(id: id, text: text, createdAt: createdAt) else { return nil }
        let path = "\(sessionDir)/\(fileName(id: id))"
        do {
            try data.write(to: URL(fileURLWithPath: path), options: .atomic)
            return path
        } catch {
            return nil
        }
    }

    // Runnable check, invoked via `--self-test-notch` in main.swift.
    static func selfCheck() {
        let created = Date(timeIntervalSince1970: 1_800_000_000.25)
        let id = "abc-123"
        let data = encode(id: id, text: "  спросить про доступ\nвторая строка  ", createdAt: created)
        assert(data != nil, "encode returned nil for a valid note")
        let json = try! JSONSerialization.jsonObject(with: data!) as! [String: Any]
        assert(json["id"] as? String == id)
        assert(json["text"] as? String == "спросить про доступ\nвторая строка", "note text must be trimmed, newlines kept")
        // recorder.ts reads this back with Date.parse: fractional seconds must survive.
        assert((json["createdAt"] as? String)?.hasSuffix(".250Z") == true, "createdAt must be ISO-8601 with fractional seconds")
        assert(encode(id: id, text: "   \n ", createdAt: created) == nil, "blank note must be refused")
        assert(encode(id: "", text: "x", createdAt: created) == nil, "empty id must be refused")

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("meet-note-marker-\(UUID().uuidString)").path
        try! FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let first = write(sessionDir: dir, text: "одна", createdAt: created)
        let second = write(sessionDir: dir, text: "две", createdAt: created)
        assert(first != nil && second != nil && first != second, "each note needs its own marker file")
        let names = ((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).sorted()
        assert(names.count == 2 && names.allSatisfy { $0.hasPrefix(filePrefix) && $0.hasSuffix(".json") }, "unexpected marker names \(names)")
        assert(write(sessionDir: "/nonexistent-\(UUID().uuidString)", text: "x", createdAt: created) == nil, "write into a missing dir must fail, not crash")
        print("NoteMarker.selfCheck: OK")
    }
}
