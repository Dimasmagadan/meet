import CoreAudio
import Foundation

func captureStartTime(hostTime: UInt64?, callbackTime: Date, duration: TimeInterval) -> Date {
    guard let hostTime, hostTime > 0 else {
        return callbackTime.addingTimeInterval(-duration)
    }

    let inputNanos = Double(AudioConvertHostTimeToNanos(hostTime))
    let currentNanos = Double(AudioConvertHostTimeToNanos(AudioGetCurrentHostTime()))
    return callbackTime.addingTimeInterval((inputNanos - currentNanos) / 1_000_000_000)
}
