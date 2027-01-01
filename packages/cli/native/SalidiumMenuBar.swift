import AppKit
import CoreImage
import Foundation
import WebKit

private struct Configuration {
    let home: String
    let node: String
    let cli: String
    /// What the commands say when that Node.js is gone. The installation wrote it down for this menu.
    let nodeGone: String

    static func parse(_ arguments: [String]) -> Configuration? {
        var values: [String: String] = [:]
        var index = 1
        while index + 1 < arguments.count {
            let key = arguments[index]
            if key.hasPrefix("--") {
                values[key] = arguments[index + 1]
                index += 2
            } else {
                index += 1
            }
        }
        guard let home = values["--home"],
              let node = values["--node"],
              let cli = values["--cli"],
              let nodeGone = values["--node-gone"] else { return nil }
        return Configuration(home: home, node: node, cli: cli, nodeGone: nodeGone)
    }
}

private enum WindowTarget {
    case root
    case storage
    case operations

    var cliArguments: [String] {
        switch self {
        case .root:
            return ["open", "--no-resume"]
        case .storage:
            return ["open", "--storage", "--no-resume"]
        case .operations:
            return ["open", "--operations", "--no-resume"]
        }
    }
}

private struct DaemonEndpoint: Equatable {
    let port: Int
    let token: String

    func url(for target: WindowTarget) -> URL? {
        let fragment: String
        switch target {
        case .root:
            fragment = "token=\(token)"
        case .storage:
            fragment = "/storage&token=\(token)"
        case .operations:
            fragment = "/operations&token=\(token)"
        }
        return URL(string: "http://127.0.0.1:\(port)/#\(fragment)")
    }
}

private enum Health: String {
    case healthy
    case attention
    case critical
    case offline
}

/*
 * The one sentence the menu exists to say, and the single action that answers it.
 *
 * The daemon already writes this text. `alerts.ts` gives every condition a title and a detail
 * composed for a person ("Salidium is falling behind", "Nothing is lost while it waits"), and the
 * native notification sink delivers them verbatim. This menu used to read the same payload, keep
 * `alerts.active.count`, and render a number, so the product spoke plainly when it pushed and in
 * gauges when you pulled. These fields carry the sentences through instead.
 */
private struct Situation {
    var headline: String
    var detail: String?
    var tone: Health
    /// Whether Salidium has something to account for, as opposed to a state the user chose.
    var explain: Bool = false
}

private struct Provider {
    var name: String
    var detected: Bool
    var configuration: String
    var trust: String

    /*
     * The same set the daemon counts as a hook problem in `health.ts`, and for the same reasons.
     *
     * `not-configured` is deliberately absent even though it means no hooks: the interface offers
     * Disconnect, so a detected provider without them is usually a choice, and a menu that reports
     * a choice back as a fault is arguing with the reader. `detected` gates the whole thing,
     * because a provider that is not installed is not a problem to have; without that check a
     * machine with only one agent would have carried a permanent complaint about the other.
     */
    var problem: String? {
        guard detected else { return nil }
        if configuration == "invalid" { return "needs repair" }
        if trust == "untrusted" { return "needs approval" }
        if trust == "modified" { return "changed since approval" }
        return nil
    }
}

/*
 * The page of the window, on glass.
 *
 * The material lies behind the whole window and mixes with what is behind it. The page is
 * transparent and draws its own layers on top, so how dense they are stands in one place, in
 * `packages/ui/src/styles/tokens.css`. The page learns from two attributes of its root what it
 * cannot find out itself: `data-window` (it lies below the title bar, with the three buttons at its
 * left) and `data-glass` (something is behind it). A browser has neither, and draws solid layers.
 */
private final class GlassPage: NSView, WKScriptMessageHandler {
    let page: WKWebView
    private let material = NSVisualEffectView()
    private var isFull = false
    private var watching: [(NotificationCenter, NSObjectProtocol)] = []

    /*
     * Tells the window what the page looks like, and moves the window with its upper edge, where a
     * title bar would be. A press on anything that acts belongs to that.
     */
    private static let script = """
    (() => {
      const tell = (words) => window.webkit.messageHandlers.salidiumWindow.postMessage(words);
      const root = document.documentElement;
      const look = () => tell({ look: root.dataset.theme || '' });
      new MutationObserver(look).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
      look();
      const acts = 'a, button, input, select, textarea, summary, label, [role="menu"]';
      window.addEventListener('mousedown', (event) => {
        if (event.button !== 0 || event.clientY >= 52 || event.target.closest(acts)) return;
        event.preventDefault();
        tell({ press: event.detail });
      });
    })();
    """

    override init(frame: NSRect) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        page = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: configuration)
        super.init(frame: frame)

        material.frame = bounds
        material.autoresizingMask = [.width, .height]
        material.material = .underWindowBackground
        material.blendingMode = .behindWindow
        // It stays as it is when another window is in front, because the page does not change either.
        material.state = .active
        addSubview(material)

        page.autoresizingMask = [.width, .height]
        // WebKit has no public name for a page without a ground of its own.
        page.setValue(false, forKey: "drawsBackground")
        addSubview(page)

        // The controller holds its handler, so it gets one that does not hold this view in turn.
        configuration.userContentController.add(Listener(self), name: "salidiumWindow")
        tellPage()

        let workspace = NSWorkspace.shared.notificationCenter
        watch(workspace, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification) { [weak self] in
            self?.tellPage()
        }
    }

    required init?(coder: NSCoder) { nil }

    deinit { watching.forEach { center, one in center.removeObserver(one) } }

    /// The window gets out of the way of the page: no title, no line below it, no ground of its own.
    func dress(_ window: NSWindow) {
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isOpaque = false
        window.backgroundColor = .clear
        if #available(macOS 11.0, *) {
            window.toolbarStyle = .unified
            window.titlebarSeparatorStyle = .none
        }
        // An empty toolbar gives the window the round corners and the place of the three buttons.
        window.toolbar = NSToolbar()
        // In full screen the toolbar would lie over the page, and the three buttons are away.
        let center = NotificationCenter.default
        watch(center, NSWindow.willEnterFullScreenNotification, of: window) { [weak self, weak window] in
            window?.toolbar = nil
            self?.isFull = true
            self?.tellPage()
        }
        watch(center, NSWindow.willExitFullScreenNotification, of: window) { [weak self] in
            self?.isFull = false
            self?.tellPage()
        }
        // A toolbar that comes back earlier does not move the three buttons to their place.
        watch(center, NSWindow.didExitFullScreenNotification, of: window) { [weak window] in
            window?.toolbar = NSToolbar()
        }
    }

    private func watch(_ center: NotificationCenter, _ name: Notification.Name,
                       of object: Any? = nil, _ act: @escaping () -> Void) {
        let one = center.addObserver(forName: name, object: object, queue: .main) { _ in act() }
        watching.append((center, one))
    }

    /// Tells the page that is open, and every one that is loaded after it, on what it lies.
    private func tellPage() {
        let isSolid = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        let mark = """
        document.documentElement.toggleAttribute('data-window', \(!isFull));
        document.documentElement.toggleAttribute('data-glass', \(!isSolid));
        """
        let scripts = page.configuration.userContentController
        scripts.removeAllUserScripts()
        for source in [mark, Self.script] {
            scripts.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart,
                                               forMainFrameOnly: true))
        }
        page.evaluateJavaScript(mark, completionHandler: nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let words = message.body as? [String: Any] else { return }
        if let look = words["look"] as? String {
            // Only the glass follows the page. The page itself still follows the system.
            switch look {
            case "dark": material.appearance = NSAppearance(named: .darkAqua)
            case "light": material.appearance = NSAppearance(named: .aqua)
            default: material.appearance = nil
            }
        }
        guard let presses = words["press"] as? Int, let window = window else { return }
        if presses == 2 {
            // What two presses on a title bar do is a choice in System Settings.
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "Minimize": window.performMiniaturize(nil)
            case "None": break
            default: window.performZoom(nil)
            }
        } else if let event = NSApp.currentEvent,
                  event.type == .leftMouseDown || event.type == .leftMouseDragged {
            window.performDrag(with: event)
        }
    }

    private final class Listener: NSObject, WKScriptMessageHandler {
        private weak var view: GlassPage?
        init(_ view: GlassPage) { self.view = view }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            view?.userContentController(controller, didReceive: message)
        }
    }
}

/// Whether a command has ended for the reader, shared by the ways it can end.
private final class Ending {
    var reached = false
}

private struct Alert {
    var title: String
    var detail: String
    var severity: String
}

private struct Snapshot {
    var health: Health = .offline
    var pid: Int?
    var endpoint: DaemonEndpoint?
    var collectionPaused = false
    var collectionKnown = false
    var pauseExpiresAt: String?
    var queueFiles: Int?
    var queueBytes: Int?
    var storeBytes: Int?
    var warnAtBytes: Int?
    var storageBytesPerMinute: Double?
    var retention = "Unavailable"
    var alerts: [Alert] = []
    var providers: [Provider] = []
    /// Only set while a phase is actually running. A finished operation is a record, not a status.
    var maintenance: String?

    static let offline = Snapshot()
}

/*
 * The storage row, drawn rather than written.
 *
 * A number on its own ("On this Mac · 3.02 GB · kept forever") is a true fact nobody can act on:
 * it has no direction and no edge, so a store that quietly doubles reads the same as one that has
 * not moved. The bar gives it an edge and the subtitle gives it direction. The reference is the
 * configured warning size and it is labelled as one, because it is a threshold Salidium chose and
 * not a capacity the disk imposes; calling it a capacity would be a more comfortable shape and a
 * false one.
 */
private final class StorageView: NSView {
    private let heading = NSTextField(labelWithString: "")
    private let value = NSTextField(labelWithString: "")
    private let subtitle = NSTextField(labelWithString: "")
    private var fraction: Double = 0
    private var tone: NSColor = .systemGreen
    private var known = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        heading.font = .menuFont(ofSize: NSFont.systemFontSize)
        heading.textColor = .labelColor
        value.font = .monospacedDigitSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        value.textColor = .secondaryLabelColor
        value.alignment = .right
        subtitle.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        subtitle.textColor = .tertiaryLabelColor
        for label in [heading, value, subtitle] {
            label.translatesAutoresizingMaskIntoConstraints = false
            addSubview(label)
        }
        NSLayoutConstraint.activate([
            heading.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 21),
            heading.topAnchor.constraint(equalTo: topAnchor, constant: 4),
            value.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            value.firstBaselineAnchor.constraint(equalTo: heading.firstBaselineAnchor),
            value.leadingAnchor.constraint(greaterThanOrEqualTo: heading.trailingAnchor, constant: 8),
            subtitle.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 21),
            subtitle.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -14),
            subtitle.topAnchor.constraint(equalTo: heading.bottomAnchor, constant: 11),
        ])
    }

    required init?(coder: NSCoder) { return nil }

    override var intrinsicContentSize: NSSize { NSSize(width: 300, height: 50) }

    /// Takes finished strings: byte rendering lives beside the formatter it is pinned against.
    func apply(value valueText: String, subtitle subtitleText: String, fraction filled: Double?) {
        heading.stringValue = "On this Mac"
        value.stringValue = valueText
        subtitle.stringValue = subtitleText
        known = filled != nil
        fraction = filled ?? 0
        /*
         * Amber before the mark rather than at it. An indicator that only changes once the alert
         * has already fired tells you a thing you have just been told; the point of drawing this
         * is the part of the curve where there is still a choice.
         */
        tone = fraction >= 1 ? .systemRed : fraction >= 0.75 ? .systemOrange : .systemGreen
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let track = NSRect(x: 21, y: 20, width: bounds.width - 35, height: 4)
        let radius: CGFloat = 2
        NSColor.quaternaryLabelColor.setFill()
        NSBezierPath(roundedRect: track, xRadius: radius, yRadius: radius).fill()
        guard known, fraction > 0 else { return }
        var filled = track
        filled.size.width = max(track.width * CGFloat(fraction), radius * 2)
        tone.setFill()
        NSBezierPath(roundedRect: filled, xRadius: radius, yRadius: radius).fill()
    }
}

private final class AppDelegate: NSObject,
                                 NSApplicationDelegate,
                                 NSMenuDelegate,
                                 NSWindowDelegate,
                                 WKNavigationDelegate,
                                 WKUIDelegate {
    private let configuration: Configuration
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var snapshot = Snapshot.offline
    private var refreshInProgress = false
    private var timer: Timer?
    private var mainWindow: NSWindow?
    private var webView: WKWebView?
    private var nameWatch: NSKeyValueObservation?
    private var activeEndpoint: DaemonEndpoint?
    private var lastWindowTarget: WindowTarget = .root
    /*
     * What a command the reader started is doing, and the pulse that says it is still doing it.
     *
     * Choosing a menu item closes the menu, so every action was silent: "Store 412 Waiting Files
     * Now" runs the CLI for up to thirty seconds with nothing on screen to say so, and the only
     * evidence was the number eventually changing. The label answers what, on the next open. The
     * pulse answers whether it is still going, without one.
     */
    private var runningAction: String?
    /// Counts the commands with a label, so that an earlier one does not take the label of a later one.
    private var labelledCommands = 0
    private var pulseTimer: Timer?
    private var pulsePhase = 0
    /*
     * The last command that failed, kept after its alert is dismissed.
     *
     * An alert is a moment and a failure is a state. Pressing OK on "Salidium could not start" put
     * the menu back to "Not running" with nothing to say a start had just been refused, so the only
     * remaining evidence of it was that the reader remembered. It is cleared by the next attempt or
     * by the daemon turning up, both of which make it no longer true.
     */
    private var lastFailure: String?
    /*
     * The Node.js that every command here and every start needs was removed, as nvm does it.
     *
     * Looked at with every refresh and not only after a click: Salidium goes on until the next
     * login, and a person who reads it before then loses nothing.
     */
    private var nodeGone = false

    init(configuration: Configuration) {
        self.configuration = configuration
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        NSApp.applicationIconImage = Self.applicationIcon()
        configureApplicationMenu()
        menu.delegate = self
        statusItem.menu = menu
        rebuildMenu()
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            self?.refresh()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        pulseTimer?.invalidate()
        releaseWindow()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if let window = mainWindow {
            if window.isMiniaturized {
                window.deminiaturize(nil)
            }
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return true
        }
        if snapshot.pid != nil {
            openNativeWindow(target: lastWindowTarget)
        }
        return true
    }

    func menuWillOpen(_ menu: NSMenu) {
        refresh()
    }

    private func refresh() {
        guard !refreshInProgress else { return }
        refreshInProgress = true
        let configuration = self.configuration
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let next = Self.readSnapshot(configuration: configuration)
            let nodeGone = Self.nodeIsGone(configuration)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.snapshot = next
                if next.pid != nil || (self.nodeGone && !nodeGone) { self.lastFailure = nil }
                self.nodeGone = nodeGone
                if let nextEndpoint = next.endpoint,
                   let currentEndpoint = self.activeEndpoint,
                   nextEndpoint != currentEndpoint,
                   let webView = self.webView,
                   let url = nextEndpoint.url(for: self.lastWindowTarget) {
                    self.activeEndpoint = nextEndpoint
                    webView.load(URLRequest(url: url))
                }
                self.refreshInProgress = false
                self.rebuildMenu()
            }
        }
    }

    /// The question of `isGone` in `macosService.ts`. A path that cannot be looked at is not called gone.
    private static func nodeIsGone(_ configuration: Configuration) -> Bool {
        var info = stat()
        if stat(configuration.node, &info) == 0 { return (info.st_mode & S_IFMT) != S_IFREG }
        return errno == ENOENT || errno == ENOTDIR
    }

    private static func readEndpoint(configuration: Configuration) -> DaemonEndpoint? {
        let daemonPath = URL(fileURLWithPath: configuration.home)
            .appendingPathComponent("daemon.json")
        guard let daemonData = try? Data(contentsOf: daemonPath),
              let daemon = try? JSONSerialization.jsonObject(with: daemonData) as? [String: Any],
              let port = integer(daemon["port"]),
              let token = daemon["token"] as? String,
              !token.isEmpty,
              (1...65535).contains(port) else { return nil }
        return DaemonEndpoint(port: port, token: token)
    }

    private static func readSnapshot(configuration: Configuration) -> Snapshot {
        let daemonPath = URL(fileURLWithPath: configuration.home)
            .appendingPathComponent("daemon.json")
        guard let daemonData = try? Data(contentsOf: daemonPath),
              let daemon = try? JSONSerialization.jsonObject(with: daemonData) as? [String: Any],
              let port = integer(daemon["port"]),
              let token = daemon["token"] as? String,
              let recordedPID = integer(daemon["pid"]),
              (1...65535).contains(port) else { return .offline }

        guard let url = URL(string: "http://127.0.0.1:\(port)/api/operations") else {
            return .offline
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let semaphore = DispatchSemaphore(value: 0)
        var responseData: Data?
        var responseStatus: Int?
        let task = URLSession.shared.dataTask(with: request) { data, response, _ in
            responseData = data
            responseStatus = (response as? HTTPURLResponse)?.statusCode
            semaphore.signal()
        }
        task.resume()
        guard semaphore.wait(timeout: .now() + 2.5) == .success,
              responseStatus == 200,
              let data = responseData,
              let overview = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let health = overview["health"] as? [String: Any],
              let daemonHealth = health["daemon"] as? [String: Any],
              integer(daemonHealth["pid"]) == recordedPID else {
            task.cancel()
            return .offline
        }

        var snapshot = Snapshot()
        snapshot.health = Health(rawValue: health["overall"] as? String ?? "") ?? .attention
        snapshot.pid = integer(daemonHealth["pid"])
        snapshot.endpoint = DaemonEndpoint(port: port, token: token)
        if let collection = health["collection"] as? [String: Any],
           let state = collection["state"] as? String {
            snapshot.collectionKnown = true
            snapshot.collectionPaused = state != "active"
            snapshot.pauseExpiresAt = collection["pauseExpiresAt"] as? String
        }
        if let queue = health["queue"] as? [String: Any] {
            snapshot.queueFiles = integer(queue["files"])
            snapshot.queueBytes = integer(queue["bytes"])
        }
        if let store = health["store"] as? [String: Any] {
            snapshot.storeBytes = integer(store["totalBytes"])
            if let value = store["retention"] {
                snapshot.retention = retentionLabel(value)
            }
        }
        /*
         * The warning size is policy rather than measurement, so it comes from the config half of
         * the payload. Without it the bar has no edge to draw and the row falls back to a number.
         */
        if let config = overview["config"] as? [String: Any],
           let values = config["values"] as? [String: Any],
           let alerts = values["alerts"] as? [String: Any],
           let databaseSize = alerts["databaseSizeBytes"] as? [String: Any] {
            snapshot.warnAtBytes = integer(databaseSize["value"])
        }
        if let estimates = health["estimates"] as? [String: Any],
           let growth = estimates["storageGrowth"] as? [String: Any],
           let value = growth["value"] as? NSNumber,
           // The first minutes read what was there before, and that is no day's pace.
           let window = growth["sampleWindowSeconds"] as? NSNumber, window.doubleValue >= 55 * 60 {
            snapshot.storageBytesPerMinute = value.doubleValue
        }
        if let alerts = overview["alerts"] as? [String: Any],
           let active = alerts["active"] as? [[String: Any]] {
            snapshot.alerts = active.compactMap { entry in
                guard let title = entry["title"] as? String else { return nil }
                return Alert(title: title,
                             detail: entry["detail"] as? String ?? "",
                             severity: entry["severity"] as? String ?? "warning")
            }
        }
        if let hooks = health["hooks"] as? [[String: Any]] {
            snapshot.providers = hooks.compactMap { entry in
                guard let name = entry["name"] as? String else { return nil }
                return Provider(name: name,
                                detected: entry["detected"] as? Bool ?? false,
                                configuration: entry["configuration"] as? String ?? "unknown",
                                trust: entry["trust"] as? String ?? "not-applicable")
            }
        }
        /*
         * `maintenance.json` is written on every phase and deliberately never deleted, because it
         * is the only durable evidence of an interrupted one. That makes it a record, and reading
         * a record as a status left a finished operation pinned in this menu for days. Only a
         * phase still in flight is news.
         */
        if let maintenance = health["maintenance"] as? [String: Any],
           let phase = maintenance["phase"] as? String,
           !["completed", "idle"].contains(phase) {
            let message = maintenance["message"] as? String
            snapshot.maintenance = message?.isEmpty == false
                ? "\(titleCase(phase)) · \(shortLabel(message!))"
                : titleCase(phase)
        }
        return snapshot
    }

    private static func integer(_ value: Any?) -> Int? {
        if value is NSNull { return nil }
        return (value as? NSNumber)?.intValue
    }

    private static func retentionLabel(_ value: Any) -> String {
        if let text = value as? String { return text == "forever" ? "kept forever" : text }
        if let days = integer(value) { return "kept \(days) days" }
        return "retention unavailable"
    }

    private static func titleCase(_ value: String) -> String {
        value.replacingOccurrences(of: "-", with: " ")
            .split(separator: " ")
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }
            .joined(separator: " ")
    }

    /*
     * Cut at a word, never through one. Cutting on a character count alone produced
     * "…100 more files are w…" in the menu, which reads as a rendering fault rather than an
     * abbreviation. The full text is one click away in the interface either way.
     */
    private static func shortLabel(_ value: String) -> String {
        let limit = 88
        guard value.count > limit else { return value }
        let clipped = value.prefix(limit - 1)
        guard let lastSpace = clipped.lastIndex(of: " ") else {
            return String(clipped) + "…"
        }
        return clipped[..<lastSpace].trimmingCharacters(in: .punctuationCharacters) + "…"
    }

    /*
     * A reason in as many rows as it needs, and every sentence on a row of its own.
     *
     * A refused start used to be cut to one row. The end of such a reason is where it says what to
     * do, so the cut took the only part a reader needs.
     */
    private static func rows(_ value: String) -> [String] {
        let limit = 88
        let most = 6
        var rows: [String] = []
        for sentence in value.replacingOccurrences(of: ". ", with: ".\n").split(separator: "\n") {
            var row = ""
            for word in sentence.split(separator: " ") {
                if !row.isEmpty && row.count + 1 + word.count > limit {
                    rows.append(row)
                    row = ""
                }
                row += row.isEmpty ? String(word) : " \(word)"
            }
            if !row.isEmpty { rows.append(row) }
        }
        guard rows.count > most else { return rows }
        return rows.prefix(most - 1) + [rows[most - 1] + "…"]
    }

    /*
     * The first sentence of an alert detail, because the daemon writes these as a claim followed
     * by its consequence and the claim is what a menu has room for.
     */
    private static func leadSentence(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let stop = trimmed.firstIndex(of: ".") else { return shortLabel(trimmed) }
        return shortLabel(String(trimmed[...stop]))
    }

    /// Renders an ISO instant the way a person would say it, for the one place a time is shown.
    private static func whenLabel(_ iso: String) -> String? {
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = parser.date(from: iso) ?? {
            let plain = ISO8601DateFormatter()
            plain.formatOptions = [.withInternetDateTime]
            return plain.date(from: iso)
        }()
        guard let date = date else { return nil }
        let formatter = DateFormatter()
        formatter.doesRelativeDateFormatting = true
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }

    /*
     * Which single fact the menu leads with.
     *
     * Ordered by what stops the product working, not by internal severity. A provider that is not
     * connected outranks a queue that is behind, because a backlog still ends up recorded and an
     * unconfigured hook never arrives at all. Recording is last: when everything is fine there is
     * exactly one line and nothing to read.
     */
    /*
     * What the reader just asked for outranks what was true before they asked, and it is the only
     * line about to change on its own, so while a command runs it is the line worth having.
     *
     * Only the words though. The icon keeps its resting shape, because "working" is a passing
     * condition and the badge vocabulary is for standing ones: sprouting a warning dot for the
     * duration of a drain the reader asked for would be reporting their own click back to them as
     * a problem. The pulse carries it instead, which is why the two are separated here.
     */
    private func situation() -> Situation {
        if let action = runningAction {
            return Situation(headline: "\(action)…", detail: nil, tone: restingSituation().tone)
        }
        return restingSituation()
    }

    private func restingSituation() -> Situation {
        /*
         * The second line has to earn itself. "Not running" already says nothing is being stored,
         * so restating that as "agent work is not being recorded" spent a row saying the same
         * thing twice, and it was not even true: the relay stays installed, so a hook that fires
         * while the daemon is down publishes a spool file instead of posting, and the next start
         * drains it. What a reader wants to know here is whether they have lost anything.
         */
        if snapshot.pid == nil {
            // The refusal outranks the reassurance: a reader who just tried to start it is not
            // asking what happens to new work, they are asking why nothing happened.
            let refusal = nodeGone ? configuration.nodeGone : lastFailure
            return Situation(
                headline: "Not running",
                detail: refusal ?? "New work waits to be stored until you start it.",
                tone: refusal == nil ? .offline : .critical,
                explain: refusal != nil)
        }
        if let critical = snapshot.alerts.first(where: { $0.severity == "critical" }) {
            return Situation(headline: critical.title, detail: Self.leadSentence(critical.detail),
                             tone: .critical, explain: true)
        }
        /*
         * Named by what is actually wrong, in the words the interface already uses for the same
         * states: a provider whose hooks are malformed is not "not connected", and one whose hooks
         * changed since Codex approved them is connected and refusing to run. "Incomplete" rather
         * than "not recorded" because transcript tailing carries on either way, so the sessions
         * still arrive; what they lose is the hook-only signal, which is what a gap means here.
         */
        let broken = snapshot.providers.compactMap { provider in
            provider.problem.map { (name: provider.name, reason: $0) }
        }
        if let first = broken.first {
            return Situation(
                headline: broken.count == 1
                    ? "\(first.name) \(first.reason)"
                    : "\(broken.count) providers need attention",
                detail: "Reports for \(broken.count == 1 ? "it" : "them") will be incomplete.",
                tone: .critical,
                explain: true)
        }
        /*
         * Below what makes a report incomplete now, because Salidium still records. Above a pause,
         * because Resume needs the same Node.js.
         */
        if nodeGone {
            return Situation(headline: "Always-on mode needs a repair",
                             detail: configuration.nodeGone,
                             tone: .attention)
        }
        /*
         * A pause the user asked for is not something to explain back to them, so it keeps the
         * plain action label even though it is not the healthy state.
         */
        if snapshot.collectionPaused {
            let when = snapshot.pauseExpiresAt.flatMap(Self.whenLabel)
            return Situation(headline: "Paused",
                             detail: when.map { "Recording resumes \($0)." }
                                 ?? "Recording stays off until you resume it.",
                             tone: .attention)
        }
        if let alert = snapshot.alerts.first {
            return Situation(headline: alert.title, detail: Self.leadSentence(alert.detail),
                             tone: .attention, explain: true)
        }
        if !snapshot.collectionKnown {
            return Situation(headline: "Collection state unavailable", detail: nil,
                             tone: .attention, explain: true)
        }
        if let total = snapshot.storeBytes {
            return Situation(headline: "Recording · \(Self.byteLabel(total)) of session history",
                             detail: nil, tone: .healthy)
        }
        return Situation(headline: "Recording your agent work", detail: nil, tone: .healthy)
    }

    private func rebuildMenu() {
        menu.removeAllItems()
        let situation = situation()
        configureStatusIcon(situation: situation)

        // No em dash in anything the product says. `printedVoice.test.ts` reads this file for them.
        /*
         * No name row. This menu opens from the Salidium mark and from nothing else, so a line
         * saying "Salidium" spent the most prominent row in it on a fact the reader established by
         * clicking. Time Machine and Dropbox both open straight into their status for the same
         * reason. The status sentence takes the emphasis it was using.
         */
        addLabel(situation.headline, emphasized: true)
        for row in Self.rows(situation.detail ?? "") { addLabel(row, secondary: true) }
        if runningAction == nil, let maintenance = snapshot.maintenance {
            addLabel("Maintenance · \(maintenance)")
        }

        menu.addItem(.separator())
        if snapshot.pid == nil {
            /*
             * `salidium open` starts the daemon on its way to the browser, so offering both was
             * offering the same outcome twice. Starting is the whole of what this state needs.
             */
            addAction("Start Salidium", #selector(startSalidium), key: "o")
        } else {
            addAction(situation.explain ? "See What Happened" : "Open Salidium",
                      #selector(openSalidium), key: "o")
            addAction("Open in Browser", #selector(openInBrowser), key: "b")
            addAction("Pair Companion Display (iPad)...", #selector(pairCompanionDisplay))
            if snapshot.collectionPaused {
                addAction("Resume Recording", #selector(resumeCollection))
            } else {
                addAction("Pause Recording", #selector(pauseCollection))
            }
            /*
             * Draining is part of collection: `drainSpool` returns immediately while paused, and
             * an empty queue is the steady state rather than a stage work passes through. The
             * action appears only when there is something for it to do.
             */
            if runningAction == nil, !snapshot.collectionPaused,
               let files = snapshot.queueFiles, files > 0 {
                addAction("Store \(files) Waiting \(files == 1 ? "File" : "Files") Now",
                          #selector(drainQueue))
            }
        }

        /*
         * Nothing was measured while the daemon is down, and a row that says "Unavailable" twice
         * is worse than no row: it spends space to report the absence the line above already gave.
         */
        if snapshot.pid != nil {
            menu.addItem(.separator())
            addStorage()
            addAction("Storage…", #selector(openStorage))
            menu.addItem(.separator())
            addAction("Local Operations…", #selector(openOperations))
            addAction("Stop Salidium", #selector(stopSalidium))
        }

        /*
         * Its own group because it is a different kind of off. Stopping is undone by the item
         * directly above it; this one removes the menu and needs a terminal to come back.
         */
        menu.addItem(.separator())
        addAction("Turn Off Always-On Mode…", #selector(turnOffAlwaysOn))
    }

    private func addStorage() {
        let mark = snapshot.warnAtBytes ?? 0
        var value = "Unavailable"
        var fraction: Double?
        var parts: [String] = [snapshot.retention]
        if let total = snapshot.storeBytes {
            value = mark > 0
                ? "\(Self.byteLabel(total)) of \(Self.byteLabel(mark))"
                : Self.byteLabel(total)
            if mark > 0 {
                fraction = min(Double(total) / Double(mark), 1)
                parts.append("warns at \(Self.byteLabel(mark))")
            }
        }
        /*
         * "At this rate" is the honest form. The rate is sampled over an hour, and an hour of
         * heavy agent use does not continue overnight, so the projection is a shape and not a date.
         */
        if let rate = snapshot.storageBytesPerMinute, rate > 0 {
            parts.append("about \(Self.byteLabel(Int(rate * 60 * 24))) a day at this rate")
        }
        let subtitle = parts.joined(separator: " · ")

        let view = StorageView(frame: NSRect(x: 0, y: 0, width: 300, height: 50))
        view.apply(value: value, subtitle: subtitle, fraction: fraction)
        view.setAccessibilityLabel("On this Mac, \(value). \(subtitle).")
        let item = NSMenuItem()
        item.view = view
        item.isEnabled = false
        menu.addItem(item)
    }

    /*
     * The mark, drawn as a template image so the system owns its appearance.
     *
     * This was `checkmark.circle.fill` with `isTemplate = false` and an explicit tint, which is
     * two problems at once. A green checkmark is the most generic glyph in the menu bar and says
     * nothing about which app it belongs to, and turning off template mode opts the glyph out of
     * the light, dark and selected rendering the system would otherwise do for it. The HIG asks
     * for black and clear shapes for exactly that reason.
     *
     * Status rides along as a badge, and every state differs in shape as well as colour: a bare
     * mark, a pause glyph, a dot, a dimmed mark. Colour confirms the state and never carries it
     * alone. The geometry is the canonical Parted Damascus Arch from `assets/brand/salidium-mark.svg`
     * on its 100 x 100 viewBox; the packaged helper is a single compiled file with no bundle to hold
     * an asset, so the paths live here.
     */
    private static func markPath() -> NSBezierPath {
        let path = NSBezierPath()

        // Left pier and pointed arch half (100 x 100 viewBox, y increases downward)
        path.move(to: NSPoint(x: 16.5, y: 87.5))
        path.line(to: NSPoint(x: 16.5, y: 46.81))
        path.appendArc(withCenter: NSPoint(x: 39.0, y: 46.81),
                       radius: 22.5, startAngle: 180.0, endAngle: 232.04, clockwise: false)
        path.line(to: NSPoint(x: 47.7, y: 11.49))
        path.line(to: NSPoint(x: 47.7, y: 33.68))
        path.line(to: NSPoint(x: 35.92, y: 42.87))
        path.appendArc(withCenter: NSPoint(x: 39.0, y: 46.81),
                       radius: 5.0, startAngle: 232.04, endAngle: 180.0, clockwise: true)
        path.line(to: NSPoint(x: 34.0, y: 87.5))
        path.curve(to: NSPoint(x: 32.0, y: 89.5),
                   controlPoint1: NSPoint(x: 34.0, y: 88.833), controlPoint2: NSPoint(x: 33.333, y: 89.5))
        path.line(to: NSPoint(x: 18.5, y: 89.5))
        path.curve(to: NSPoint(x: 16.5, y: 87.5),
                   controlPoint1: NSPoint(x: 17.167, y: 89.5), controlPoint2: NSPoint(x: 16.5, y: 88.833))
        path.close()

        // Right pier and pointed arch half
        path.move(to: NSPoint(x: 83.5, y: 87.5))
        path.line(to: NSPoint(x: 83.5, y: 46.81))
        path.appendArc(withCenter: NSPoint(x: 61.0, y: 46.81),
                       radius: 22.5, startAngle: 360.0, endAngle: 307.96, clockwise: true)
        path.line(to: NSPoint(x: 52.3, y: 11.49))
        path.line(to: NSPoint(x: 52.3, y: 33.68))
        path.line(to: NSPoint(x: 64.08, y: 42.87))
        path.appendArc(withCenter: NSPoint(x: 61.0, y: 46.81),
                       radius: 5.0, startAngle: 307.96, endAngle: 360.0, clockwise: false)
        path.line(to: NSPoint(x: 66.0, y: 87.5))
        path.curve(to: NSPoint(x: 68.0, y: 89.5),
                   controlPoint1: NSPoint(x: 66.0, y: 88.833), controlPoint2: NSPoint(x: 66.667, y: 89.5))
        path.line(to: NSPoint(x: 81.5, y: 89.5))
        path.curve(to: NSPoint(x: 83.5, y: 87.5),
                   controlPoint1: NSPoint(x: 82.833, y: 89.5), controlPoint2: NSPoint(x: 83.5, y: 88.833))
        path.close()

        return path
    }

    /*
     * The five states differ in shape, not colour, and that is forced rather than chosen: the
     * system paints a template image in one colour of its own choosing, so an amber badge and a
     * red one would arrive identical. It is also what the HIG asks for anyway, since colour alone
     * is not allowed to carry meaning. Shape does the work and the menu carries the words.
     */
    private enum IconState {
        case recording
        case paused
        /// Recording, but Salidium has something to report.
        case attention
        /// Reachable and not recording, which a slash says the way a dot cannot.
        case notRecording
        case notRunning
    }

    private static func statusImage(for state: IconState) -> NSImage {
        let markHeight: CGFloat = 17
        let scale = markHeight / 100
        let markWidth = 100 * scale
        let badge: CGFloat = (state == .paused || state == .attention) ? 7 : 0
        let size = NSSize(width: markWidth + badge * 0.45, height: markHeight + badge * 0.3)

        let mark = NSImage(size: size, flipped: true) { _ in
            let transform = NSAffineTransform()
            transform.scaleX(by: scale, yBy: scale)
            transform.concat()
            NSColor.black.withAlphaComponent(state == .notRunning ? 0.4 : 1).setFill()
            markPath().fill()
            return true
        }

        if state == .recording || state == .notRunning {
            mark.isTemplate = true
            return mark
        }

        /*
         * Badges and the slash are punched out of the glyph before they are drawn, so the shape
         * stays legible over a busy menu bar instead of merging into the mark behind it.
         * Everything stays black and clear, which is what lets the whole image be a template.
         */
        let drawn = NSImage(size: size, flipped: false) { rect in
            mark.draw(in: NSRect(x: 0, y: rect.height - markHeight,
                                 width: markWidth, height: markHeight))
            NSColor.black.setFill()
            NSColor.black.setStroke()

            if state == .notRecording {
                let slash = NSBezierPath()
                slash.move(to: NSPoint(x: 1.5, y: 1.5))
                slash.line(to: NSPoint(x: markWidth - 1.5, y: rect.height - 1.5))
                slash.lineCapStyle = .round
                NSGraphicsContext.current?.compositingOperation = .clear
                slash.lineWidth = 4.4
                slash.stroke()
                NSGraphicsContext.current?.compositingOperation = .sourceOver
                slash.lineWidth = 2.0
                slash.stroke()
                return true
            }

            let centre = NSPoint(x: rect.width - badge / 2, y: rect.height - badge / 2)
            NSGraphicsContext.current?.compositingOperation = .clear
            NSBezierPath(ovalIn: NSRect(x: centre.x - badge / 2 - 1.4, y: centre.y - badge / 2 - 1.4,
                                        width: badge + 2.8, height: badge + 2.8)).fill()
            NSGraphicsContext.current?.compositingOperation = .sourceOver
            if state == .paused {
                // Two bars read as paused at any size, where a second dot would read as noise.
                let barWidth = badge * 0.26
                let barHeight = badge * 0.82
                NSRect(x: centre.x - badge * 0.36, y: centre.y - barHeight / 2,
                       width: barWidth, height: barHeight).fill()
                NSRect(x: centre.x + badge * 0.1, y: centre.y - barHeight / 2,
                       width: barWidth, height: barHeight).fill()
            } else {
                NSBezierPath(ovalIn: NSRect(x: centre.x - badge / 2, y: centre.y - badge / 2,
                                            width: badge, height: badge)).fill()
            }
            return true
        }
        drawn.isTemplate = true
        return drawn
    }

    /*
     * A slow fade of the mark itself while a command runs, and nothing else.
     *
     * Not a spinner: a spinner in the menu bar is a second glyph competing with the one that says
     * which app this is, and it would be on screen for a thirty second drain. Fading the mark that
     * is already there says "working" using the space it already occupies, and it is the same
     * device Time Machine uses for the same reason.
     *
     * Reduce Motion turns it off rather than substituting something: the label on the next open is
     * the substance and it is still there. Motion is the convenience, so it is the part that goes.
     */
    private func startPulse() {
        guard pulseTimer == nil,
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        pulsePhase = 0
        pulseTimer = Timer.scheduledTimer(withTimeInterval: 0.28, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            self.pulsePhase = (self.pulsePhase + 1) % 4
            self.applyIconAlpha()
        }
    }

    private func stopPulse() {
        pulseTimer?.invalidate()
        pulseTimer = nil
        pulsePhase = 0
        applyIconAlpha()
    }

    private func applyIconAlpha() {
        // A triangle wave, so the fade reads as breathing rather than as a blink.
        let steps: [CGFloat] = [1.0, 0.72, 0.45, 0.72]
        statusItem.button?.alphaValue = pulseTimer == nil ? 1.0 : steps[pulsePhase]
    }

    private func configureStatusIcon(situation: Situation) {
        let state: IconState
        let described: String
        switch situation.tone {
        case .offline:
            state = .notRunning
            described = "Salidium, not running"
        case .critical:
            state = .notRecording
            described = "Salidium, not recording"
        case .attention:
            state = snapshot.collectionPaused ? .paused : .attention
            described = snapshot.collectionPaused
                ? "Salidium, paused" : "Salidium, needs attention"
        case .healthy:
            state = .recording
            described = "Salidium, recording"
        }
        let image = Self.statusImage(for: state)
        image.accessibilityDescription = described
        statusItem.button?.image = image
        statusItem.button?.contentTintColor = nil
        statusItem.button?.toolTip = "\(described). \(situation.headline)."
        statusItem.button?.setAccessibilityLabel(described)
    }

    /*
     * The same rendering as `formatBytes` in `@salidium/core`, which the app and the CLI use.
     *
     * Decimal, matching Finder, but not `ByteCountFormatter`: its adaptive mode renders one byte as
     * "0 KB" and 999999 as "1 MB", and the same function formats rates where that loses the value.
     * `byteLabelVectors` in that module pins the cases, and `macosService.test.ts` checks them
     * against this function, because Swift cannot import it.
     */
    private static func byteLabel(_ bytes: Int) -> String {
        let value = Double(bytes)
        if bytes < 1000 { return "\(bytes) B" }
        if bytes < 1000 * 1000 { return String(format: "%.1f KB", value / 1000) }
        if bytes < 1000 * 1000 * 1000 { return String(format: "%.1f MB", value / (1000 * 1000)) }
        return String(format: "%.2f GB", value / (1000 * 1000 * 1000))
    }

    private func addLabel(_ title: String, emphasized: Bool = false, secondary: Bool = false) {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        if emphasized {
            item.attributedTitle = NSAttributedString(
                string: title,
                attributes: [.font: NSFont.systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)]
            )
        } else if secondary {
            item.attributedTitle = NSAttributedString(
                string: title,
                attributes: [
                    .font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize),
                    .foregroundColor: NSColor.secondaryLabelColor,
                ]
            )
        }
        menu.addItem(item)
    }

    private func addAction(_ title: String, _ action: Selector, key: String = "") {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        item.isEnabled = true
        menu.addItem(item)
    }

    /// `limit` is for a command whose wait has an end of its own: past it, something hangs.
    private func runCLI(_ arguments: [String],
                        label: String? = nil,
                        failed: String? = nil,
                        limit: TimeInterval? = nil,
                        refreshAfter: Bool = true) {
        let attempt = "Salidium could not \(failed ?? "complete that command")"
        let words = arguments.filter { $0 != "--quiet" }.joined(separator: " ")
        let byHand = "Run `npx salidium \(words)` in a terminal to see why."
        lastFailure = nil
        if let label = label {
            labelledCommands += 1
            runningAction = label
            startPulse()
            rebuildMenu()
        }
        let command = labelledCommands
        /*
         * Every end of a command comes through here, on the main thread, and only the first counts.
         *
         * A command that could not even be started had no end at all: the menu said "Starting…" and
         * pulsed until the next login. The menu is rebuilt before the alert, which waits for a click.
         */
        let ending = Ending()
        let end: (String?) -> Void = { [weak self] reason in
            guard let self = self, !ending.reached else { return }
            ending.reached = true
            if label != nil && self.labelledCommands == command {
                self.runningAction = nil
                self.stopPulse()
            }
            if let reason = reason {
                self.lastFailure = reason
                self.rebuildMenu()
                self.showError(attempt, detail: reason)
            }
            if refreshAfter {
                self.refresh()
            }
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: configuration.node)
        process.arguments = [configuration.cli] + arguments
        var environment = ProcessInfo.processInfo.environment
        environment["HOME"] = FileManager.default.homeDirectoryForCurrentUser.path
        environment["SALIDIUM_HOME"] = configuration.home
        process.environment = environment
        process.standardOutput = FileHandle.nullDevice
        let errorPipe = Pipe()
        process.standardError = errorPipe
        let errorHandle = errorPipe.fileHandleForReading
        let errorLock = NSLock()
        let errorGroup = DispatchGroup()
        var errorData = Data()
        var errorDone = false
        errorGroup.enter()
        let finishErrorReader: () -> Void = {
            if !errorDone {
                errorDone = true
                errorHandle.readabilityHandler = nil
                errorGroup.leave()
            }
        }
        errorHandle.readabilityHandler = { handle in
            errorLock.lock()
            defer { errorLock.unlock() }
            if errorDone {
                handle.readabilityHandler = nil
                return
            }
            let chunk = handle.availableData
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                finishErrorReader()
                return
            }
            errorData.append(chunk)
        }
        process.terminationHandler = { finished in
            finished.terminationHandler = nil
            errorLock.lock()
            let shouldDrain = !errorDone
            if shouldDrain {
                errorDone = true
                errorHandle.readabilityHandler = nil
            }
            errorLock.unlock()
            if shouldDrain {
                let tail = errorHandle.readDataToEndOfFile()
                errorLock.lock()
                if !tail.isEmpty { errorData.append(tail) }
                errorLock.unlock()
                errorGroup.leave()
            }
            errorGroup.wait()
            errorLock.lock()
            let collected = errorData
            errorLock.unlock()
            let detail = String(data: collected, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let status = finished.terminationStatus
            let reason = detail.isEmpty
                ? "The command exited with status \(status). \(byHand)"
                : detail
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                end(status == 0 ? nil : reason)
            }
        }
        do {
            try process.run()
        } catch {
            process.terminationHandler = nil
            errorLock.lock()
            finishErrorReader()
            errorLock.unlock()
            nodeGone = Self.nodeIsGone(configuration)
            end(nodeGone
                ? configuration.nodeGone
                : "macOS could not run \(configuration.node): \(error.localizedDescription) `npx salidium service install` sets always-on mode up again.")
            return
        }
        if let limit = limit {
            DispatchQueue.main.asyncAfter(deadline: .now() + limit) {
                guard !ending.reached else { return }
                process.terminate()
                end("It did not come up within \(Int(limit)) seconds. \(byHand)")
            }
        }
    }

    /// A program without a bundle has no icon of its own in a dialog. macOS draws a folder there.
    private static func alert() -> NSAlert {
        let alert = NSAlert()
        alert.icon = applicationIcon()
        return alert
    }

    /*
     * Names the thing that failed, says why in the daemon's own words, and offers the log rather
     * than printing a path into the body. The old text was "Salidium could not complete that
     * command" over a sentence ending in an absolute path inside a state directory, which told a
     * reader neither what they had asked for nor what to do next.
     */
    private func showError(_ message: String, detail: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = Self.alert()
        alert.alertStyle = .warning
        alert.messageText = message
        alert.informativeText = detail
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Show Log")
        if alert.runModal() == .alertSecondButtonReturn { revealLog() }
    }

    /// The startup log when there is one, because a refused start is what writes it, else the daemon log.
    private func revealLog() {
        let home = URL(fileURLWithPath: configuration.home, isDirectory: true)
        for name in ["daemon-startup.log", "daemon.log"] {
            let candidate = home.appendingPathComponent(name)
            if FileManager.default.fileExists(atPath: candidate.path) {
                NSWorkspace.shared.activateFileViewerSelecting([candidate])
                return
            }
        }
        NSWorkspace.shared.open(home)
    }

    /*
     * Drawn from the same mark geometry so the Dock and Cmd+Tab switcher have a proper app icon
     * while the window is open, even though the helper compiles to a single binary without a
     * `.app` bundle on disk.
     */
    private static func applicationIcon() -> NSImage {
        let size = NSSize(width: 256, height: 256)
        return NSImage(size: size, flipped: true) { rect in
            let inset = rect.insetBy(dx: 20, dy: 20)
            let card = NSBezierPath(roundedRect: inset, xRadius: 48, yRadius: 48)
            NSColor(calibratedRed: 0.09, green: 0.10, blue: 0.12, alpha: 1.0).setFill()
            card.fill()
            NSColor.white.withAlphaComponent(0.14).setStroke()
            card.lineWidth = 2
            card.stroke()

            let scale: CGFloat = 1.48
            let markWidth = 100 * scale
            let markHeight = 100 * scale
            let offsetX = (rect.width - markWidth) / 2
            let offsetY = (rect.height - markHeight) / 2
            let transform = NSAffineTransform()
            transform.translateX(by: offsetX, yBy: offsetY)
            transform.scaleX(by: scale, yBy: scale)
            transform.concat()
            NSColor.white.setFill()
            markPath().fill()
            return true
        }
    }

    /*
     * Without a main menu bar, a bundle-less binary switched to `.regular` activation policy will
     * not route standard Edit and Window shortcuts (`Cmd+C`, `Cmd+V`, `Cmd+A`, `Cmd+Z`, `Cmd+W`,
     * `Cmd+R`) into `WKWebView`. `Cmd+Q` closes the window and returns the helper to `.accessory`
     * mode rather than terminating the process, so closing the window from the keyboard never kills
     * the menu-bar item.
     */
    private func configureApplicationMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Salidium")
        let openItem = NSMenuItem(title: "Open Salidium", action: #selector(openSalidium), keyEquivalent: "1")
        openItem.target = self
        appMenu.addItem(openItem)
        let browserItem = NSMenuItem(title: "Open in Browser", action: #selector(openInBrowser), keyEquivalent: "B")
        browserItem.target = self
        appMenu.addItem(browserItem)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Salidium", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = NSMenuItem(title: "Hide Others",
                                    action: #selector(NSApplication.hideOtherApplications(_:)),
                                    keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthers)
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let closeAppWindow = NSMenuItem(title: "Close Salidium Window",
                                        action: #selector(closeSalidiumWindow),
                                        keyEquivalent: "q")
        closeAppWindow.target = self
        appMenu.addItem(closeAppWindow)
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        let reloadItem = NSMenuItem(title: "Reload Page", action: #selector(reloadWebView), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(.separator())
        let windowBrowserItem = NSMenuItem(title: "Open in Browser", action: #selector(openInBrowser), keyEquivalent: "b")
        windowBrowserItem.target = self
        windowMenu.addItem(windowBrowserItem)
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = mainMenu
    }

    /*
     * Opens the native macOS window backed by `WKWebView` and switches activation policy to
     * `.regular` so Salidium participates in `Cmd+Tab` and the Dock while its window is on screen.
     * Falls back to the CLI browser launch if `daemon.json` cannot be read.
     */
    private func openNativeWindow(target: WindowTarget) {
        lastWindowTarget = target
        guard let endpoint = Self.readEndpoint(configuration: configuration) ?? snapshot.endpoint,
              let url = endpoint.url(for: target) else {
            runCLI(target.cliArguments)
            return
        }

        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        NSApp.applicationIconImage = Self.applicationIcon()

        if let existingWindow = mainWindow, let existingWebView = webView {
            activeEndpoint = endpoint
            existingWebView.load(URLRequest(url: url))
            if existingWindow.isMiniaturized {
                existingWindow.deminiaturize(nil)
            }
            existingWindow.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            rebuildMenu()
            return
        }

        // A window that is made larger than the screen comes back from full screen that large.
        let room = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1280, height: 820)
        let defaultFrame = NSRect(x: 0, y: 0, width: min(1280, room.width), height: min(820, room.height))
        let glass = GlassPage(frame: defaultFrame)
        let createdWebView = glass.page
        createdWebView.navigationDelegate = self
        createdWebView.uiDelegate = self
        createdWebView.allowsBackForwardNavigationGestures = true

        let styleMask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable,
                                             .fullSizeContentView]
        let createdWindow = NSWindow(contentRect: defaultFrame,
                                     styleMask: styleMask,
                                     backing: .buffered,
                                     defer: false)
        createdWindow.title = "Salidium"
        createdWindow.minSize = NSSize(width: 760, height: 520)
        // `isReleasedWhenClosed` must be false when ARC holds a strong reference to `NSWindow`.
        createdWindow.isReleasedWhenClosed = false
        createdWindow.collectionBehavior = [.fullScreenPrimary]
        if !createdWindow.setFrameUsingName("SalidiumMainWindow") {
            createdWindow.center()
        }
        createdWindow.setFrameAutosaveName("SalidiumMainWindow")
        createdWindow.delegate = self
        createdWindow.contentView = glass
        glass.dress(createdWindow)

        mainWindow = createdWindow
        webView = createdWebView
        // The page takes the name of each session that it shows, without being loaded again. The
        // window shows no title, but Mission Control, the Window menu and VoiceOver say it.
        nameWatch = createdWebView.observe(\.title, options: [.new]) { [weak createdWindow] page, _ in
            let name = page.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            createdWindow?.title = name.isEmpty ? "Salidium" : name
        }
        activeEndpoint = endpoint

        createdWebView.load(URLRequest(url: url))
        createdWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        rebuildMenu()
    }

    /*
     * Tears down the `WKWebView` when the window closes so WebKit's helper processes exit and its
     * memory is returned to the system, then restores `.accessory` activation policy so Salidium
     * leaves `Cmd+Tab` and the Dock until the window is opened again.
     */
    private func releaseWindow() {
        nameWatch = nil
        if let activeWebView = webView {
            activeWebView.stopLoading()
            activeWebView.navigationDelegate = nil
            activeWebView.uiDelegate = nil
            activeWebView.loadHTMLString("", baseURL: nil)
            activeWebView.removeFromSuperview()
        }
        webView = nil
        activeEndpoint = nil
        if let activeWindow = mainWindow {
            activeWindow.delegate = nil
            activeWindow.contentView = nil
            activeWindow.orderOut(nil)
        }
        mainWindow = nil
        if NSApp.activationPolicy() != .accessory {
            NSApp.setActivationPolicy(.accessory)
        }
        rebuildMenu()
    }

    func windowWillClose(_ notification: Notification) {
        releaseWindow()
    }

    @objc private func closeSalidiumWindow() {
        if let window = mainWindow {
            window.performClose(nil)
        } else if NSApp.activationPolicy() != .accessory {
            NSApp.setActivationPolicy(.accessory)
        }
    }

    @objc private func reloadWebView() {
        webView?.reload()
    }

    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            let host = url.host?.lowercased() ?? ""
            if host == "127.0.0.1" || host == "localhost" {
                decisionHandler(.allow)
            } else {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
            }
            return
        }
        decisionHandler(.allow)
    }

    /*
     * `--no-resume` because this menu only offers actions after a live health response, so the
     * dead-daemon case implicit resume exists to recover from cannot apply here, and because
     * `runCLI` sends stdout to the null device, so a resume would happen with nothing to show it.
     * Opening the interface is not a request to start recording again.
     */
    @objc private func openSalidium() { openNativeWindow(target: .root) }
    @objc private func openStorage() { openNativeWindow(target: .storage) }
    @objc private func openOperations() { openNativeWindow(target: .operations) }
    @objc private func openInBrowser() { runCLI(WindowTarget.root.cliArguments) }
    @objc private func startSalidium() { runCLI(["start"], label: "Starting", failed: "start", limit: 90) }
    @objc private func pauseCollection() { runCLI(["pause", "--quiet"], label: "Pausing", failed: "pause recording") }
    @objc private func resumeCollection() { runCLI(["resume", "--quiet"], label: "Resuming", failed: "resume recording") }
    @objc private func drainQueue() { runCLI(["maintenance", "drain", "--quiet"], label: "Storing waiting work", failed: "store the waiting work") }
    @objc private func stopSalidium() {
        releaseWindow()
        runCLI(["stop", "--quiet"], label: "Stopping", failed: "stop")
    }

    /// The command's JSON, also when it refused: a refusal says why in its `message`.
    private func runCliCaptureJson(
        _ arguments: [String],
        timeout: TimeInterval = 30,
        completion: @escaping ([String: Any]?) -> Void
    ) {
        let nodePath = configuration.node
        let cliPath = configuration.cli
        let homePath = configuration.home
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: nodePath)
            process.arguments = [cliPath] + arguments
            var environment = ProcessInfo.processInfo.environment
            environment["HOME"] = FileManager.default.homeDirectoryForCurrentUser.path
            environment["SALIDIUM_HOME"] = homePath
            process.environment = environment
            let outPipe = Pipe()
            let errPipe = Pipe()
            process.standardOutput = outPipe
            process.standardError = errPipe
            let outHandle = outPipe.fileHandleForReading
            let errHandle = errPipe.fileHandleForReading
            let dataLock = NSLock()
            let outGroup = DispatchGroup()
            var outData = Data()
            var outDone = false
            var errDone = false
            var finishedOnce = false
            outGroup.enter()
            let finishOutReader: () -> Void = {
                if !outDone {
                    outDone = true
                    outHandle.readabilityHandler = nil
                    outGroup.leave()
                }
            }
            let finishErrReader: () -> Void = {
                if !errDone {
                    errDone = true
                    errHandle.readabilityHandler = nil
                }
            }
            let finish: ([String: Any]?) -> Void = { result in
                dataLock.lock()
                if finishedOnce {
                    dataLock.unlock()
                    return
                }
                finishedOnce = true
                finishOutReader()
                finishErrReader()
                dataLock.unlock()
                DispatchQueue.main.async {
                    completion(result)
                }
            }
            outHandle.readabilityHandler = { handle in
                dataLock.lock()
                defer { dataLock.unlock() }
                if outDone {
                    handle.readabilityHandler = nil
                    return
                }
                let chunk = handle.availableData
                if chunk.isEmpty {
                    handle.readabilityHandler = nil
                    finishOutReader()
                    return
                }
                outData.append(chunk)
            }
            errHandle.readabilityHandler = { handle in
                dataLock.lock()
                defer { dataLock.unlock() }
                if errDone {
                    handle.readabilityHandler = nil
                    return
                }
                let chunk = handle.availableData
                if chunk.isEmpty {
                    handle.readabilityHandler = nil
                    finishErrReader()
                    return
                }
            }
            let workItem = DispatchWorkItem {
                if process.isRunning { process.terminate() }
                finish(nil)
            }
            process.terminationHandler = { finished in
                finished.terminationHandler = nil
                workItem.cancel()
                dataLock.lock()
                let shouldDrain = !outDone
                if shouldDrain {
                    outDone = true
                    outHandle.readabilityHandler = nil
                }
                finishErrReader()
                dataLock.unlock()
                if shouldDrain {
                    let tail = outHandle.readDataToEndOfFile()
                    dataLock.lock()
                    if !tail.isEmpty { outData.append(tail) }
                    dataLock.unlock()
                    outGroup.leave()
                }
                outGroup.wait()
                dataLock.lock()
                let collected = outData
                dataLock.unlock()
                let parsed = (try? JSONSerialization.jsonObject(with: collected)) as? [String: Any]
                finish(parsed)
            }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(
                deadline: .now() + timeout,
                execute: workItem
            )
            do {
                try process.run()
            } catch {
                workItem.cancel()
                process.terminationHandler = nil
                finish(nil)
            }
        }
    }

    private static func makeQrImage(for urlString: String, dimension: CGFloat = 220) -> NSImage? {
        guard let data = urlString.data(using: .utf8),
              let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(data, forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let outputImage = filter.outputImage else { return nil }
        let extent = outputImage.extent.integral
        guard extent.width > 0, extent.height > 0 else { return nil }
        let scaleX = dimension / extent.width
        let scaleY = dimension / extent.height
        let scaled = outputImage.transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
        let rep = NSCIImageRep(ciImage: scaled)
        let rawImage = NSImage(size: NSSize(width: dimension, height: dimension))
        rawImage.addRepresentation(rep)
        return NSImage(size: NSSize(width: dimension, height: dimension), flipped: false) { rect in
            NSColor.white.setFill()
            rect.fill()
            NSGraphicsContext.current?.imageInterpolation = .none
            rawImage.draw(in: rect.insetBy(dx: 8, dy: 8))
            return true
        }
    }

    private func confirmOpeningToNetwork(_ refusal: [String: Any]) -> Bool {
        let host = refusal["host"] as? String ?? "this Mac"
        let port = refusal["port"] as? Int ?? 0
        let encrypted = refusal["encrypted"] as? Bool ?? false
        NSApp.activate(ignoringOtherApps: true)
        let alert = Self.alert()
        alert.alertStyle = .warning
        alert.messageText = "Open Salidium to other devices on your network?"
        alert.informativeText = "Salidium will listen on \(host), port \(port). "
            + (encrypted
                ? "The connection is encrypted with your certificate. "
                : "The connection is not encrypted: anyone who can watch this network can read what the paired device shows, your prompts and replies included, and can copy its key. ")
            + "A paired device can read every session and change nothing. It stays open until you run “npx salidium companion disable”."
        alert.addButton(withTitle: "Open and Pair")
        alert.addButton(withTitle: "Cancel")
        return alert.runModal() == .alertFirstButtonReturn
    }

    @objc func pairCompanionDisplay() {
        runCliCaptureJson(["companion", "pair", "--json"]) { [weak self] payload in
            guard let self = self else { return }
            let confirmOpeningToNetwork: ([String: Any]) -> Bool = { [weak self] refusal in
                self?.confirmOpeningToNetwork(refusal) ?? false
            }
            if let refusal = payload, refusal["error"] as? String == "confirmation-required" {
                guard confirmOpeningToNetwork(refusal) else { return }
                self.runCliCaptureJson(["companion", "pair", "--yes", "--json"]) { [weak self] confirmed in
                    self?.presentPairedCompanion(confirmed)
                }
                return
            }
            if payload?["error"] as? String == "key-confirmation-required" {
                // It opens nothing more, and the person asked for the key by choosing this item.
                self.runCliCaptureJson(["companion", "pair", "--yes", "--json"]) { [weak self] confirmed in
                    self?.presentPairedCompanion(confirmed)
                }
                return
            }
            self.presentPairedCompanion(payload)
        }
    }

    private func presentPairedCompanion(_ payload: [String: Any]?) {
        guard let resolvedUrl = payload?["url"] as? String, !resolvedUrl.isEmpty else {
            showError("Salidium could not pair a device",
                      detail: payload?["message"] as? String
                          ?? (Self.nodeIsGone(configuration)
                              ? configuration.nodeGone
                              : "Start Salidium first, then try pairing again."))
            return
        }
        let encrypted = payload?["encrypted"] as? Bool ?? false

        NSApp.activate(ignoringOtherApps: true)
        let alert = Self.alert()
        alert.alertStyle = .informational
        alert.messageText = "Pair Companion Display (iPad)"
        alert.informativeText = "Scan with the iPad Camera app to read your sessions there."
            + (encrypted ? "" : " The connection is not encrypted.")
            + " To close it again, run “npx salidium companion disable”."
        alert.addButton(withTitle: "Copy Pairing URL")
        alert.addButton(withTitle: "Done")

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 320, height: 266))
        if let qrImage = Self.makeQrImage(for: resolvedUrl, dimension: 220) {
            let imageView = NSImageView(frame: NSRect(x: 50, y: 40, width: 220, height: 220))
            imageView.image = qrImage
            imageView.imageScaling = .scaleProportionallyUpOrDown
            container.addSubview(imageView)
        }
        let urlField = NSTextField(labelWithString: resolvedUrl)
        urlField.frame = NSRect(x: 0, y: 4, width: 320, height: 28)
        urlField.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        urlField.textColor = .secondaryLabelColor
        urlField.alignment = .center
        urlField.lineBreakMode = .byTruncatingMiddle
        urlField.isSelectable = true
        container.addSubview(urlField)
        alert.accessoryView = container

        if alert.runModal() == .alertFirstButtonReturn {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(resolvedUrl, forType: .string)
        }
    }

    @objc private func turnOffAlwaysOn() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = Self.alert()
        alert.alertStyle = .warning
        alert.messageText = "Turn off Salidium always-on mode?"
        alert.informativeText = "This stops Salidium and removes its menu-bar control until you run “npx salidium service enable”. Your reports and settings stay on this Mac."
        alert.addButton(withTitle: "Turn Off")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        releaseWindow()
        runCLI(
            ["service", "disable"],
            label: "Turning off always-on mode",
            failed: "turn off always-on mode",
            limit: 30,
            refreshAfter: false
        )
    }
}

guard let configuration = Configuration.parse(CommandLine.arguments) else {
    FileHandle.standardError.write(Data("usage: salidium-menubar --home PATH --node PATH --cli PATH --node-gone TEXT\n".utf8))
    exit(2)
}

let application = NSApplication.shared
private let delegate = AppDelegate(configuration: configuration)
application.delegate = delegate
application.run()
