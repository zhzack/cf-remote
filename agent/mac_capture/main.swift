import Foundation
import ScreenCaptureKit
import VideoToolbox
import CoreMedia
import CoreVideo
import CoreGraphics

// cf-mac-capture v2: Zero-copy ScreenCaptureKit (NV12) -> Apple VideoToolbox (VTCompressionSession)
// Direct hardware H.264 Annex-B NALU streamer on Apple Silicon / macOS 12.3+
// ZERO ffmpeg process, ZERO BGRA copy, ZERO CPU color conversion, ZERO Microphone/Camera TCC popups!
//
// Usage: cf-mac-capture <display_index> <width> <height> <fps> <bitrate_kbps>

@inline(__always)
func writeAllStdout(_ ptr: UnsafeRawPointer, _ count: Int) -> Bool {
    var written = 0
    while written < count {
        let n = write(STDOUT_FILENO, ptr.advanced(by: written), count - written)
        if n <= 0 {
            return false
        }
        written += n
    }
    return true
}

let annexBStartCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

func emitAnnexBFromSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
    guard CMSampleBufferDataIsReady(sampleBuffer) else { return }

    // Detect keyframe
    var isKeyframe = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
       let first = attachments.first,
       let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
        isKeyframe = !notSync
    }

    var out = Data()
    out.reserveCapacity(65536)

    // Prepend SPS & PPS on every IDR keyframe so WebRTC browsers decode immediately
    if isKeyframe, let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer) {
        var paramCount: Int = 0
        var nalHeaderLen: Int32 = 4
        if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            fmtDesc, parameterSetIndex: 0, parameterSetPointerOut: nil,
            parameterSetSizeOut: nil, parameterSetCountOut: &paramCount,
            nalUnitHeaderLengthOut: &nalHeaderLen
        ) == noErr {
            for idx in 0..<paramCount {
                var ptr: UnsafePointer<UInt8>?
                var size: Int = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    fmtDesc, parameterSetIndex: idx, parameterSetPointerOut: &ptr,
                    parameterSetSizeOut: &size, parameterSetCountOut: nil,
                    nalUnitHeaderLengthOut: nil
                ) == noErr, let p = ptr, size > 0 {
                    out.append(contentsOf: annexBStartCode)
                    out.append(p, count: size)
                }
            }
        }
    }

    guard let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
    var totalLen: Int = 0
    var dataPtr: UnsafeMutablePointer<Int8>?
    guard CMBlockBufferGetDataPointer(
        dataBuffer, atOffset: 0, lengthAtOffsetOut: nil,
        totalLengthOut: &totalLen, dataPointerOut: &dataPtr
    ) == kCMBlockBufferNoErr, let base = dataPtr else { return }

    var offset = 0
    while offset + 4 <= totalLen {
        var naluLenBE: UInt32 = 0
        memcpy(&naluLenBE, base.advanced(by: offset), 4)
        let naluLen = Int(UInt32(bigEndian: naluLenBE))
        offset += 4
        if naluLen <= 0 || offset + naluLen > totalLen {
            break
        }
        out.append(contentsOf: annexBStartCode)
        base.advanced(by: offset).withMemoryRebound(to: UInt8.self, capacity: naluLen) { u8 in
            out.append(u8, count: naluLen)
        }
        offset += naluLen
    }

    if !out.isEmpty {
        let ok = out.withUnsafeBytes { rawBuf -> Bool in
            guard let baseAddr = rawBuf.baseAddress else { return true }
            return writeAllStdout(baseAddr, rawBuf.count)
        }
        if !ok {
            exit(0)
        }
    }
}

@available(macOS 12.3, *)
final class ZeroCopyH264Capture: NSObject, SCStreamOutput, SCStreamDelegate {
    let width: Int
    let height: Int
    let fps: Int
    let bitrateKbps: Int
    var vtSession: VTCompressionSession?
    var frameIndex: Int64 = 0

    init(width: Int, height: Int, fps: Int, bitrateKbps: Int) {
        self.width = width
        self.height = height
        self.fps = fps
        self.bitrateKbps = bitrateKbps
        super.init()
        setupVideoToolbox()
    }

    func setupVideoToolbox() {
        var session: VTCompressionSession?
        let encoderSpec: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: true,
        ]
        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(width),
            height: Int32(height),
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: encoderSpec as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &session
        )
        guard status == noErr, let s = session else {
            fputs("[cf-mac-capture] VTCompressionSessionCreate failed: \(status)\n", stderr)
            exit(5)
        }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxFrameDelayCount, value: 0 as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: fps as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 1.5 as CFNumber)
        let bps = bitrateKbps * 1000
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: bps as CFNumber)
        let bytesPerSec = (bps / 8) * 15 / 10
        let limits: [NSNumber] = [NSNumber(value: bytesPerSec), NSNumber(value: 1)]
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: limits as CFArray)
        VTCompressionSessionPrepareToEncodeFrames(s)
        self.vtSession = s
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen, let session = vtSession else { return }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        let pts = CMTime(value: frameIndex, timescale: CMTimeScale(fps))
        let dur = CMTime(value: 1, timescale: CMTimeScale(fps))
        frameIndex += 1

        var frameProps: CFDictionary? = nil
        if frameIndex == 1 {
            frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
        }

        VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: pts,
            duration: dur,
            frameProperties: frameProps,
            infoFlagsOut: nil
        ) { status, _, outSampleBuffer in
            if status == noErr, let sb = outSampleBuffer {
                emitAnnexBFromSampleBuffer(sb)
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
let outW = max(320, (args.count > 2 ? (Int(args[2]) ?? 1920) : 1920) & ~1)
let outH = max(240, (args.count > 3 ? (Int(args[3]) ?? 1080) : 1080) & ~1)
let fps = max(5, min(120, args.count > 4 ? (Int(args[4]) ?? 60) : 60))
let bitrateKbps = max(500, min(40000, args.count > 5 ? (Int(args[5]) ?? 12000) : 12000))

var activeStream: SCStream?
var outputDelegate: ZeroCopyH264Capture?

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
        // NV12 bi-planar 4:2:0 — native GPU format for Apple VideoToolbox (zero CPU swscale!)
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.showsCursor = false
        config.capturesAudio = false
        config.queueDepth = 4

        let delegate = ZeroCopyH264Capture(width: outW, height: outH, fps: fps, bitrateKbps: bitrateKbps)
        outputDelegate = delegate
        let stream = SCStream(filter: filter, configuration: config, delegate: delegate)
        let queue = DispatchQueue(label: "cf.mac.capture.vt", qos: .userInteractive)
        try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        activeStream = stream
        fputs("[cf-mac-capture] zero-copy ScreenCaptureKit NV12 -> VideoToolbox H.264 started display=\(idx) \(outW)x\(outH)@\(fps)fps \(bitrateKbps)kbps\n", stderr)
    } catch {
        fputs("[cf-mac-capture] failed: \(error.localizedDescription)\n", stderr)
        exit(4)
    }
}

RunLoop.main.run()
