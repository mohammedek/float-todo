import Foundation
import ScreenCaptureKit
import AVFoundation
import CoreMedia

let args = CommandLine.arguments
guard args.count >= 3, let duration = Double(args[1]) else {
    fputs("usage: system_audio <seconds> <output_path>\n", stderr); exit(1)
}
let outPath = args[2]

class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
    var stream: SCStream?
    var audioFile: AVAudioFile?
    var audioCount = 0
    let sem = DispatchSemaphore(value: 0)
    func start() async throws {
        let content = try await SCShareableContent.current
        guard let display = content.displays.first else { fatalError("no display") }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48000
        config.channelCount = 2
        config.width = 640
        config.height = 480
        config.minimumFrameInterval = CMTime(value: 1, timescale: 2)
        stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream!.addStreamOutput(self, type: .audio, sampleHandlerQueue: DispatchQueue(label: "audio"))
        try stream!.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "video"))
        try await stream!.startCapture()
    }
    func stop() async { try? await stream?.stopCapture() }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        if type == .screen { return }
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return }
        audioCount += 1
        let frames = CMSampleBufferGetNumSamples(sampleBuffer)
        guard frames > 0 else { return }
        // read audio from block buffer (audio buffer list is empty for ScreenCaptureKit)
        var blockBytes = 0
        var dataPtr: UnsafeMutablePointer<Int8>?
        if let db = CMSampleBufferGetDataBuffer(sampleBuffer) {
            var len = 0
            var ptr: UnsafeMutablePointer<Int8>?
            CMBlockBufferGetDataPointer(db, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &len, dataPointerOut: &ptr)
            blockBytes = len
            dataPtr = ptr
        }
        let srcFmt = AVAudioFormat(cmAudioFormatDescription: sampleBuffer.formatDescription!)
        if audioFile == nil {
            let url = URL(fileURLWithPath: outPath)
            audioFile = try? AVAudioFile(forWriting: url, settings: srcFmt.settings, commonFormat: srcFmt.commonFormat, interleaved: srcFmt.isInterleaved)
        }
        guard let audioFile = audioFile else { return }
        guard let srcPCM = AVAudioPCMBuffer(pcmFormat: srcFmt, frameCapacity: AVAudioFrameCount(frames)) else { return }
        srcPCM.frameLength = AVAudioFrameCount(frames)
        if let ptr = dataPtr, let dst = srcPCM.floatChannelData {
            let bytesToCopy = min(blockBytes, Int(srcPCM.frameCapacity) * Int(srcFmt.streamDescription.pointee.mBytesPerFrame))
            memcpy(dst[0], ptr, bytesToCopy)
        }
        try? audioFile.write(from: srcPCM)
    }
    func stream(_ stream: SCStream, didStopWithError error: Error?) { sem.signal() }
}

let rec = Recorder()
Task {
    do {
        try await rec.start()
        try await Task.sleep(nanoseconds: UInt64(duration * 1_000_000_000))
        await rec.stop()
    } catch {
        fputs("ERR: \(error)\n", stderr); fflush(stderr)
    }
    exit(0)
}
RunLoop.main.run()
