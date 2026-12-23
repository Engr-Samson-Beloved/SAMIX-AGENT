import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import Foundation

// A deliberately small native provider. It speaks the same newline-delimited
// protocol as the Windows provider, so the core keeps owning queues, timeouts,
// task cancellation, permission checks and verification.

private let protocolVersion = 1
private let maxFrameBytes = 1_048_576
private let outputLock = NSLock()

/// Owns only the synthetic inputs SAMIX has sent and not yet released. Every
/// post and cancellation shares this lock so Stop cannot race a late key-down.
private final class InputController {
  private struct PressedButton {
    let point: CGPoint
    let clickCount: Int
  }

  private let lock = NSLock()
  private let testMode = ProcessInfo.processInfo.environment["SAMIX_AX_TEST_MODE"] == "1"
  private var generation = 0
  private var pressedKeys: [CGKeyCode: CGEventFlags] = [:]
  private var keyOrder: [CGKeyCode] = []
  private var pressedButtons: [String: PressedButton] = [:]

  var isTestMode: Bool { testMode }

  var token: Int {
    lock.lock()
    defer { lock.unlock() }
    return generation
  }

  func check(_ token: Int) throws {
    lock.lock()
    defer { lock.unlock() }
    guard generation == token else { throw cancelledError() }
  }

  func cancelAndRelease() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    generation += 1
    return releaseAllLocked()
  }

  func keyDown(_ key: CGKeyCode, token: Int, flags: CGEventFlags = []) throws {
    lock.lock()
    defer { lock.unlock() }
    guard generation == token else { throw cancelledError() }
    guard pressedKeys[key] == nil else { return }
    if !testMode {
      guard let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true) else {
        throw ProviderError("INPUT_FAILED", "macOS could not create a key-down event.")
      }
      event.flags = flags
      event.post(tap: .cghidEventTap)
    }
    pressedKeys[key] = flags
    keyOrder.append(key)
  }

  func keyUp(_ key: CGKeyCode, flags: CGEventFlags = []) {
    lock.lock()
    defer { lock.unlock() }
    guard pressedKeys[key] != nil else { return }
    if !testMode {
      guard let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) else {
        return
      }
      event.flags = flags
      event.post(tap: .cghidEventTap)
    }
    pressedKeys.removeValue(forKey: key)
    keyOrder.removeAll { $0 == key }
  }

  func mouseDown(_ button: String, at point: CGPoint, clickCount: Int, token: Int) throws {
    lock.lock()
    defer { lock.unlock() }
    guard generation == token else { throw cancelledError() }
    guard pressedButtons[button] == nil else { return }
    if !testMode {
      guard let type = mouseType(button, down: true),
        let event = CGEvent(
          mouseEventSource: nil, mouseType: type, mouseCursorPosition: point,
          mouseButton: mouseButton(button))
      else { throw ProviderError("INPUT_FAILED", "macOS could not create a mouse-down event.") }
      event.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
      event.post(tap: .cghidEventTap)
    }
    pressedButtons[button] = PressedButton(point: point, clickCount: clickCount)
  }

  func mouseUp(_ button: String, at point: CGPoint) {
    lock.lock()
    defer { lock.unlock() }
    guard let pressed = pressedButtons[button] else { return }
    if !testMode {
      guard let type = mouseType(button, down: false),
        let event = CGEvent(
          mouseEventSource: nil, mouseType: type, mouseCursorPosition: point,
          mouseButton: mouseButton(button))
      else { return }
      event.setIntegerValueField(.mouseEventClickState, value: Int64(pressed.clickCount))
      event.post(tap: .cghidEventTap)
    }
    pressedButtons.removeValue(forKey: button)
  }

  func move(to point: CGPoint, token: Int) throws {
    lock.lock()
    defer { lock.unlock() }
    guard generation == token else { throw cancelledError() }
    guard !testMode else { return }
    guard
      let event = CGEvent(
        mouseEventSource: nil, mouseType: .mouseMoved,
        mouseCursorPosition: point, mouseButton: .left)
    else {
      throw ProviderError("INPUT_FAILED", "macOS could not create a cursor-move event.")
    }
    event.post(tap: .cghidEventTap)
  }

  func unicodeTap(_ text: String, token: Int) throws {
    lock.lock()
    defer { lock.unlock() }
    guard generation == token else { throw cancelledError() }
    guard !testMode else { return }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
      let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
    else { throw ProviderError("INPUT_FAILED", "macOS could not create a text event.") }
    let units = Array(text.utf16)
    units.withUnsafeBufferPointer { buffer in
      guard let base = buffer.baseAddress else { return }
      down.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: base)
      up.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: base)
    }
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
  }

  /// Test-only simulated held inputs exercise the same Stop bookkeeping without
  /// moving the user's cursor or sending keystrokes during a package smoke run.
  func armTestHold() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard testMode else { return false }
    pressedKeys[55] = .maskCommand
    if !keyOrder.contains(55) { keyOrder.append(55) }
    pressedButtons["left"] = PressedButton(point: .zero, clickCount: 1)
    return true
  }

  private func releaseAllLocked() -> [String: Any] {
    var releasedKeys: [Int] = []
    var releasedButtons: [String] = []
    for key in keyOrder.reversed() {
      if !testMode {
        var flags: CGEventFlags = []
        for remaining in pressedKeys.keys where remaining != key {
          if let modifierMask = Self.modifierMask(remaining) { flags.formUnion(modifierMask) }
        }
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) else {
          continue
        }
        event.flags = flags
        event.post(tap: .cghidEventTap)
      }
      releasedKeys.append(Int(key))
      pressedKeys.removeValue(forKey: key)
    }
    if !testMode {
      for button in pressedButtons.keys.sorted() {
        guard let type = mouseType(button, down: false),
          let event = CGEvent(
            mouseEventSource: nil, mouseType: type,
            mouseCursorPosition: pressedButtons[button]?.point ?? .zero,
            mouseButton: mouseButton(button))
        else { continue }
        event.setIntegerValueField(
          .mouseEventClickState, value: Int64(pressedButtons[button]?.clickCount ?? 1))
        event.post(tap: .cghidEventTap)
        releasedButtons.append(button)
      }
    } else {
      releasedButtons = pressedButtons.keys.sorted()
    }
    for key in releasedKeys { pressedKeys.removeValue(forKey: CGKeyCode(key)) }
    keyOrder.removeAll { pressedKeys[$0] == nil }
    for button in releasedButtons { pressedButtons.removeValue(forKey: button) }
    return ["keys": releasedKeys.sorted(), "buttons": releasedButtons.sorted()]
  }

  private static func modifierMask(_ key: CGKeyCode) -> CGEventFlags? {
    switch key {
    case 56, 60: return .maskShift
    case 59, 62: return .maskControl
    case 58, 61: return .maskAlternate
    case 54, 55: return .maskCommand
    default: return nil
    }
  }
}

private func cancelledError() -> ProviderError {
  ProviderError("USER_CANCELLED", "The desktop action was cancelled.", recoverable: false)
}

private func mouseButton(_ name: String) -> CGMouseButton {
  switch name {
  case "right": return .right
  case "middle": return .center
  default: return .left
  }
}

private func mouseType(_ name: String, down: Bool) -> CGEventType? {
  switch (name, down) {
  case ("left", true): return .leftMouseDown
  case ("left", false): return .leftMouseUp
  case ("right", true): return .rightMouseDown
  case ("right", false): return .rightMouseUp
  case ("middle", true): return .otherMouseDown
  case ("middle", false): return .otherMouseUp
  default: return nil
  }
}

private struct ProviderError: Error {
  let code: String
  let message: String
  let recoverable: Bool
  let details: [String: Any]?

  init(_ code: String, _ message: String, recoverable: Bool = true, details: [String: Any]? = nil) {
    self.code = code
    self.message = message
    self.recoverable = recoverable
    self.details = details
  }
}

private func reply(_ id: Any, ok: Bool, data: Any? = nil, error: ProviderError? = nil, ms: Int) {
  var frame: [String: Any] = ["id": id, "ok": ok, "ms": ms]
  if ok {
    frame["data"] = data ?? NSNull()
  } else if let error {
    var errorFrame: [String: Any] = [
      "code": error.code,
      "message": error.message,
      "recoverable": error.recoverable,
    ]
    if let details = error.details { errorFrame["details"] = details }
    frame["error"] = errorFrame
  }
  guard
    let bytes = try? JSONSerialization.data(
      withJSONObject: frame, options: [.fragmentsAllowed, .sortedKeys]),
    let text = String(data: bytes, encoding: .utf8)
  else { return }
  outputLock.lock()
  defer { outputLock.unlock() }
  FileHandle.standardOutput.write(Data((text + "\n").utf8))
}

private func axValue(_ element: AXUIElement, _ name: CFString) -> CFTypeRef? {
  var value: CFTypeRef?
  let result = AXUIElementCopyAttributeValue(element, name, &value)
  return result == .success ? value : nil
}

private func asAXElement(_ value: CFTypeRef?) -> AXUIElement? {
  guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}

private func axWindow(_ pid: pid_t, title: String) -> AXUIElement? {
  let application = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(application, 1.0)
  guard let windows = axValue(application, kAXWindowsAttribute as CFString) as? [AXUIElement] else {
    return nil
  }
  return windows.first { (axValue($0, kAXTitleAttribute as CFString) as? String) == title }
}

private func windowRecords(seedPids: Set<Int> = []) -> [[String: Any]] {
  let foregroundPID = NSWorkspace.shared.frontmostApplication.map { Int($0.processIdentifier) }
  let raw =
    CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
  var seen = Set<Int>()
  var result: [[String: Any]] = []

  for item in raw {
    guard let number = item[kCGWindowNumber as String] as? NSNumber,
      let owner = item[kCGWindowOwnerPID as String] as? NSNumber,
      let layer = item[kCGWindowLayer as String] as? NSNumber,
      let title = item[kCGWindowName as String] as? String,
      !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { continue }
    // Tauri's ambient SAMIX mist is an always-on-top floating panel at layer 5.
    // Include that named, on-screen layer alongside ordinary app windows, while
    // continuing to skip menus, tooltips and other transient high-level UI.
    let visibleMist =
      layer.intValue == 5
      && ((item[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false)
    guard layer.intValue == 0 || visibleMist else { continue }
    let handle = number.intValue
    let pid = owner.intValue
    guard handle > 0, pid > 0, seen.insert(handle).inserted else { continue }

    let bounds = item[kCGWindowBounds as String] as? [String: NSNumber] ?? [:]
    let x = bounds["X"]?.doubleValue ?? 0
    let y = bounds["Y"]?.doubleValue ?? 0
    let width = bounds["Width"]?.doubleValue ?? 0
    let height = bounds["Height"]?.doubleValue ?? 0
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, 0.5)
    let focusedTitle = axValue(app, kAXFocusedWindowAttribute as CFString)
      .flatMap(asAXElement)
      .flatMap { axValue($0, kAXTitleAttribute as CFString) as? String }
    let minimized =
      axWindow(pid_t(pid), title: title).flatMap {
        axValue($0, kAXMinimizedAttribute as CFString) as? NSNumber
      }?.boolValue ?? false
    let processName = item[kCGWindowOwnerName as String] as? String ?? "Unknown application"

    result.append([
      "handle": handle,
      "title": title,
      "processName": processName,
      "processId": pid,
      "bounds": [x, y, width, height],
      "isActive": foregroundPID == pid && focusedTitle == title,
      "isMinimized": minimized,
      "isOwn": seedPids.contains(pid),
    ])
  }
  return result
}

private func findWindow(_ handle: Int, seedPids: Set<Int> = []) -> (
  record: [String: Any], element: AXUIElement
)? {
  guard
    let record = windowRecords(seedPids: seedPids).first(where: { ($0["handle"] as? Int) == handle }
    ),
    let pid = record["processId"] as? Int,
    let title = record["title"] as? String,
    let element = axWindow(pid_t(pid), title: title)
  else { return nil }
  return (record, element)
}

private func activeRecord(_ windows: [[String: Any]]) -> [String: Any]? {
  windows.first(where: { ($0["isActive"] as? Bool) == true })
}

private func handle(_ params: [String: Any]) -> Int? {
  guard let number = params["handle"] as? NSNumber, number.intValue > 0 else { return nil }
  return number.intValue
}

private func seedPids(_ params: [String: Any]) -> Set<Int> {
  Set((params["seedPids"] as? [NSNumber] ?? []).map(\.intValue).filter { $0 > 0 })
}

private struct ElementNode {
  let element: AXUIElement
  let ref: Int
  let depth: Int
  let role: String
  let name: String
  let value: String?
  let automationId: String
  let runtimeId: String
  let bounds: [Double]
  let enabled: Bool
  let patterns: [String]
  let toggle: String?

  var json: [String: Any] {
    [
      "ref": ref,
      "depth": depth,
      "role": role,
      "name": name,
      "value": value as Any? ?? NSNull(),
      "automationId": automationId,
      "runtimeId": runtimeId,
      "nativeHandle": 0,
      "bounds": bounds,
      "enabled": enabled,
      "patterns": patterns,
      "toggle": toggle as Any? ?? NSNull(),
    ]
  }
}

private struct ElementSnapshot {
  let window: [String: Any]
  let tree: String
  let truncatedReason: String?
  let scanned: Int
  let nodes: [ElementNode]

  var json: [String: Any] {
    [
      "window": window,
      "tree": tree,
      "truncated": truncatedReason != nil,
      "truncatedReason": truncatedReason as Any? ?? NSNull(),
      "nodeCount": nodes.count,
      "scanned": scanned,
      "elements": nodes.map(\.json),
      "text": render(),
    ]
  }

  func render() -> String {
    let title = String(window["title"] as? String ?? "")
    let processName = String(window["processName"] as? String ?? "Unknown application")
    var lines = [
      "tree=\(tree) window=\(window["handle"] ?? 0) \"\(truncate(title, limit: 60))\" (\(processName))"
    ]

    for node in nodes {
      var line = "[\(node.ref)]\(String(repeating: "  ", count: node.depth)) \(node.role)"
      if !node.name.isEmpty { line += " \"\(truncate(node.name))\"" }
      if let value = node.value { line += " = \"\(truncate(value, limit: 60))\"" }
      if let toggle = node.toggle { line += " [toggle=\(toggle)]" }
      if !node.enabled { line += " [disabled]" }
      lines.append(line)
    }

    var finalLine = "truncated: \(truncatedReason == nil ? "false" : "true")"
    if let truncatedReason { finalLine += " (\(truncatedReason))" }
    lines.append(finalLine)
    return lines.joined(separator: "\n")
  }
}

private func compact(_ text: String) -> String {
  text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
}

private func truncate(_ text: String, limit: Int = 80) -> String {
  let value = compact(text)
  guard value.count > limit else { return value }
  return String(value.prefix(max(0, limit - 1))) + "…"
}

private func stringValue(_ value: CFTypeRef?) -> String? {
  guard let value else { return nil }
  if let string = value as? String { return string }
  if let number = value as? NSNumber { return number.stringValue }
  return nil
}

private func axChildren(_ element: AXUIElement) -> [AXUIElement] {
  axValue(element, kAXChildrenAttribute as CFString) as? [AXUIElement] ?? []
}

private func axBounds(_ element: AXUIElement) -> [Double]? {
  guard let position = axValue(element, kAXPositionAttribute as CFString),
    CFGetTypeID(position) == AXValueGetTypeID(),
    let size = axValue(element, kAXSizeAttribute as CFString),
    CFGetTypeID(size) == AXValueGetTypeID()
  else { return nil }

  var point = CGPoint.zero
  var dimensions = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
    AXValueGetValue(size as! AXValue, .cgSize, &dimensions)
  else { return nil }
  guard dimensions.width > 0, dimensions.height > 0 else { return nil }
  return [Double(point.x), Double(point.y), Double(dimensions.width), Double(dimensions.height)]
}

private func axRole(_ element: AXUIElement) -> String {
  let raw = axValue(element, kAXRoleAttribute as CFString) as? String ?? "AXUnknown"
  let roles: [String: String] = [
    "AXApplication": "Application", "AXButton": "Button", "AXCheckBox": "CheckBox",
    "AXComboBox": "ComboBox", "AXDisclosureTriangle": "TreeItem", "AXGroup": "Group",
    "AXImage": "Image", "AXLink": "Link", "AXList": "List", "AXMenu": "Menu",
    "AXMenuBar": "MenuBar", "AXMenuItem": "MenuItem", "AXOutline": "Tree",
    "AXPopUpButton": "ComboBox", "AXRadioButton": "RadioButton", "AXRow": "ListItem",
    "AXScrollArea": "Pane", "AXScrollBar": "ScrollBar", "AXSlider": "Slider",
    "AXStaticText": "Text", "AXTabGroup": "Tab", "AXTabButton": "TabItem",
    "AXTable": "Table", "AXTextArea": "Edit", "AXTextField": "Edit",
    "AXToolbar": "ToolBar", "AXUnknown": "Unknown", "AXWindow": "Window",
  ]
  return roles[raw] ?? (raw.hasPrefix("AX") ? String(raw.dropFirst(2)) : raw)
}

private func axNode(
  _ element: AXUIElement,
  ref: Int,
  depth: Int,
  runtimeId: String,
  bounds: [Double]
) -> ElementNode {
  let roleName = axValue(element, kAXRoleAttribute as CFString) as? String ?? "AXUnknown"
  let role = axRole(element)
  let value = stringValue(axValue(element, kAXValueAttribute as CFString))
  let name =
    (axValue(element, kAXTitleAttribute as CFString) as? String)
    ?? (axValue(element, kAXDescriptionAttribute as CFString) as? String)
    ?? (axValue(element, kAXHelpAttribute as CFString) as? String)
    ?? ""
  let automationId = axValue(element, kAXIdentifierAttribute as CFString) as? String ?? ""
  let enabled = (axValue(element, kAXEnabledAttribute as CFString) as? NSNumber)?.boolValue ?? true

  var actionNames: CFArray?
  if AXUIElementCopyActionNames(element, &actionNames) != .success { actionNames = nil }
  let actions = (actionNames as? [String]) ?? []
  let canPress = actions.contains(kAXPressAction as String)
  let isToggle = roleName == "AXCheckBox" || roleName == "AXRadioButton"

  var canSetValue = DarwinBoolean(false)
  let valueIsSettable =
    AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &canSetValue) == .success
    && canSetValue.boolValue
    && (axValue(element, kAXValueAttribute as CFString) as? String) != nil

  var patterns: [String] = []
  if canPress { patterns.append("invoke") }
  if isToggle && canPress { patterns.append("toggle") }
  if valueIsSettable { patterns.append("value") }

  let toggle: String?
  if isToggle, let number = axValue(element, kAXValueAttribute as CFString) as? NSNumber {
    switch number.intValue {
    case 0: toggle = "off"
    case 1: toggle = "on"
    case 2: toggle = "indeterminate"
    default: toggle = nil
    }
  } else {
    toggle = nil
  }

  return ElementNode(
    element: element,
    ref: ref,
    depth: depth,
    role: role,
    name: name,
    value: value,
    automationId: automationId,
    runtimeId: runtimeId,
    bounds: bounds,
    enabled: enabled,
    patterns: patterns,
    toggle: toggle
  )
}

private func elementSnapshot(_ params: [String: Any]) throws -> ElementSnapshot {
  if params["handle"] != nil && handle(params) == nil {
    throw ProviderError(
      "INVALID_INPUT", "A positive window handle is required.", recoverable: false)
  }
  let maxDepth = (params["maxDepth"] as? NSNumber)?.intValue ?? 12
  let maxNodes = (params["maxNodes"] as? NSNumber)?.intValue ?? 400
  let timeoutMs = (params["timeoutMs"] as? NSNumber)?.intValue ?? 2000
  let includeOffscreen = params["includeOffscreen"] as? Bool ?? false
  guard (1...64).contains(maxDepth), (1...2000).contains(maxNodes), timeoutMs > 0 else {
    throw ProviderError(
      "INVALID_INPUT", "Snapshot bounds are outside their allowed range.", recoverable: false)
  }

  let records = windowRecords(seedPids: seedPids(params))
  let requested = handle(params)
  let candidates = records.filter { ($0["isOwn"] as? Bool) != true }
  let record =
    requested.flatMap { value in candidates.first { ($0["handle"] as? Int) == value } }
    ?? (requested == nil
      ? candidates.first(where: { $0["isActive"] as? Bool == true }) ?? candidates.first : nil)
  guard let record,
    let pid = record["processId"] as? Int,
    let title = record["title"] as? String,
    let windowElement = axWindow(pid_t(pid), title: title)
  else {
    throw ProviderError(
      "WINDOW_NOT_FOUND",
      requested == nil
        ? "There are no accessible ordinary windows open on this desktop."
        : "No such accessible window: \(requested!)."
    )
  }

  let target = record["bounds"] as? [Double] ?? [0, 0, 0, 0]
  let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
  var nodes: [ElementNode] = []
  var scanned = 0
  var truncatedReason: String?
  var depthLimited = false

  func walk(_ parent: AXUIElement, rawDepth: Int, renderDepth: Int, path: [Int]) {
    guard truncatedReason == nil else { return }
    if rawDepth >= maxDepth {
      depthLimited = true
      return
    }

    let children = axChildren(parent)
    for (index, child) in children.enumerated() {
      if nodes.count >= maxNodes {
        truncatedReason = "nodes"
        return
      }
      if Date() >= deadline {
        truncatedReason = "time"
        return
      }
      scanned += 1

      let childPath = path + [index]
      let runtimeId = "\(pid):" + childPath.map { String($0) }.joined(separator: ".")
      guard let bounds = axBounds(child) else { continue }
      let rect = CGRect(x: bounds[0], y: bounds[1], width: bounds[2], height: bounds[3])
      let windowRect = CGRect(x: target[0], y: target[1], width: target[2], height: target[3])
      if !includeOffscreen && !rect.intersects(windowRect) { continue }

      let node = axNode(
        child, ref: nodes.count + 1, depth: renderDepth, runtimeId: runtimeId, bounds: bounds)
      let actionable = node.patterns.contains {
        ["invoke", "toggle", "value", "select", "expand"].contains($0)
      }
      let structural = ["Pane", "Group", "Custom", "Document", "Window", "TitleBar"].contains(
        node.role)
      let worthEmitting =
        actionable || (structural ? !node.name.isEmpty : (!node.name.isEmpty || node.value != nil))

      let nextRenderDepth: Int
      if worthEmitting {
        nodes.append(node)
        nextRenderDepth = renderDepth + 1
      } else {
        nextRenderDepth = renderDepth
      }
      walk(child, rawDepth: rawDepth + 1, renderDepth: nextRenderDepth, path: childPath)
      if truncatedReason != nil { return }
    }
  }

  walk(windowElement, rawDepth: 0, renderDepth: 0, path: [])
  if truncatedReason == nil && depthLimited { truncatedReason = "depth" }

  let canonical = nodes.map {
    "\($0.depth)\u{1f}\($0.role)\u{1f}\($0.name)\u{1f}\($0.automationId)\u{1e}"
  }.joined()
  let digest = Insecure.SHA1.hash(data: Data(canonical.utf8))
  let tree = digest.prefix(4).map { String(format: "%02x", Int($0)) }.joined()
  return ElementSnapshot(
    window: record, tree: tree, truncatedReason: truncatedReason, scanned: scanned, nodes: nodes)
}

private func actionRef(_ params: [String: Any]) throws -> Int {
  guard let raw = params["ref"] as? NSNumber, raw.intValue > 0 else {
    throw ProviderError("INVALID_INPUT", "A positive element ref is required.", recoverable: false)
  }
  return raw.intValue
}

private func actionSnapshot(_ params: [String: Any]) throws -> (ElementSnapshot, ElementNode) {
  guard let expectedTree = params["tree"] as? String, !expectedTree.isEmpty else {
    throw ProviderError(
      "INVALID_INPUT", "An action must carry the tree hash from its snapshot.", recoverable: false)
  }
  let snapshot = try elementSnapshot(params)
  guard snapshot.tree == expectedTree else {
    throw ProviderError(
      "STALE_REF",
      "The window changed since it was read. Take a fresh snapshot before acting.",
      details: ["tree": snapshot.tree]
    )
  }
  let ref = try actionRef(params)
  guard let node = snapshot.nodes.first(where: { $0.ref == ref }) else {
    throw ProviderError("ELEMENT_NOT_FOUND", "There is no element [\(ref)] in this window.")
  }
  return (snapshot, node)
}

private func invoke(_ params: [String: Any]) throws -> [String: Any] {
  let (before, node) = try actionSnapshot(params)
  guard node.enabled else {
    throw ProviderError(
      "PATTERN_UNAVAILABLE", "\"\(node.name.isEmpty ? node.role : node.name)\" is disabled.")
  }
  guard node.patterns.contains("invoke") || node.patterns.contains("toggle") else {
    throw ProviderError(
      "PATTERN_UNAVAILABLE",
      "\"\(node.name.isEmpty ? node.role : node.name)\" has no supported press action.")
  }

  let beforeHandles = Set(
    windowRecords(seedPids: seedPids(params)).compactMap { $0["handle"] as? Int })
  let result = AXUIElementPerformAction(node.element, kAXPressAction as CFString)
  guard result == .success else {
    throw ProviderError(
      "PATTERN_UNAVAILABLE", "The accessibility press failed with code \(result.rawValue).")
  }

  Thread.sleep(forTimeInterval: 0.15)
  var afterParams = params
  afterParams["handle"] = before.window["handle"]
  let after = try? elementSnapshot(afterParams)
  let afterHandles = Set(
    windowRecords(seedPids: seedPids(params)).compactMap { $0["handle"] as? Int })
  let toggleAfter = after?.nodes.first(where: { $0.runtimeId == node.runtimeId })?.toggle

  return [
    "ref": node.ref,
    "name": node.name,
    "role": node.role,
    "runtimeId": node.runtimeId,
    "how": node.patterns.contains("toggle") ? "toggle" : "invoke",
    "toggleBefore": node.toggle as Any? ?? NSNull(),
    "toggleAfter": toggleAfter as Any? ?? NSNull(),
    "treeBefore": before.tree,
    "treeAfter": after?.tree ?? before.tree,
    "treeChanged": after.map { $0.tree != before.tree } ?? false,
    "newWindows": Array(afterHandles.subtracting(beforeHandles)).sorted(),
  ]
}

private func setValue(_ params: [String: Any]) throws -> [String: Any] {
  guard let text = params["text"] as? String else {
    throw ProviderError("INVALID_INPUT", "setValue needs the text to set.", recoverable: false)
  }
  let (_, node) = try actionSnapshot(params)
  guard node.enabled else {
    throw ProviderError(
      "PATTERN_UNAVAILABLE", "\"\(node.name.isEmpty ? node.role : node.name)\" is disabled.")
  }
  guard node.patterns.contains("value") else {
    throw ProviderError(
      "PATTERN_UNAVAILABLE",
      "\"\(node.name.isEmpty ? node.role : node.name)\" does not expose a writable text value.")
  }

  let result = AXUIElementSetAttributeValue(
    node.element, kAXValueAttribute as CFString, text as CFString)
  guard result == .success else {
    throw ProviderError(
      "PATTERN_UNAVAILABLE", "The accessibility value could not be set (code \(result.rawValue)).")
  }
  let after = stringValue(axValue(node.element, kAXValueAttribute as CFString))
  return [
    "ref": node.ref,
    "name": node.name,
    "role": node.role,
    "runtimeId": node.runtimeId,
    "requested": text,
    "valueBefore": node.value as Any? ?? NSNull(),
    "valueAfter": after as Any? ?? NSNull(),
    "matches": after == text,
  ]
}

private func screenPoint(_ x: Double, _ y: Double) throws -> CGPoint {
  guard x.isFinite, y.isFinite, abs(x) < 100_000, abs(y) < 100_000 else {
    throw ProviderError(
      "INVALID_INPUT", "Screen coordinates are outside the supported range.", recoverable: false)
  }
  var displayCount: UInt32 = 0
  guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
    throw ProviderError("INPUT_FAILED", "macOS did not report an active display.")
  }
  var displays = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
  let result = displays.withUnsafeMutableBufferPointer { buffer in
    CGGetActiveDisplayList(displayCount, buffer.baseAddress, &displayCount)
  }
  guard result == .success else {
    throw ProviderError("INPUT_FAILED", "macOS could not read active display bounds.")
  }
  let point = CGPoint(x: x, y: y)
  guard displays.prefix(Int(displayCount)).contains(where: { CGDisplayBounds($0).contains(point) })
  else {
    throw ProviderError(
      "INVALID_INPUT", "The requested point is outside every active display.", recoverable: false)
  }
  return point
}

private func cancellablePause(_ seconds: Double, input: InputController, token: Int) throws {
  let deadline = Date().addingTimeInterval(seconds)
  while Date() < deadline {
    try input.check(token)
    Thread.sleep(forTimeInterval: min(0.01, max(0, deadline.timeIntervalSinceNow)))
  }
  try input.check(token)
}

private func moveCursor(
  to point: CGPoint, durationMs: Int, input: InputController, token: Int
) throws {
  guard (0...2_000).contains(durationMs) else {
    throw ProviderError(
      "INVALID_INPUT", "Cursor movement must be between 0 and 2000 ms.", recoverable: false)
  }
  let start = CGEvent(source: nil)?.location ?? point
  let steps = durationMs == 0 ? 1 : max(1, Int((Double(durationMs) * 60 / 1_000).rounded()))
  let interval = durationMs == 0 ? 0 : Double(durationMs) / 1_000 / Double(steps)
  for step in 1...steps {
    let fraction = Double(step) / Double(steps)
    let current = CGPoint(
      x: start.x + (point.x - start.x) * fraction,
      y: start.y + (point.y - start.y) * fraction)
    try input.move(to: current, token: token)
    if step < steps { try cancellablePause(interval, input: input, token: token) }
  }
}

private func clickAt(
  _ point: CGPoint, button: String, double: Bool, moveMs: Int,
  input: InputController, token: Int
) throws {
  guard ["left", "right", "middle"].contains(button) else {
    throw ProviderError(
      "INVALID_INPUT", "Mouse button must be left, right, or middle.", recoverable: false)
  }
  try moveCursor(to: point, durationMs: moveMs, input: input, token: token)
  let clickCount = double ? 2 : 1
  for index in 0..<clickCount {
    try input.mouseDown(button, at: point, clickCount: index + 1, token: token)
    defer { input.mouseUp(button, at: point) }
    try cancellablePause(0.03, input: input, token: token)
    input.mouseUp(button, at: point)
    if index + 1 < clickCount { try cancellablePause(0.03, input: input, token: token) }
  }
  try cancellablePause(0.03, input: input, token: token)
}

private func newWindowHandles(_ params: [String: Any]) -> Set<Int> {
  Set(windowRecords(seedPids: seedPids(params)).compactMap { $0["handle"] as? Int })
}

private func click(_ params: [String: Any], input: InputController, token: Int) throws -> [String:
  Any]
{
  let button = params["button"] as? String ?? "left"
  let double = params["doubleClick"] as? Bool ?? false
  let moveMs = (params["moveMs"] as? NSNumber)?.intValue ?? 0
  let beforeHandles = newWindowHandles(params)

  if params["ref"] != nil {
    let (before, node) = try actionSnapshot(params)
    guard node.enabled else {
      throw ProviderError(
        "PATTERN_UNAVAILABLE", "\"\(node.name.isEmpty ? node.role : node.name)\" is disabled.")
    }
    guard node.bounds.count == 4, node.bounds[2] > 0, node.bounds[3] > 0 else {
      throw ProviderError(
        "PATTERN_UNAVAILABLE",
        "\"\(node.name.isEmpty ? node.role : node.name)\" has no on-screen area to click.")
    }
    let point = try screenPoint(
      node.bounds[0] + node.bounds[2] / 2, node.bounds[1] + node.bounds[3] / 2)
    try clickAt(point, button: button, double: double, moveMs: moveMs, input: input, token: token)
    var afterParams = params
    afterParams["handle"] = before.window["handle"]
    let after = try? elementSnapshot(afterParams)
    let afterHandles = newWindowHandles(params)
    let toggleAfter = after?.nodes.first(where: { $0.runtimeId == node.runtimeId })?.toggle
    return [
      "ref": node.ref,
      "name": node.name,
      "role": node.role,
      "runtimeId": node.runtimeId,
      "how": "click",
      "point": [point.x, point.y],
      "toggleBefore": node.toggle as Any? ?? NSNull(),
      "toggleAfter": toggleAfter as Any? ?? NSNull(),
      "treeBefore": before.tree,
      "treeAfter": after?.tree ?? before.tree,
      "treeChanged": after.map { $0.tree != before.tree } ?? false,
      "newWindows": Array(afterHandles.subtracting(beforeHandles)).sorted(),
    ]
  }

  guard let x = params["x"] as? NSNumber, let y = params["y"] as? NSNumber,
    x.doubleValue.rounded() == x.doubleValue, y.doubleValue.rounded() == y.doubleValue
  else {
    throw ProviderError(
      "INVALID_INPUT", "A click needs integer screen coordinates x and y.", recoverable: false)
  }
  let point = try screenPoint(x.doubleValue, y.doubleValue)
  try clickAt(point, button: button, double: double, moveMs: moveMs, input: input, token: token)
  try cancellablePause(0.03, input: input, token: token)
  return [
    "point": [point.x, point.y],
    "how": "click",
    "newWindows": Array(newWindowHandles(params).subtracting(beforeHandles)).sorted(),
  ]
}

private func modifier(_ name: String) -> (CGKeyCode, CGEventFlags)? {
  switch name.lowercased() {
  case "shift": return (56, .maskShift)
  case "ctrl", "control": return (59, .maskControl)
  case "alt", "option": return (58, .maskAlternate)
  case "cmd", "command", "meta", "win", "windows": return (55, .maskCommand)
  default: return nil
  }
}

private func keyCode(_ raw: String) -> CGKeyCode? {
  let name = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  let named: [String: CGKeyCode] = [
    "enter": 36, "return": 36, "tab": 48, "escape": 53, "esc": 53,
    "space": 49, "spacebar": 49, "backspace": 51, "delete": 117, "del": 117,
    "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "up": 126, "down": 125, "left": 123, "right": 124,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  ]
  if let code = named[name] { return code }
  let ansi: [Character: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7,
    "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
    "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22,
    "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
    "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37,
    "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
    "n": 45, "m": 46, ".": 47, "`": 50,
  ]
  guard name.count == 1, let character = name.first else { return nil }
  return ansi[character]
}

private func pressKey(_ params: [String: Any], input: InputController, token: Int) throws
  -> [String: Any]
{
  guard let chord = params["keys"] as? String else {
    throw ProviderError("INVALID_INPUT", "pressKey needs a key or key chord.", recoverable: false)
  }
  let parts = chord.split(separator: "+", omittingEmptySubsequences: false)
    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
  guard !parts.isEmpty, parts.count <= 8, parts.allSatisfy({ !$0.isEmpty }) else {
    throw ProviderError("INVALID_INPUT", "The key chord is empty or too long.", recoverable: false)
  }
  let modifierParts = parts.dropLast().map { part -> (CGKeyCode, CGEventFlags)? in
    guard let value = modifier(part) else { return nil }
    return value
  }
  guard modifierParts.allSatisfy({ $0 != nil }), let main = keyCode(String(parts.last!)) else {
    throw ProviderError(
      "INVALID_INPUT", "The key chord contains an unsupported macOS key.", recoverable: false)
  }
  let modifiers = modifierParts.compactMap { $0 }
  guard Set(modifiers.map(\.0)).count == modifiers.count else {
    throw ProviderError(
      "INVALID_INPUT", "A modifier may appear only once in a key chord.", recoverable: false)
  }

  var pressed: [(CGKeyCode, CGEventFlags)] = []
  var flags: CGEventFlags = []
  defer {
    for (code, mask) in pressed.reversed() {
      flags.subtract(mask)
      input.keyUp(code, flags: flags)
    }
  }
  for (code, mask) in modifiers {
    flags.formUnion(mask)
    try input.keyDown(code, token: token, flags: flags)
    pressed.append((code, mask))
  }
  try input.keyDown(main, token: token, flags: flags)
  defer { input.keyUp(main, flags: flags) }
  try cancellablePause(0.01, input: input, token: token)
  input.keyUp(main, flags: flags)
  try cancellablePause(0.01, input: input, token: token)
  return ["chord": chord, "parts": parts]
}

private func typeText(
  _ text: String, input: InputController, token: Int
) throws -> Int {
  let requested = text.utf16.count
  guard requested <= 1_500 else {
    throw ProviderError(
      "INVALID_INPUT", "A single typing action is limited to 1500 UTF-16 units.",
      recoverable: false)
  }
  var sent = 0
  for character in text {
    do {
      try input.check(token)
      if character == "\n" || character == "\r" {
        try input.keyDown(36, token: token)
        input.keyUp(36)
      } else {
        try input.unicodeTap(String(character), token: token)
      }
      sent += character.utf16.count
      try cancellablePause(0.01, input: input, token: token)
    } catch {
      do { try input.check(token) } catch { return sent }
      throw error
    }
  }
  return sent
}

private func type(_ params: [String: Any], input: InputController, token: Int) throws -> [String:
  Any]
{
  guard let text = params["text"] as? String else {
    throw ProviderError("INVALID_INPUT", "desktop.type needs text.", recoverable: false)
  }
  var element: ElementNode?
  if params["ref"] != nil {
    let (_, node) = try actionSnapshot(params)
    guard node.enabled else {
      throw ProviderError(
        "PATTERN_UNAVAILABLE", "\"\(node.name.isEmpty ? node.role : node.name)\" is disabled.")
    }
    guard node.bounds.count == 4, node.bounds[2] > 0, node.bounds[3] > 0 else {
      throw ProviderError(
        "PATTERN_UNAVAILABLE",
        "\"\(node.name.isEmpty ? node.role : node.name)\" has no on-screen area to click.")
    }
    let point = try screenPoint(
      node.bounds[0] + node.bounds[2] / 2, node.bounds[1] + node.bounds[3] / 2)
    try clickAt(
      point, button: "left", double: false,
      moveMs: (params["moveMs"] as? NSNumber)?.intValue ?? 0, input: input, token: token)
    try cancellablePause(0.03, input: input, token: token)
    element = node
  } else if params["tree"] != nil {
    throw ProviderError(
      "INVALID_INPUT", "tree must be supplied together with ref.", recoverable: false)
  }

  let sent = try typeText(text, input: input, token: token)
  let result: [String: Any] = [
    "requested": text,
    "sent": sent,
    "cancelled": sent < text.utf16.count,
  ]
  guard let element else { return result }
  return result.merging([
    "ref": element.ref,
    "name": element.name,
    "role": element.role,
    "runtimeId": element.runtimeId,
  ]) { _, new in new }
}

private func trusted(prompt: Bool) -> Bool {
  let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue()
  return AXIsProcessTrustedWithOptions([promptKey: prompt] as CFDictionary)
}

private func perform(_ op: String, _ params: [String: Any], input: InputController, token: Int)
  throws -> Any
{
  if op == "test.controlWait" {
    guard input.isTestMode else {
      throw ProviderError("INVALID_INPUT", "The test operation is unavailable.", recoverable: false)
    }
    for _ in 0..<500 {
      try input.check(token)
      Thread.sleep(forTimeInterval: 0.01)
    }
    return ["completed": true]
  }
  if op == "ping" {
    let smokeMode = ProcessInfo.processInfo.environment["SAMIX_AX_TEST_MODE"] == "1"
    let allowed = trusted(prompt: !smokeMode)
    let detail =
      allowed
      ? "macOS Accessibility permission is available."
      : smokeMode
        ? "Accessibility permission was not requested by the packaged smoke check."
        : "Allow SAMIX Accessibility under System Settings → Privacy & Security → Accessibility, then restart SAMIX Agent."
    #if arch(arm64)
      let architecture = "arm64"
    #elseif arch(x86_64)
      let architecture = "x86_64"
    #else
      let architecture = "unknown"
    #endif
    return [
      "protocolVersion": protocolVersion,
      "pid": Int(getpid()),
      "python": "macOS Accessibility",
      "architecture": architecture,
      "dpiAwareness": "native-points",
      "com": "not-applicable",
      "uia": allowed,
      "uiaDetail": detail,
    ]
  }

  guard trusted(prompt: false) else {
    throw ProviderError(
      "UNSUPPORTED_PLATFORM",
      "macOS Accessibility permission is missing. Allow SAMIX Accessibility under System Settings → Privacy & Security → Accessibility, then restart SAMIX Agent.",
      recoverable: true)
  }
  try input.check(token)

  switch op {
  case "snapshot":
    return try elementSnapshot(params).json
  case "findElement":
    let snapshot = try elementSnapshot(params)
    let query = (params["query"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let role = (params["role"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let actionableOnly = params["actionableOnly"] as? Bool ?? false
    let limit = (params["limit"] as? NSNumber)?.intValue ?? 20
    guard (1...50).contains(limit) else {
      throw ProviderError(
        "INVALID_INPUT", "Element search limit must be between 1 and 50.", recoverable: false)
    }
    let needle = query.lowercased()
    let wantedRole = role.lowercased()
    let matches = snapshot.nodes.filter { node in
      if !wantedRole.isEmpty && node.role.lowercased() != wantedRole { return false }
      if actionableOnly
        && !node.patterns.contains(where: {
          ["invoke", "toggle", "value", "select", "expand"].contains($0)
        })
      {
        return false
      }
      if needle.isEmpty { return true }
      return "\(node.name) \(node.value ?? "") \(node.automationId)".lowercased().contains(needle)
    }
    let exact =
      needle.isEmpty
      ? []
      : matches.filter {
        $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == needle
      }
    let exactRefs = Set(exact.map(\.ref))
    let ordered = exact + matches.filter { !exactRefs.contains($0.ref) }
    return [
      "tree": snapshot.tree,
      "window": snapshot.window,
      "truncated": snapshot.truncatedReason != nil,
      "matchCount": ordered.count,
      "exactCount": exact.count,
      "elements": Array(ordered.prefix(limit)).map(\.json),
    ]
  case "invoke":
    return try invoke(params)
  case "setValue":
    return try setValue(params)
  case "click":
    return try click(params, input: input, token: token)
  case "type":
    return try type(params, input: input, token: token)
  case "pressKey":
    return try pressKey(params, input: input, token: token)
  case "window.list":
    return ["windows": windowRecords(seedPids: seedPids(params))]
  case "window.active":
    let windows = windowRecords(seedPids: seedPids(params))
    return ["windows": windows, "active": activeRecord(windows) as Any? ?? NSNull()]
  case "window.exists":
    guard let value = handle(params) else {
      throw ProviderError(
        "INVALID_INPUT", "A positive window handle is required.", recoverable: false)
    }
    return ["exists": findWindow(value, seedPids: seedPids(params)) != nil]
  case "window.focus":
    guard let value = handle(params) else {
      throw ProviderError(
        "INVALID_INPUT", "A positive window handle is required.", recoverable: false)
    }
    guard let target = findWindow(value, seedPids: seedPids(params)) else {
      return ["focused": false, "active": NSNull()]
    }
    if target.record["isOwn"] as? Bool == true {
      throw ProviderError(
        "INVALID_INPUT", "SAMIX will not focus its own window.", recoverable: false)
    }
    guard let pid = target.record["processId"] as? Int else {
      return ["focused": false, "active": NSNull()]
    }
    let activated =
      NSRunningApplication(processIdentifier: pid_t(pid))?.activate(options: [.activateAllWindows])
      ?? false
    _ = AXUIElementSetAttributeValue(target.element, kAXMainAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(
      target.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    let now = windowRecords(seedPids: seedPids(params))
    let active = activeRecord(now)
    return [
      "focused": activated && (active?["handle"] as? Int) == value,
      "active": active as Any? ?? target.record,
    ]
  case "window.close":
    guard let value = handle(params) else {
      throw ProviderError(
        "INVALID_INPUT", "A positive window handle is required.", recoverable: false)
    }
    guard let target = findWindow(value, seedPids: seedPids(params)) else {
      return ["requested": false, "reason": "no-such-window"]
    }
    if target.record["isOwn"] as? Bool == true {
      throw ProviderError(
        "INVALID_INPUT", "SAMIX will not close its own window.", recoverable: false)
    }
    var closeButton: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(
        target.element, kAXCloseButtonAttribute as CFString, &closeButton) == .success,
      let button = asAXElement(closeButton)
    else {
      return ["requested": false, "reason": "window-has-no-close-button"]
    }
    let result = AXUIElementPerformAction(button, kAXPressAction as CFString)
    if result != .success {
      return ["requested": false, "reason": "accessibility-close-failed-\(result.rawValue)"]
    }
    return ["requested": true]
  default:
    throw ProviderError(
      "INVALID_INPUT", "The macOS Accessibility provider does not implement \(op).",
      recoverable: false)
  }
}

private let inputController = InputController()
private let actionQueue = DispatchQueue(label: "com.samix.accessibility.actions")

while let line = readLine() {
  if line.utf8.count > maxFrameBytes { continue }
  guard let bytes = line.data(using: .utf8),
    let frame = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
    let id = frame["id"],
    let op = frame["op"] as? String
  else { continue }

  if op == "shutdown" {
    _ = inputController.cancelAndRelease()
    reply(id, ok: true, data: ["stopped": true], ms: 0)
    break
  }
  if op == "cancel" || op == "stop" {
    let released = inputController.cancelAndRelease()
    reply(id, ok: true, data: ["cancelled": true, "released": released], ms: 0)
    continue
  }
  if op == "test.controlArm" {
    if inputController.armTestHold() {
      reply(id, ok: true, data: ["armed": true], ms: 0)
    } else {
      reply(
        id, ok: false,
        error: ProviderError(
          "INVALID_INPUT", "The test operation is unavailable.", recoverable: false),
        ms: 0)
    }
    continue
  }

  let params = frame["params"] as? [String: Any] ?? [:]
  let token = inputController.token
  actionQueue.async {
    let started = Date()
    do {
      let result = try perform(op, params, input: inputController, token: token)
      try inputController.check(token)
      reply(id, ok: true, data: result, ms: Int(Date().timeIntervalSince(started) * 1000))
    } catch let error as ProviderError {
      reply(id, ok: false, error: error, ms: Int(Date().timeIntervalSince(started) * 1000))
    } catch {
      reply(
        id, ok: false, error: ProviderError("INTERNAL_ERROR", String(describing: error)),
        ms: Int(Date().timeIntervalSince(started) * 1000))
    }
  }
}
actionQueue.sync {}
