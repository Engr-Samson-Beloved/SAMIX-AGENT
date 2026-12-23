import AVFoundation
import Foundation
import Speech

private let outputLock = NSLock()

private func writeFrame(_ frame: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: frame, options: [.sortedKeys]) else {
    return
  }
  outputLock.lock()
  defer { outputLock.unlock() }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data([0x0a]))
}

private func reply(_ id: String, data: Any) {
  writeFrame(["id": id, "ok": true, "data": data])
}

private func reject(_ id: String, _ message: String) {
  writeFrame(["id": id, "ok": false, "error": ["message": message]])
}

private final class LocalVoiceCapture: @unchecked Sendable {
  private let queue = DispatchQueue(label: "tech.samix.agent.voice")
  private var recognizer: SFSpeechRecognizer?
  private var engine: AVAudioEngine?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var transcript = ""
  private var startedAt: Date?
  private var stopCompletion: (([String: Any]) -> Void)?
  private var startCompletion: ((String?) -> Void)?
  private var starting = false
  private var generation = 0

  func start(completion: @escaping (String?) -> Void) {
    queue.async {
      guard self.engine == nil, !self.starting else {
        completion("Voice capture is already active.")
        return
      }

      self.generation += 1
      let generation = self.generation
      self.starting = true
      self.startCompletion = completion
      let locale = Locale(identifier: "en-US")
      guard let recognizer = SFSpeechRecognizer(locale: locale) else {
        self.finishStart(generation, error: "On-device speech recognition is unavailable for English (United States).")
        return
      }
      guard recognizer.supportsOnDeviceRecognition else {
        self.finishStart(generation, error: "This Mac cannot recognize this language on-device. Audio was not sent anywhere.")
        return
      }

      SFSpeechRecognizer.requestAuthorization { status in
        self.queue.async {
          guard self.generation == generation else { return }
          guard status == .authorized else {
            self.finishStart(generation, error: self.speechPermissionMessage(status))
            return
          }
          self.requestMicrophoneAccess { granted in
            self.queue.async {
              guard self.generation == generation else { return }
              guard granted else {
                self.finishStart(generation, error: "SAMIX needs microphone permission for push-to-talk. Enable it under System Settings → Privacy & Security → Microphone.")
                return
              }
              do {
                try self.startEngine(recognizer: recognizer)
                self.finishStart(generation, error: nil)
              } catch {
                self.reset(cancelRecognition: true)
                self.finishStart(generation, error: "Could not start local microphone capture: \(error.localizedDescription)")
              }
            }
          }
        }
      }
    }
  }

  func stop(completion: @escaping ([String: Any]) -> Void) {
    queue.async {
      guard let engine = self.engine, let request = self.request else {
        completion(["text": "", "durationMs": 0])
        return
      }
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
      request.endAudio()
      self.stopCompletion = completion
      self.task?.finish()
      self.queue.asyncAfter(deadline: .now() + 8) {
        guard let pending = self.stopCompletion else { return }
        self.stopCompletion = nil
        let result = [
          "text": self.transcript,
          "durationMs": self.durationMs(),
        ] as [String: Any]
        self.reset(cancelRecognition: false)
        pending(result)
      }
    }
  }

  func cancel(completion: (() -> Void)? = nil) {
    queue.async {
      self.generation += 1
      let pendingStart = self.startCompletion
      self.startCompletion = nil
      self.starting = false
      pendingStart?("Voice capture was cancelled.")
      self.stopCompletion?(["text": "", "durationMs": self.durationMs()])
      self.stopCompletion = nil
      self.reset(cancelRecognition: true)
      completion?()
    }
  }

  private func finishStart(_ generation: Int, error: String?) {
    guard generation == self.generation, let completion = startCompletion else { return }
    startCompletion = nil
    starting = false
    completion(error)
  }

  private func startEngine(recognizer: SFSpeechRecognizer) throws {
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw NSError(
        domain: "SamixVoice", code: 1,
        userInfo: [NSLocalizedDescriptionKey: "No enabled microphone input device was found."])
    }

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.taskHint = .dictation
    if #available(macOS 13.0, *) { request.addsPunctuation = true }

    self.recognizer = recognizer
    self.engine = engine
    self.request = request
    self.transcript = ""
    self.startedAt = Date()
    self.task = recognizer.recognitionTask(with: request) { [weak self] result, error in
      guard let self else { return }
      self.queue.async {
        if let result {
          self.transcript = result.bestTranscription.formattedString
          if !result.isFinal {
            writeFrame(["event": "partial", "text": self.transcript])
          }
          if result.isFinal { self.finishStopIfReady() }
        } else if let error {
          if self.stopCompletion != nil {
            self.finishStopIfReady()
          } else {
            writeFrame(["event": "failure", "message": error.localizedDescription])
            self.reset(cancelRecognition: true)
          }
        }
      }
    }

    if #available(macOS 27.0, *) {
      try installSendableAudioTap(input: input, format: format, request: request)
    } else {
      input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        request.append(buffer)
      }
    }
    engine.prepare()
    try engine.start()
  }

  private func finishStopIfReady() {
    guard let completion = stopCompletion else { return }
    stopCompletion = nil
    let result = ["text": transcript, "durationMs": durationMs()] as [String: Any]
    reset(cancelRecognition: false)
    completion(result)
  }

  private func reset(cancelRecognition: Bool) {
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    if cancelRecognition { task?.cancel() }
    engine = nil
    request = nil
    task = nil
    recognizer = nil
    startedAt = nil
    transcript = ""
  }

  private func durationMs() -> Int {
    guard let startedAt else { return 0 }
    return max(0, Int(Date().timeIntervalSince(startedAt) * 1000))
  }

  private func requestMicrophoneAccess(completion: @escaping (Bool) -> Void) {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      completion(true)
    case .denied, .restricted:
      completion(false)
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .audio, completionHandler: completion)
    @unknown default:
      completion(false)
    }
  }

  private func speechPermissionMessage(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
    switch status {
    case .authorized:
      return "Speech recognition is authorized."
    case .denied:
      return "SAMIX speech recognition permission was denied. Enable it under System Settings → Privacy & Security → Speech Recognition."
    case .restricted:
      return "macOS restrictions prevent speech recognition for SAMIX."
    case .notDetermined:
      return "macOS did not finish the speech recognition permission request."
    @unknown default:
      return "macOS returned an unknown speech recognition permission state."
    }
  }
}

@available(macOS 27.0, *)
private final class AudioRequestSink: @unchecked Sendable {
  private let request: SFSpeechAudioBufferRecognitionRequest

  init(request: SFSpeechAudioBufferRecognitionRequest) {
    self.request = request
  }

  func append(_ buffer: AVReadOnlyAudioPCMBuffer) {
    let mutable = AVAudioPCMBuffer(copying: buffer)
    request.append(mutable)
  }
}

@available(macOS 27.0, *)
private func installSendableAudioTap(
  input: AVAudioInputNode,
  format: AVAudioFormat,
  request: SFSpeechAudioBufferRecognitionRequest
) throws {
  let sink = AudioRequestSink(request: request)
  try input.installAudioTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
    sink.append(buffer)
  }
}

private let capture = LocalVoiceCapture()
private let inputFinished = DispatchSemaphore(value: 0)

DispatchQueue.global(qos: .userInitiated).async {
  while let line = readLine() {
    guard
      let data = line.data(using: .utf8),
      let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let id = frame["id"] as? String,
      let op = frame["op"] as? String
    else { continue }

    switch op {
    case "start":
      capture.start { result in
        if let message = result {
          reject(id, message)
        } else {
          reply(id, data: ["listening": true])
        }
      }
    case "stop":
      capture.stop { result in reply(id, data: result) }
    case "cancel":
      capture.cancel { reply(id, data: ["cancelled": true]) }
    case "shutdown":
      capture.cancel { reply(id, data: ["shutdown": true]) }
    default:
      reject(id, "Unknown local voice operation.")
    }
  }
  capture.cancel { inputFinished.signal() }
}

while inputFinished.wait(timeout: .now() + 0.1) == .timedOut {
  RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
