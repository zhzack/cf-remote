import Foundation
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import CoreGraphics

// cf-mac-capture: Zero-microphone, zero-camera, 60-120 FPS ScreenCaptureKit raw BGRA frame streamer.
// Usage: cf-mac-capture <display_index> <width> <height> <fps>
// Writes packed BGRA frames (width * height * 4 bytes each) continuously to stdout for ffmpeg h264_videotoolbox.

@available(macOS 12.3, *)
final class StdoutFrameOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    let targetWidth: Int
    let targetHeight: Int
    let outHandle = FileHandle.standardOutput
    var stopped = false

    init(width: Int, height: Int) {
        self.targetWidth = width
        self.targetHeight = height
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen, !stopped else { return }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return }
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let rowBytes = width * 4

        if bytesPerRow == rowBytes {
            let total = rowBytes * height
            var written = 0
            while written < total {
                let n = write(STDOUT_FILENO, base.advanced(by: written), total - written)
                if n <= 0 {
                    stopped = true
                    exit(0)
                }
                written += n
            }
        } else {
            for y in 0..<height {
                let rowPtr = base.advanced(by: y * bytesPerRow)
                var written = 0
                while written < rowBytes {
                    let n = write(STDOUT_FILENO, rowPtr.advanced(by: written), rowBytes - written)
                    if n <= 0 {
                        stopped = true
                        exit(0)
                    }
                    written += n
                }
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fputs("[cf-mac-capture] stream stopped: \(error.localizedDescription)\n", stderr)
        exit(1)
    }
}

signal(SIGPIPE, SIG_IGN)

guard #available(macOS 12.3, *) else {
    fputs("[cf-mac-capture] requires macOS 12.3+\n", stderr)
    exit(2)
}

let args = CommandLine.arguments
let displayIdx = args.count > 1 ? (Int(args[1]) ?? 0) : 0
let outW = (args.count > 2 ? (Int(args[2]) ?? 1920) : 1920) & ~1
let outH = (args.count > 3 ? (Int(args[3]) ?? 1080) : 1080) & ~1
let fps = max(5, min(120, args.count > 4 ? (Int(args[4]) ?? 60) : 60))

let sem = DispatchSemaphore(value: 0)
var activeStream: SCStream?
var outputDelegate: StdoutFrameOutput?

Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard !content.displays.isEmpty else {
            fputs("[cf-mac-capture] no displays found\n", stderr)
            exit(3)
        }
        let idx = max(0, min(displayIdx, content.displays.count - 1))
        let display = content.displays[idx]

        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.width = outW
        config.height = outH
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.showsCursor = false
        config.capturesAudio = false
        config.queueDepth = 3

        let delegate = StdoutFrameOutput(width: outW, height: outH)
        outputDelegate = delegate
        let stream = SCStream(filter: filter, configuration: config, delegate: delegate)
        let queue = DispatchQueue(label: "cf.mac.capture.video", qos: .userInteractive)
        try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        activeStream = stream
        fputs("[cf-mac-capture] started display=\(idx) \(outW)x\(outH)@\(fps)fps (ScreenCaptureKit BGRA)\n", stderr)
    } catch {
        fputs("[cf-mac-capture] failed: \(error.localizedDescription)\n", stderr)
        exit(4)
    }
}

RunLoop.main.run()
