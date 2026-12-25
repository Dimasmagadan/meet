import Cocoa

// Single hover-revealed panel anchored at the physical notch. See
// specs/SPEC_NOTCH_TRANSCRIPT_PANEL_2026-08-03.md (base) and
// specs/SPEC_NOTCH_TABS_2026-08-12.md (Ask AI mode). Note mode adds a
// multi-line composer under the still-live transcript. The window's collapsed
// frame *is* the notch rect (a physical cutout, so a window there is
// invisible by definition) — hovering it grows the same window downward.
final class NotchPanelController: NSObject, NSMenuDelegate {
    static let maxLines = 4
    static let placeholder = "Ждём данные…"

    // Fits the five-button row: 5 × 80pt + four 8pt gaps + a right and a left
    // margin (see buttonFrame(for:slot:)).
    private static let panelWidth: CGFloat = 490
    private static let expandedHeight: CGFloat = 160
    // ~60 reading columns at 14pt, not a measured character count.
    private static let bigWidth: CGFloat = 620
    private static let bigHeightFraction: CGFloat = 0.5
    private static let buttonSize = NSSize(width: 80, height: 20)
    private static let hideDelay: TimeInterval = 0.35
    private static let pollInterval: TimeInterval = 1.0
    // Effectively the whole transcript. The panel updates by appending only the new
    // tail (see updateTranscript), which needs a stable window start — a small cap
    // slides the window on every entry and visibly shifts the text being read.
    // tail-4 stays the pure-function default (see selfCheckTailExtraction).
    private static let scrollbackLines = 4000
    // No public API exposes the physical notch's corner radius; 12pt matches it visually
    // on 14"/16" MacBook Pro (M1 Pro+).
    private static let notchCornerRadius: CGFloat = 12
    // Above .statusBar (25): every full-screen window (Brave/Chrome/Electron call apps,
    // Zed, …) gets an AppKit-owned, alpha-0 menu-bar reveal window at level 26 spanning
    // the whole menu-bar strip — notch included. At .statusBar the panel sat *under* it
    // on those Spaces, so the transparent window swallowed mouseEntered and hover silently
    // did nothing there while working on regular Spaces.
    private static let fullScreenRevealLevel = 26
    static let panelLevel = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 3)

    // Ask AI mode (SPEC_NOTCH_TABS_2026-08-12).
    private static let askRowHeight: CGFloat = 32
    private static let askFieldHeight: CGFloat = 24
    private static let askSubmitWidth: CGFloat = 80
    private static let askPlaceholder = "Спросите что-нибудь о встрече…"
    private static let askWaiting = "Ждём ответ…"

    // Note composer, stacked bottom-up as button row, editor, hint caption
    // (noteComposerFrames). noteBottomInset is what it reserves under the
    // transcript scroll view in .note mode.
    private static let noteMargin: CGFloat = 10
    private static let noteButtonHeight: CGFloat = 24
    private static let noteSaveWidth: CGFloat = 96
    private static let noteCancelWidth: CGFloat = 84
    private static let noteEditorHeight: CGFloat = 72
    private static let noteCaptionHeight: CGFloat = 15
    private static let noteBottomInset: CGFloat = 6 + noteButtonHeight + 6 + noteEditorHeight + 4 + noteCaptionHeight + 6
    private static let notePlaceholder = "О чём заметка?"

    enum Mode {
        case transcript
        case askAI
        case note
    }

    private var panel: NSPanel?
    private var scrollView: NSScrollView?
    private var textView: NSTextView?
    private var expandButton: NSButton?
    private var modeButton: NSButton?
    private var askField: NSTextField?
    private var askSubmitButton: NSButton?
    private var copyButton: NSButton?
    private var autoScrollButton: NSButton?
    private var noteButton: NSButton?
    private var noteScrollView: NSScrollView?
    private var noteEditor: NoteTextView?
    private var noteCaption: NSTextField?
    private var noteSaveButton: NSButton?
    private var noteCancelButton: NSButton?
    private var collapsedFrame: NSRect = .zero
    private var expandedFrame: NSRect = .zero
    private var bigFrame: NSRect = .zero
    private var isBigExpanded = false
    private var notchHeight: CGFloat = 0
    private var pollTimer: Timer?
    private var hideWorkItem: DispatchWorkItem?
    private var armed = false
    private var autoScrollEnabled = false
    private var lastDisplayedText: String?
    private var contextMenuOpen = false
    private var flashWorkItem: DispatchWorkItem?

    private var mode: Mode = .transcript
    private var pendingAskId: String?
    private var askInFlight = false
    private var lastAnswer: String?
    private var askTicks = 0
    // Wall clock of the "Заметка" click while the composer is open — the
    // note is anchored to it, not to the (possibly minutes later) save.
    private var noteCreatedAt: Date?

    // Wired by AppDelegate — calls RecordingController.ask(question:), which spawns
    // `meet ask` synchronously. The panel itself stays a lock-file/marker reader.
    var onAsk: ((String) -> Bool)?
    // Wired by AppDelegate — calls RecordingController.note(text:createdAt:),
    // which drops a marker for the live Recorder to write into notes.md.
    var onNote: ((String, Date) -> Bool)?

    override init() {
        super.init()
        // Auto-start can fire while the notch screen is unavailable (lid closed with an
        // external display, screen asleep, remote session) — arm() no-ops in that case and
        // setArmed() never retries on its own. Re-resolving on screen changes catches the
        // notch display coming back (lid opened, external monitor unplugged) mid-recording.
        NotificationCenter.default.addObserver(
            self, selector: #selector(screenParametersChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil
        )
        // Swiping between full-screen Spaces doesn't reconfigure displays, so
        // didChangeScreenParametersNotification never fires — the panel's
        // canJoinAllSpaces/fullScreenAuxiliary collectionBehavior can still leave it
        // un-ordered on the newly active Space until something re-orders it. isVisible
        // stays true throughout (it tracks "ordered in", not per-Space occlusion), so
        // setArmed's self-heal never catches this. Re-asserting orderFrontRegardless()
        // on every Space switch keeps hover working right after a swipe.
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(activeSpaceChanged),
            name: NSWorkspace.activeSpaceDidChangeNotification, object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        NSWorkspace.shared.notificationCenter.removeObserver(self)
    }

    @objc private func screenParametersChanged() {
        guard armed else { return }
        arm()
    }

    @objc private func activeSpaceChanged() {
        guard armed else { return }
        panel?.orderFrontRegardless()
    }

    func setArmed(_ shouldArm: Bool) {
        let wasArmed = armed
        armed = shouldArm
        guard shouldArm else {
            disarm()
            return
        }
        // A note left open when the previous recording stopped (see disarm)
        // must not carry into the next one — and a still-visible panel would
        // skip arm() below, so reset it by hand before the new session.
        if !wasArmed, mode == .note {
            setMode(.transcript, animated: false)
            panel?.orderOut(nil)
        }
        // arm() can silently no-op if the notch screen doesn't resolve at this exact
        // instant (display reconfiguring, Space switch, brief WindowServer hiccup) —
        // armed alone can't tell a real success from that no-op, so check the panel's
        // actual on-screen state instead. RecordingController's 1s status tick re-fires
        // setArmed(true) continuously while recording/paused, so retrying here whenever
        // the panel isn't actually visible self-heals within ~1s instead of depending
        // solely on didChangeScreenParametersNotification firing again.
        guard panel?.isVisible != true else { return }
        arm()
    }

    // MARK: - Arm / disarm

    private func arm() {
        guard let screen = Self.notchScreen(), let notch = Self.notchRect(on: screen) else { return }

        notchHeight = notch.height
        // Collapsed frame must not exceed the notch's own bounds — anything wider peeks
        // out past the physical cutout as a visible black bar. No extra hover margin.
        collapsedFrame = notch
        expandedFrame = NSRect(
            x: notch.midX - Self.panelWidth / 2,
            y: notch.maxY - Self.expandedHeight,
            width: Self.panelWidth,
            height: Self.expandedHeight
        )
        let bigHeight = screen.frame.height * Self.bigHeightFraction
        bigFrame = NSRect(
            x: notch.midX - Self.bigWidth / 2,
            y: notch.maxY - bigHeight,
            width: Self.bigWidth,
            height: bigHeight
        )

        if panel == nil {
            setUpPanel()
        }
        panel?.setFrame(collapsedFrame, display: true)
        panel?.orderFrontRegardless()
    }

    // Manual recovery for a hover zone that went dead (menu item "Reset Notch Panel"):
    // throws the window away and builds a fresh one, rather than re-ordering the old one.
    func reinitialize() {
        guard armed else { return }
        stopPolling()
        hideWorkItem?.cancel()
        flashWorkItem?.cancel()
        panel?.orderOut(nil)
        panel?.close()
        panel = nil
        scrollView = nil
        textView = nil
        expandButton = nil
        modeButton = nil
        copyButton = nil
        autoScrollButton = nil
        askField = nil
        askSubmitButton = nil
        noteButton = nil
        noteScrollView = nil
        noteEditor = nil
        noteCaption = nil
        noteSaveButton = nil
        noteCancelButton = nil
        noteCreatedAt = nil
        isBigExpanded = false
        lastDisplayedText = nil
        contextMenuOpen = false
        mode = .transcript
        arm()
    }

    private func disarm() {
        stopPolling()
        hideWorkItem?.cancel()
        flashWorkItem?.cancel()
        askInFlight = false
        pendingAskId = nil
        lastAnswer = nil
        askTicks = 0
        lastDisplayedText = nil
        contextMenuOpen = false
        // A note still being typed when the recording stopped is all the user
        // has of it (an auto-stop mid-thought): leave the composer up instead
        // of wiping it with the rest of the mode state. The caption says it
        // can no longer be saved; «Отмена» closes it, and the next recording
        // resets it in setArmed.
        if mode == .note, !isNoteEmpty {
            noteSaveButton?.isEnabled = false
            noteCaption?.textColor = NSColor.systemRed
            noteCaption?.stringValue = "Запись остановлена — заметку уже не сохранить. Скопируйте текст вручную; «Отмена» закроет панель."
            return
        }
        setMode(.transcript, animated: false)
        panel?.orderOut(nil)
    }

    private func setUpPanel() {
        // KeyPanel (not NSPanel): a borderless window returns canBecomeKey == false by
        // default, so an NSTextField can never take keyboard input. The subclass flips
        // that, and panel.makeKey() is called when entering Ask AI mode. .nonactivatingPanel
        // still keeps the app itself from activating (same reason FirstMouseButton exists).
        let panel = KeyPanel(contentRect: collapsedFrame, styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.level = Self.panelLevel
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary]
        panel.isOpaque = false
        // .clear, not .black: the window's own background fills the full square frame
        // regardless of the content layer's rounded-corner clip below, so a black window
        // bg would paint solid black right through the "rounded off" corners, masking
        // the rounding entirely. Only the content layer should paint black.
        panel.backgroundColor = .clear
        panel.hasShadow = false
        // Content is always painted black (line below), independent of system light/dark
        // mode — force dark appearance so button/text labels render light-on-dark instead
        // of inheriting the system's light-mode dark label color onto a black background.
        panel.appearance = NSAppearance(named: .darkAqua)

        let initialSize = NSSize(width: Self.panelWidth, height: Self.expandedHeight)

        // Text starts below the physical notch cutout, not at the window's top edge —
        // the window itself still spans the full notch-to-expandedHeight rect (matches
        // notch black so the collapsed->expanded grow reads as one shape).
        let scrollFrame = Self.scrollFrame(for: initialSize, notchHeight: notchHeight)

        let scrollView = NSScrollView(frame: scrollFrame)
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder

        let textView = CopyTextView(frame: NSRect(origin: .zero, size: scrollView.contentSize))
        textView.string = Self.placeholder
        textView.font = .systemFont(ofSize: 14)
        textView.textColor = .white
        // Each entry line is one paragraph — paragraphSpacing is the gap between
        // utterances; line height inside a wrapped entry stays untouched.
        let paragraphStyle = NSMutableParagraphStyle()
        paragraphStyle.paragraphSpacing = 6
        textView.defaultParagraphStyle = paragraphStyle
        textView.drawsBackground = false
        textView.isEditable = false
        textView.isSelectable = true
        textView.textContainerInset = .zero
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.containerSize = NSSize(width: scrollView.contentSize.width, height: .greatestFiniteMagnitude)

        scrollView.documentView = textView
        // Weak self + textView re-read at call time: the closure is stored on the text
        // view itself, so capturing it here strongly would retain-cycle.
        textView.onContextMenu = { [weak self] event in
            guard let self, let textView = self.textView else { return nil }
            return self.buildCopyMenu(for: event, in: textView)
        }

        let expandButton = FirstMouseButton(title: "Раскрыть", target: self, action: #selector(toggleBigExpand))
        expandButton.bezelStyle = .inline
        expandButton.font = .systemFont(ofSize: 11)
        expandButton.frame = Self.buttonFrame(for: initialSize, notchHeight: notchHeight, slot: 0)

        // Mode toggle: "Ask AI" ↔ "Транскрипт" — sits left of "Раскрыть" (slot 1).
        let modeButton = FirstMouseButton(title: "Ask AI", target: self, action: #selector(toggleMode))
        modeButton.bezelStyle = .inline
        modeButton.font = .systemFont(ofSize: 11)
        modeButton.frame = Self.buttonFrame(for: initialSize, notchHeight: notchHeight, slot: 1)

        // Ask input row — visible only in Ask AI mode.
        let askRow = Self.askRowFrame(for: initialSize)
        let askField = NSTextField(frame: askRow.field)
        askField.placeholderString = "Вопрос"
        askField.font = .systemFont(ofSize: 13)
        askField.bezelStyle = .roundedBezel
        askField.focusRingType = .none
        askField.appearance = NSAppearance(named: .vibrantDark)
        askField.target = self
        askField.action = #selector(submitAsk)
        askField.isHidden = true

        let askSubmitButton = FirstMouseButton(title: "Спросить", target: self, action: #selector(submitAsk))
        askSubmitButton.bezelStyle = .inline
        askSubmitButton.font = .systemFont(ofSize: 11)
        askSubmitButton.frame = askRow.button
        askSubmitButton.isHidden = true

        let autoScrollButton = FirstMouseButton(title: "Автоскролл", target: self, action: #selector(toggleAutoScroll))
        autoScrollButton.bezelStyle = .inline
        autoScrollButton.font = .systemFont(ofSize: 11)
        autoScrollButton.frame = Self.buttonFrame(for: initialSize, notchHeight: notchHeight, slot: 2)

        let copyButton = FirstMouseButton(title: "Копировать", target: self, action: #selector(copyAll))
        copyButton.bezelStyle = .inline
        copyButton.font = .systemFont(ofSize: 11)
        copyButton.frame = Self.buttonFrame(for: initialSize, notchHeight: notchHeight, slot: 3)

        let noteButton = FirstMouseButton(title: "Заметка", target: self, action: #selector(beginNote))
        noteButton.bezelStyle = .inline
        noteButton.font = .systemFont(ofSize: 11)
        noteButton.frame = Self.buttonFrame(for: initialSize, notchHeight: notchHeight, slot: 4)
        noteButton.toolTip = "Заметка во время звонка — попадёт в notes.md с временем нажатия"

        // Note composer — visible only in note mode.
        let composer = Self.noteComposerFrames(for: initialSize)
        let noteViews = Self.makeNoteComposer()
        noteViews.caption.frame = composer.caption
        noteViews.scroll.frame = composer.editor
        noteViews.save.frame = composer.save
        noteViews.cancel.frame = composer.cancel
        let noteCaption = noteViews.caption
        let noteScrollView = noteViews.scroll
        let noteEditor = noteViews.editor
        let noteSaveButton = noteViews.save
        let noteCancelButton = noteViews.cancel
        noteSaveButton.target = self
        noteSaveButton.action = #selector(saveNote)
        noteCancelButton.target = self
        noteCancelButton.action = #selector(cancelNote)
        // Weak self for the same reason as onContextMenu: the closures live on the view.
        noteEditor.onSubmit = { [weak self] in self?.saveNote() }
        noteEditor.onCancel = { [weak self] in self?.cancelNote() }

        let content = TrackingView(frame: collapsedFrame)
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor.black.cgColor
        // TrackingView is non-flipped (origin at bottom-left), so "bottom" corners are the minY ones.
        content.layer?.cornerRadius = Self.notchCornerRadius
        content.layer?.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        content.layer?.masksToBounds = true
        content.addSubview(scrollView)
        content.addSubview(expandButton)
        content.addSubview(modeButton)
        content.addSubview(autoScrollButton)
        content.addSubview(copyButton)
        content.addSubview(noteButton)
        content.addSubview(askField)
        content.addSubview(askSubmitButton)
        content.addSubview(noteCaption)
        content.addSubview(noteScrollView)
        content.addSubview(noteSaveButton)
        content.addSubview(noteCancelButton)
        content.onHoverChange = { [weak self] hovering in self?.handleHover(hovering) }

        panel.contentView = content
        self.panel = panel
        self.scrollView = scrollView
        self.textView = textView
        self.expandButton = expandButton
        self.modeButton = modeButton
        self.autoScrollButton = autoScrollButton
        self.copyButton = copyButton
        self.noteButton = noteButton
        self.askField = askField
        self.askSubmitButton = askSubmitButton
        self.noteScrollView = noteScrollView
        self.noteEditor = noteEditor
        self.noteCaption = noteCaption
        self.noteSaveButton = noteSaveButton
        self.noteCancelButton = noteCancelButton
    }

    // MARK: - Hover

    private func handleHover(_ hovering: Bool) {
        hideWorkItem?.cancel()
        if hovering {
            startPolling()
            animate(to: currentTargetFrame())
        } else {
            // Hover-hide suppression (§2.3): skip scheduling the hide when Ask AI mode
            // is active AND (the field is non-empty OR a question is in flight). An empty
            // field with nothing pending still auto-hides, so the panel never dead-ends.
            if shouldSuppressHide { return }
            let workItem = DispatchWorkItem { [weak self] in self?.collapse() }
            hideWorkItem = workItem
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.hideDelay, execute: workItem)
        }
    }

    private var shouldSuppressHide: Bool {
        // A context menu or a text selection outlives the cursor: collapsing now
        // would destroy the thing the user is copying from.
        if contextMenuOpen { return true }
        if let selected = textView?.selectedRange(), selected.length > 0 { return true }
        switch mode {
        case .transcript:
            return false
        case .askAI:
            if askInFlight { return true }
            if let field = askField, !field.stringValue.trimmingCharacters(in: .whitespaces).isEmpty { return true }
            return false
        case .note:
            // Same rule as Ask AI, for a typed draft: an empty composer still
            // auto-hides so the panel never dead-ends.
            return !isNoteEmpty
        }
    }

    private var isNoteEmpty: Bool {
        (noteEditor?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func currentTargetFrame() -> NSRect {
        if mode == .askAI || mode == .note { return bigFrame }
        return isBigExpanded ? bigFrame : expandedFrame
    }

    private func collapse() {
        // §2.3: resets the mode to Транскрипт but keeps pendingAskId and the last answer.
        // Re-entering Ask AI shows the last answer, or resumes polling if the question is
        // still outstanding.
        stopPolling()
        setMode(.transcript, animated: false)
        isBigExpanded = false
        expandButton?.title = "Раскрыть"
        textView?.setSelectedRange(NSRange(location: 0, length: 0))
        animate(to: collapsedFrame)
    }

    // Toggles the reading-size panel (50% screen height) on and off; resets to the
    // small hover size whenever the panel fully collapses (see collapse()).
    @objc private func toggleBigExpand() {
        guard mode == .transcript else { return }
        hideWorkItem?.cancel()
        isBigExpanded.toggle()
        expandButton?.title = isBigExpanded ? "Свернуть" : "Раскрыть"
        animate(to: currentTargetFrame())
    }

    // MARK: - Mode switching (SPEC_NOTCH_TABS_2026-08-12)

    @objc private func toggleMode() {
        hideWorkItem?.cancel()
        switch mode {
        case .transcript:
            setMode(.askAI)
        case .askAI:
            setMode(.transcript)
        case .note:
            // The toggle is hidden in note mode; Save/Cancel are the way out.
            break
        }
    }

    private func setMode(_ newMode: Mode, animated: Bool = true) {
        mode = newMode
        switch newMode {
        case .transcript:
            modeButton?.title = "Ask AI"
            expandButton?.isHidden = false
            noteButton?.isHidden = false
            askField?.isHidden = true
            askSubmitButton?.isHidden = true
            hideNoteComposer()
            // Release key focus so keystrokes return to the app underneath (Zoom, Meet,
            // terminal). The panel stays non-activating throughout.
            if let keyPanel = panel as? KeyPanel {
                keyPanel.allowsKey = false
                keyPanel.resignKey()
            }
            if animated { animate(to: currentTargetFrame()) }
            updateTranscript()

        case .askAI:
            modeButton?.title = "Транскрипт"
            expandButton?.isHidden = true
            noteButton?.isHidden = true
            askField?.isHidden = false
            askSubmitButton?.isHidden = false
            hideNoteComposer()
            // The answer replaces the transcript in the shared text view — drop the
            // tracked text so the next transcript tick re-renders from scratch.
            lastDisplayedText = nil
            // Force bigFrame — the 160pt hover height can't hold a field, an answer,
            // and two button rows.
            if animated { animate(to: bigFrame) }
            // Flip allowsKey before makeKey so the dynamic canBecomeKey returns true.
            (panel as? KeyPanel)?.allowsKey = true
            panel?.makeKey()

            if askInFlight {
                // Question still outstanding (e.g. re-entered after away-and-back) — resume polling.
                textView?.string = Self.askWaiting
                askField?.isEnabled = false
                askSubmitButton?.isEnabled = false
            } else {
                askField?.isEnabled = true
                askSubmitButton?.isEnabled = true
                askField?.stringValue = ""
                textView?.string = lastAnswer ?? Self.askPlaceholder
                panel?.makeFirstResponder(askField)
            }

        case .note:
            // One composer at a time: Ask AI and Раскрыть stand aside, while
            // the transcript keeps streaming above the note being typed.
            expandButton?.isHidden = true
            modeButton?.isHidden = true
            noteButton?.isHidden = true
            askField?.isHidden = true
            askSubmitButton?.isHidden = true
            noteScrollView?.isHidden = false
            noteCaption?.isHidden = false
            noteSaveButton?.isHidden = false
            noteCancelButton?.isHidden = false
            noteSaveButton?.isEnabled = true
            noteCaption?.textColor = .secondaryLabelColor
            noteCaption?.stringValue = Self.noteHint(for: noteCreatedAt ?? Date())
            if animated { animate(to: bigFrame) }
            // Same key-panel dance as Ask AI: typing needs first-responder focus,
            // which a borderless panel only grants while allowsKey is true.
            (panel as? KeyPanel)?.allowsKey = true
            panel?.makeKey()
            panel?.makeFirstResponder(noteEditor)
        }
    }

    private func hideNoteComposer() {
        noteScrollView?.isHidden = true
        noteCaption?.isHidden = true
        noteSaveButton?.isHidden = true
        noteCancelButton?.isHidden = true
        noteEditor?.string = ""
        noteCreatedAt = nil
    }

    // MARK: - Note composer

    @objc private func beginNote() {
        guard armed, mode == .transcript else { return }
        hideWorkItem?.cancel()
        noteCreatedAt = Date()
        setMode(.note)
    }

    @objc private func saveNote() {
        guard mode == .note, armed else { return }
        let text = (noteEditor?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        // Nothing typed: leaving is the same as cancelling.
        guard !text.isEmpty else {
            cancelNote()
            return
        }
        // onNote only drops a marker next to session.json; the live Recorder
        // writes notes.md on its next status tick. Save stays enabled: a failed
        // write can simply be retried, and the draft is left untouched.
        guard onNote?(text, noteCreatedAt ?? Date()) == true else {
            noteCaption?.textColor = NSColor.systemRed
            noteCaption?.stringValue = "Не удалось сохранить. Нажмите «Сохранить» ещё раз или скопируйте текст вручную."
            return
        }
        setMode(.transcript)
        flash(noteButton, "✓ Сохранено", restoring: "Заметка")
    }

    @objc private func cancelNote() {
        guard mode == .note else { return }
        noteSaveButton?.isEnabled = true
        setMode(.transcript)
        // Closed after the recording already stopped (see disarm): nothing left to show.
        if !armed { panel?.orderOut(nil) }
    }

    // MARK: - Ask AI submit (SPEC_NOTCH_TABS_2026-08-12 §3.2)

    @objc private func submitAsk() {
        guard mode == .askAI, !askInFlight else { return }
        let question = (askField?.stringValue ?? "").trimmingCharacters(in: .whitespaces)
        guard !question.isEmpty else { return }

        // Clear any stale response from a previous question before submitting.
        if let sessionDir = Self.currentSessionDir() {
            let responsePath = "\(sessionDir)/ask-response.json"
            try? FileManager.default.removeItem(atPath: responsePath)
        }

        // onAsk spawns `meet ask` synchronously — after it returns, ask-request.json exists.
        guard let onAsk = onAsk, onAsk(question) else {
            textView?.string = "Не удалось отправить вопрос."
            return
        }

        // Read the id written by `meet ask` so we can distinguish a fresh response from a stale one.
        pendingAskId = readAskRequestId()
        askInFlight = true
        askTicks = 0

        askField?.stringValue = ""
        askField?.isEnabled = false
        askSubmitButton?.isEnabled = false
        textView?.string = Self.askWaiting
    }

    private func readAskRequestId() -> String? {
        guard let sessionDir = Self.currentSessionDir() else { return nil }
        let path = "\(sessionDir)/ask-request.json"
        guard let data = FileManager.default.contents(atPath: path),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = json["id"] as? String else { return nil }
        return id
    }

    private func animate(to frame: NSRect) {
        guard let panel = panel else { return }
        let size = frame.size
        let bottomInset: CGFloat
        switch mode {
        case .askAI: bottomInset = Self.askRowHeight
        case .note: bottomInset = Self.noteBottomInset
        case .transcript: bottomInset = 0
        }
        let newScrollFrame = Self.scrollFrame(for: size, notchHeight: notchHeight, bottomInset: bottomInset)
        let newExpandFrame = Self.buttonFrame(for: size, notchHeight: notchHeight, slot: 0)
        let newModeFrame = Self.buttonFrame(for: size, notchHeight: notchHeight, slot: 1)
        let askRow = Self.askRowFrame(for: size)
        let newAutoScrollFrame = Self.buttonFrame(for: size, notchHeight: notchHeight, slot: 2)
        let newCopyFrame = Self.buttonFrame(for: size, notchHeight: notchHeight, slot: 3)
        let newNoteFrame = Self.buttonFrame(for: size, notchHeight: notchHeight, slot: 4)
        let composer = Self.noteComposerFrames(for: size)
        let savedOrigin = scrollView?.contentView.bounds.origin
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.18
            panel.animator().setFrame(frame, display: true)
            scrollView?.animator().frame = newScrollFrame
            expandButton?.animator().frame = newExpandFrame
            modeButton?.animator().frame = newModeFrame
            autoScrollButton?.animator().frame = newAutoScrollFrame
            copyButton?.animator().frame = newCopyFrame
            askField?.animator().frame = askRow.field
            askSubmitButton?.animator().frame = askRow.button
            noteButton?.animator().frame = newNoteFrame
            noteScrollView?.animator().frame = composer.editor
            noteCaption?.animator().frame = composer.caption
            noteSaveButton?.animator().frame = composer.save
            noteCancelButton?.animator().frame = composer.cancel
        }, completionHandler: { [weak self] in
            // Resizing re-anchors the visible region — pin it back so the text the
            // user was reading stays exactly where it was (or follow the tail when
            // auto-scroll is on).
            guard let self, let scrollView = self.scrollView, let textView = self.textView else { return }
            if self.autoScrollEnabled {
                textView.scrollToEndOfDocument(nil)
            } else if let saved = savedOrigin {
                self.scroll(scrollView, to: saved)
            }
        })
    }

    // MARK: - Polling

    private func startPolling() {
        stopPolling()
        pollTick()
        pollTimer = Timer.scheduledTimer(withTimeInterval: Self.pollInterval, repeats: true) { [weak self] _ in
            self?.pollTick()
        }
    }

    private func stopPolling() {
        pollTimer?.invalidate()
        pollTimer = nil
    }

    // Same timer, one branch per mode: transcript tail (live in transcript and
    // note mode) vs. ask response.
    private func pollTick() {
        switch mode {
        case .transcript, .note:
            updateTranscript()
        case .askAI:
            pollAskResponse()
        }
    }

    private func updateTranscript() {
        let body: String
        if let path = Self.currentOutputFile(), let content = try? String(contentsOfFile: path, encoding: .utf8) {
            body = Self.tailLines(from: content, maxLines: Self.scrollbackLines).joined(separator: "\n")
        } else {
            body = Self.placeholder
        }
        // §2.1: prefix "Участники: A, B" when the lock carries non-empty attendees;
        // prefix nothing when it doesn't (no "Нет данных" noise for manual starts).
        let text = Self.assembleDisplayText(body: body, attendees: Self.currentAttendees())

        guard let textView = textView, let scrollView = scrollView else { return }
        guard text != lastDisplayedText else { return }

        // The view can be rewritten outside this path (Ask AI answers) — any divergence
        // from the tracked text downgrades the append fast-path to a full replace.
        if lastDisplayedText != nil, textView.string != lastDisplayedText {
            lastDisplayedText = nil
        }

        let wasAtBottom = isScrolledToBottom(scrollView)
        if let old = lastDisplayedText, text.hasPrefix(old) {
            // Append-only growth: mutate the tail in place, so scroll offset, layout of
            // the visible region, and any selection all stay put — the text the user is
            // reading never moves, new entries just flow in below it.
            appendToTextView(String(text.dropFirst(old.count)))
        } else {
            let savedOrigin = scrollView.contentView.bounds.origin
            setTextViewText(text)
            scroll(scrollView, to: savedOrigin)
        }
        lastDisplayedText = text

        // Auto-follow only when the toggle is on AND the user is at the tail; scrolling
        // up pauses it until they come back to the bottom.
        if autoScrollEnabled, wasAtBottom {
            textView.scrollToEndOfDocument(nil)
        }
    }

    private func setTextViewText(_ text: String) {
        guard let textView = textView else { return }
        textView.textStorage?.setAttributedString(NSAttributedString(string: text, attributes: displayAttributes()))
    }

    private func appendToTextView(_ delta: String) {
        guard let textView = textView, !delta.isEmpty else { return }
        textView.textStorage?.append(NSAttributedString(string: delta, attributes: displayAttributes()))
    }

    // Explicit attributes for every mutation: plain `textView.string =` relies on
    // AppKit attribute fallback, which is exactly the kind of behavior that drifts
    // between macOS releases.
    private func displayAttributes() -> [NSAttributedString.Key: Any] {
        var attributes: [NSAttributedString.Key: Any] = [:]
        if let font = textView?.font { attributes[.font] = font }
        if let color = textView?.textColor { attributes[.foregroundColor] = color }
        if let paragraphStyle = textView?.defaultParagraphStyle { attributes[.paragraphStyle] = paragraphStyle }
        return attributes
    }

    private func scroll(_ scrollView: NSScrollView, to origin: NSPoint) {
        scrollView.contentView.scroll(to: origin)
        scrollView.reflectScrolledClipView(scrollView.contentView)
    }

    private func pollAskResponse() {
        guard askInFlight else { return }
        askTicks += 1

        // Deadline: opencode has a 60s timeout (opencode.ts), so a response should land
        // within ~62s (60s + file write + one poll tick). 90s gives margin for scheduling
        // jitter; if it still hasn't arrived the Recorder likely died before writing the
        // marker, so we unlock the field rather than hanging forever.
        if askTicks > 90 {
            askInFlight = false
            pendingAskId = nil
            textView?.string = "Ответ не пришёл."
            askField?.isEnabled = true
            askSubmitButton?.isEnabled = true
            if let panel = panel, let field = askField {
                panel.makeFirstResponder(field)
            }
            return
        }

        guard let sessionDir = Self.currentSessionDir() else { return }
        let responsePath = "\(sessionDir)/ask-response.json"
        guard FileManager.default.fileExists(atPath: responsePath) else { return }

        guard let data = FileManager.default.contents(atPath: responsePath),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            try? FileManager.default.removeItem(atPath: responsePath)
            return
        }

        let responseId = json["id"] as? String
        // Matching id check — a stale response from a different question is ignored + deleted.
        // When pendingAskId is nil (race: Recorder deleted the marker before we read its id),
        // accept any response — the stale-response.json was already cleared on submit.
        if let expectedId = pendingAskId, responseId != expectedId {
            try? FileManager.default.removeItem(atPath: responsePath)
            return
        }

        try? FileManager.default.removeItem(atPath: responsePath)
        askInFlight = false
        pendingAskId = nil

        if let answer = json["answer"] as? String, !answer.isEmpty {
            lastAnswer = answer
            textView?.string = answer
        } else if let error = json["error"] as? String {
            textView?.string = "Ошибка: \(error)"
        } else {
            textView?.string = "Пустой ответ."
        }

        askField?.isEnabled = true
        askSubmitButton?.isEnabled = true
        if let panel = panel, let field = askField, mode == .askAI {
            panel.makeFirstResponder(field)
        }
    }

    // New chunks land at the bottom; only auto-follow if the user hasn't scrolled
    // up to read history, same as a chat/log view.
    private func isScrolledToBottom(_ scrollView: NSScrollView) -> Bool {
        let visibleMaxY = scrollView.contentView.bounds.maxY
        let documentHeight = scrollView.documentView?.frame.height ?? 0
        return visibleMaxY >= documentHeight - 4
    }

    // MARK: - Copy / auto-scroll controls

    @objc private func toggleAutoScroll() {
        autoScrollEnabled.toggle()
        autoScrollButton?.title = autoScrollEnabled ? "Автоскролл ✓" : "Автоскролл"
        if autoScrollEnabled {
            textView?.scrollToEndOfDocument(nil)
        }
    }

    @objc private func copyAll() {
        guard let text = textView?.string, !text.isEmpty, text != Self.placeholder else { return }
        copyToPasteboard(text)
        flashCopyFeedback()
    }

    @objc private func copySelection() {
        guard let textView = textView else { return }
        let selected = textView.selectedRange()
        guard selected.length > 0 else { return }
        copyToPasteboard((textView.string as NSString).substring(with: selected))
        flashCopyFeedback()
    }

    @objc private func copyUtterance(_ sender: NSMenuItem) {
        guard let line = sender.representedObject as? String, !line.isEmpty else { return }
        copyToPasteboard(line)
        flashCopyFeedback()
    }

    private func buildCopyMenu(for event: NSEvent, in view: NSTextView) -> NSMenu {
        contextMenuOpen = true
        let menu = NSMenu()
        menu.delegate = self // menuDidClose clears contextMenuOpen

        let point = view.convert(event.locationInWindow, from: nil)
        var index = (view.string as NSString).length
        if let layoutManager = view.layoutManager, let container = view.textContainer {
            var fraction: CGFloat = 0
            index = layoutManager.characterIndex(for: point, in: container, fractionOfDistanceBetweenInsertionPoints: &fraction)
        }

        if let selected = textView?.selectedRange(), selected.length > 0 {
            menu.addItem(withTitle: "Копировать выделенное", action: #selector(copySelection), keyEquivalent: "")
        }
        let line = Self.utteranceLine(at: index, in: view.string)
        if !line.isEmpty {
            let item = NSMenuItem(title: "Копировать реплику", action: #selector(copyUtterance(_:)), keyEquivalent: "")
            item.representedObject = line
            menu.addItem(item)
        }
        menu.addItem(withTitle: "Копировать всё", action: #selector(copyAll), keyEquivalent: "")
        for item in menu.items { item.target = self }
        return menu
    }

    func menuDidClose(_ menu: NSMenu) {
        contextMenuOpen = false
    }

    private func copyToPasteboard(_ string: String) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(string, forType: .string)
    }

    private func flashCopyFeedback() {
        flash(copyButton, "✓ Готово", restoring: "Копировать")
    }

    // Shows `title` on `button` for a moment, then restores it.
    private func flash(_ button: NSButton?, _ title: String, restoring original: String) {
        guard let button else { return }
        flashWorkItem?.cancel()
        button.title = title
        let item = DispatchWorkItem { [weak button] in button?.title = original }
        flashWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: item)
    }

    // MARK: - Pure helpers (see selfCheckTailExtraction)

    // Text starts below the physical notch cutout *and* the button row at any panel
    // size (collapsed, hover, or big-expanded) — insets are constant since neither the
    // notch nor the button resize. bottomInset > 0 (Ask AI mode) reserves space for the
    // ask input row; 0 keeps today's layout byte-identical.
    static func scrollFrame(for size: NSSize, notchHeight: CGFloat, bottomInset: CGFloat = 0) -> NSRect {
        let topInset = notchHeight + 4 + buttonSize.height
        return NSRect(x: 10, y: 6 + bottomInset, width: size.width - 20, height: size.height - 6 - topInset - bottomInset)
    }

    // Sits in its own row directly below the notch's dead zone — anything placed
    // above that line is physically hidden by the cutout, invisible to the user.
    // Slots lay out right-to-left: slot 0 = "Раскрыть" (rightmost), slot 1 = mode button.
    static func buttonFrame(for size: NSSize, notchHeight: CGFloat, slot: Int = 0) -> NSRect {
        let rowTop = size.height - notchHeight - 4
        let x = size.width - buttonSize.width - 8 - CGFloat(slot) * (buttonSize.width + 8)
        return NSRect(x: x, y: rowTop - buttonSize.height, width: buttonSize.width, height: buttonSize.height)
    }

    // Ask input row at the bottom of the panel: field + "Спросить" button side by side.
    static func askRowFrame(for size: NSSize) -> (field: NSRect, button: NSRect) {
        let margin: CGFloat = 10
        let gap: CGFloat = 6
        let buttonX = size.width - askSubmitWidth - margin
        let fieldWidth = buttonX - gap - margin
        let fieldFrame = NSRect(x: margin, y: 6, width: fieldWidth, height: askFieldHeight)
        let buttonFrame = NSRect(x: buttonX, y: 6, width: askSubmitWidth, height: askFieldHeight)
        return (fieldFrame, buttonFrame)
    }

    // Builds the note composer's views, hidden; frames and visibility are the
    // caller's (setUpPanel / note mode). Split out of setUpPanel so
    // selfCheckViews can exercise real views without a window.
    fileprivate static func makeNoteComposer() -> (scroll: NSScrollView, editor: NoteTextView, caption: NSTextField, save: NSButton, cancel: NSButton) {
        let scroll = NSScrollView(frame: .zero)
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .lineBorder
        scroll.backgroundColor = NSColor.white.withAlphaComponent(0.08)
        scroll.isHidden = true

        let editor = NoteTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
        editor.placeholder = notePlaceholder
        editor.font = .systemFont(ofSize: 13)
        editor.textColor = .white
        editor.insertionPointColor = .white
        editor.isRichText = false
        editor.importsGraphics = false
        editor.allowsUndo = true
        editor.isVerticallyResizable = true
        editor.isHorizontallyResizable = false
        // Without a floor, a vertically resizable text view shrinks to its text:
        // a one-line draft would leave the lower box non-clickable.
        editor.minSize = NSSize(width: 0, height: scroll.contentSize.height)
        editor.autoresizingMask = [.width]
        editor.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        editor.textContainerInset = NSSize(width: 5, height: 6)
        editor.textContainer?.lineFragmentPadding = 0
        editor.textContainer?.widthTracksTextView = true
        editor.textContainer?.containerSize = NSSize(width: scroll.contentSize.width, height: CGFloat.greatestFiniteMagnitude)
        scroll.documentView = editor

        let caption = NSTextField(labelWithString: "")
        caption.font = .systemFont(ofSize: 11)
        caption.textColor = .secondaryLabelColor
        caption.isHidden = true

        // No key equivalents on purpose: the editor handles ⌘Enter and Esc
        // itself, and a second binding on the buttons could double-fire.
        let save = FirstMouseButton(title: "Сохранить", target: nil, action: nil)
        save.bezelStyle = .inline
        save.font = .systemFont(ofSize: 11)
        save.toolTip = "⌘Enter"
        save.isHidden = true

        let cancel = FirstMouseButton(title: "Отмена", target: nil, action: nil)
        cancel.bezelStyle = .inline
        cancel.font = .systemFont(ofSize: 11)
        cancel.toolTip = "Esc"
        cancel.isHidden = true

        return (scroll, editor, caption, save, cancel)
    }

    // Note composer at the bottom of the panel, stacked bottom-up: Save/Cancel
    // row, multi-line editor, hint caption directly under the transcript. The
    // caption's top edge plus its margin is noteBottomInset — the space the
    // composer takes from the transcript scroll view (see scrollFrame).
    static func noteComposerFrames(for size: NSSize) -> (caption: NSRect, editor: NSRect, save: NSRect, cancel: NSRect) {
        let buttonY: CGFloat = 6
        let save = NSRect(x: size.width - noteSaveWidth - noteMargin, y: buttonY, width: noteSaveWidth, height: noteButtonHeight)
        let cancel = NSRect(x: save.minX - 8 - noteCancelWidth, y: buttonY, width: noteCancelWidth, height: noteButtonHeight)
        let editorY = buttonY + noteButtonHeight + 6
        let editor = NSRect(x: noteMargin, y: editorY, width: size.width - noteMargin * 2, height: noteEditorHeight)
        let caption = NSRect(x: noteMargin, y: editorY + noteEditorHeight + 4, width: size.width - noteMargin * 2, height: noteCaptionHeight)
        return (caption, editor, save, cancel)
    }

    // Enter is a newline in the composer, so the hint has to name the real
    // save shortcut — and shows the moment the note will be anchored to.
    static func noteHint(for createdAt: Date) -> String {
        "Заметка на \(noteTimeFormatter.string(from: createdAt)) · ⌘Enter — сохранить · Esc — отмена"
    }

    private static let noteTimeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "HH:mm:ss"
        return formatter
    }()

    static func attendeeHeader(from attendees: [String]) -> String {
        "Участники: " + attendees.joined(separator: ", ")
    }

    // Prefixes the body with the attendee line when non-empty; returns body unchanged otherwise.
    static func assembleDisplayText(body: String, attendees: [String]) -> String {
        if attendees.isEmpty { return body }
        return attendeeHeader(from: attendees) + "\n" + body
    }

    static func notchScreen() -> NSScreen? {
        NSScreen.screens.first { notchRect(on: $0) != nil }
    }

    static func notchRect(on screen: NSScreen?) -> NSRect? {
        guard let screen = screen, screen.safeAreaInsets.top > 0,
              let left = screen.auxiliaryTopLeftArea,
              let right = screen.auxiliaryTopRightArea else { return nil }
        return NSRect(x: left.maxX, y: left.minY, width: right.minX - left.maxX, height: left.height)
    }

    static func currentOutputFile() -> String? {
        ActiveLock.read()?["outputFile"] as? String
    }

    static func currentSessionDir() -> String? {
        ActiveLock.read()?["sessionDir"] as? String
    }

    static func currentAttendees() -> [String] {
        (ActiveLock.read()?["attendees"] as? [String]) ?? []
    }

    // Drops the `# Title — date` header + blank line, keeps only `**[`-prefixed
    // entry lines, returns the last maxLines with the markdown `**` stripped for
    // plain-text display; placeholder when there are no entry lines yet.
    static func tailLines(from content: String, maxLines: Int) -> [String] {
        let entryLines = content
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map(String.init)
            .filter { $0.hasPrefix("**[") }
        guard !entryLines.isEmpty else { return [placeholder] }
        return entryLines.suffix(maxLines).map { $0.replacingOccurrences(of: "**", with: "") }
    }

    // The utterance line under the clicked character, for right-click copy; empty when
    // the click landed below the text.
    static func utteranceLine(at index: Int, in text: String) -> String {
        let ns = text as NSString
        guard index >= 0, index < ns.length else { return "" }
        let paragraph = ns.paragraphRange(for: NSRange(location: index, length: 0))
        return ns.substring(with: paragraph).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // Runnable check for the non-trivial logic here (no XCTest target in this package).
    // Invoked via `--self-test-notch` in main.swift.
    static func selfCheckTailExtraction() {
        let header = "# Standup — 03.08.2026 10:00\n\n"
        let entries = (1...6).map { "**[10:0\($0):00] Me:** line \($0)\n" }.joined()
        let tail = tailLines(from: header + entries, maxLines: 4)
        assert(tail.count == 4, "expected 4 lines, got \(tail.count)")
        assert(tail.first!.contains("line 3"), "expected tail to start at entry 3, got \(tail.first!)")
        assert(!tail.contains(where: { $0.hasPrefix("#") }), "header leaked into tail")
        assert(!tail.contains(where: { $0.contains("**") }), "markdown markers not stripped")

        let empty = tailLines(from: header, maxLines: 4)
        assert(empty == [placeholder], "expected placeholder for header-only content")

        // Attendee header (§2.1): non-empty → "Участники: …"; empty → no line at all.
        assert(attendeeHeader(from: ["Alice", "Bob"]) == "Участники: Alice, Bob")
        assert(assembleDisplayText(body: "line1", attendees: ["Alice", "Bob"]) == "Участники: Alice, Bob\nline1")
        assert(assembleDisplayText(body: "line1", attendees: []) == "line1")

        // buttonFrame slots 0–3 don't overlap at hover width (§3.3).
        let hoverSize = NSSize(width: panelWidth, height: expandedHeight)
        let nh: CGFloat = 32
        let slot0 = buttonFrame(for: hoverSize, notchHeight: nh, slot: 0)
        let slot1 = buttonFrame(for: hoverSize, notchHeight: nh, slot: 1)
        let slot3 = buttonFrame(for: hoverSize, notchHeight: nh, slot: 3)
        assert(slot0.minX >= slot1.maxX, "button slots overlap at hover width")
        assert(slot0.maxX > slot1.maxX, "slot 0 should be rightmost")
        assert(slot0.minX >= slot3.maxX, "4-button row overlaps at hover width")
        assert(slot3.minX >= 0, "leftmost button lands off-panel")

        // The fifth slot ("Заметка") only fits because panelWidth grew with it.
        let slot4 = buttonFrame(for: hoverSize, notchHeight: nh, slot: 4)
        assert(slot3.minX >= slot4.maxX, "5-button row overlaps at hover width")
        assert(slot4.minX >= 0, "leftmost button lands off-panel")

        // noteComposerFrames: a bottom-up stack inside the panel, nothing on top
        // of anything else, and clear of the transcript scroll view above it.
        let bigSize = NSSize(width: bigWidth, height: 800)
        let composer = noteComposerFrames(for: bigSize)
        assert(composer.cancel.maxX <= composer.save.minX, "note buttons overlap")
        assert(composer.save.maxX <= bigSize.width && composer.cancel.minX >= 0 && composer.save.minY >= 0, "note buttons outside the panel")
        assert(composer.editor.minY >= composer.save.maxY, "editor overlaps the buttons")
        assert(composer.caption.minY >= composer.editor.maxY, "caption overlaps the editor")
        let composerScroll = scrollFrame(for: bigSize, notchHeight: nh, bottomInset: noteBottomInset)
        assert(composerScroll.minY >= composer.caption.maxY, "transcript scroll view overlaps the note composer")
        assert(composerScroll.height > 0, "no room left for the transcript above the composer")

        // Enter is a newline in the composer: the hint must name the real save shortcut.
        assert(noteHint(for: Date(timeIntervalSince1970: 0)).contains("⌘Enter"), "note hint must name the save shortcut")

        // utteranceLine: right-click copy targets exactly one display line, nothing
        // leaks from neighbors, clicks below the text give nothing.
        let sample = "Участники: A, B\n[10:00:00] Me: привет\n[10:00:30] Speaker 1: ок\n"
        assert(utteranceLine(at: 5, in: sample) == "Участники: A, B")
        assert(utteranceLine(at: sample.count - 3, in: sample) == "[10:00:30] Speaker 1: ок")
        assert(utteranceLine(at: sample.count, in: sample) == "")

        // scrollFrame with a bottom inset stays inside the panel; 0 inset is byte-identical.
        let scrollWithInset = scrollFrame(for: hoverSize, notchHeight: nh, bottomInset: askRowHeight)
        assert(scrollWithInset.minY >= 0, "scroll frame below panel bottom")
        assert(scrollWithInset.maxY <= hoverSize.height, "scroll frame above panel top")
        let scrollNoInset = scrollFrame(for: hoverSize, notchHeight: nh, bottomInset: 0)
        let oldTopInset = nh + 4 + buttonSize.height
        let oldScroll = NSRect(x: 10, y: 6, width: hoverSize.width - 20, height: hoverSize.height - 6 - oldTopInset)
        assert(scrollNoInset == oldScroll, "scroll frame changed with zero bottom inset")

        // Hover dies on full-screen Spaces if the panel drops back under the reveal window.
        assert(panelLevel.rawValue > fullScreenRevealLevel, "panel level \(panelLevel.rawValue) is under the full-screen reveal window (\(fullScreenRevealLevel))")

        print("NotchPanelController.selfCheckTailExtraction: OK")
    }

    // Offscreen smoke check for the composer's real AppKit views — the key
    // handling and the editor's sizing floor, neither of which the pure
    // checks above can see. Manual (`--self-test-notch-views`, deliberately not
    // in test-swift.sh): it types into a text view, which CI's headless job has
    // never been asked to do.
    static func selfCheckViews() {
        let views = makeNoteComposer()
        views.scroll.frame = noteComposerFrames(for: NSSize(width: bigWidth, height: 800)).editor
        assert(views.editor.minSize.height == views.scroll.contentSize.height, "editor floor must equal the composer box")
        assert(views.editor.isEditable && !views.editor.isRichText, "composer must be a plain-text editor")

        var submitted = 0
        var cancelled = 0
        views.editor.onSubmit = { submitted += 1 }
        views.editor.onCancel = { cancelled += 1 }

        // Return and keypad Enter, both with ⌘: submit without typing anything.
        for keyCode: UInt16 in [36, 76] {
            let enter = NSEvent.keyEvent(
                with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 0,
                windowNumber: 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r",
                isARepeat: false, keyCode: keyCode
            )!
            views.editor.keyDown(with: enter)
        }
        assert(submitted == 2 && views.editor.string.isEmpty, "⌘Enter must submit, not type")

        // Plain Enter must never submit. (Offscreen there is no input context,
        // so keyDown alone inserts nothing — the newline the text system would
        // produce is checked through the command it ends up dispatching.)
        views.editor.keyDown(with: NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r",
            isARepeat: false, keyCode: 36
        )!)
        assert(submitted == 2, "plain Enter must not submit")
        views.editor.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        assert(views.editor.string == "\n" && submitted == 2, "plain Enter must be a newline")

        // Esc arrives from the text system as cancelOperation:, not as keyDown.
        views.editor.doCommand(by: #selector(NSResponder.cancelOperation(_:)))
        assert(cancelled == 1, "Esc must cancel")
        print("NotchPanelController.selfCheckViews: OK")
    }
}

// NSTrackingArea rebuilt on every bounds change (collapse <-> expand) via the
// AppKit-driven updateTrackingAreas() callback. Must be .activeAlways: the
// panel is never the app's main window, so the default .activeInKeyWindow silently
// never fires.
private final class TrackingView: NSView {
    var onHoverChange: ((Bool) -> Void)?
    private var trackingArea: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea = trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self, userInfo: nil)
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) { onHoverChange?(true) }
    override func mouseExited(with event: NSEvent) { onHoverChange?(false) }
}

// The panel never activates the app (.nonactivatingPanel), so without this override the
// button's first click would just be swallowed as a "wake up the window" click.
private final class FirstMouseButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

// A borderless NSPanel returns canBecomeKey == false by default, so an NSTextField in
// it can never take keyboard input. allowsKey is flipped to true only while Ask AI mode
// is active, so leaving the mode (or collapsing) releases key focus back to the app
// underneath (Zoom, Meet, terminal) instead of trapping keystrokes in a hidden panel
// (SPEC_NOTCH_TABS_2026-08-12 §2.3).
private final class KeyPanel: NSPanel {
    var allowsKey = false
    override var canBecomeKey: Bool { allowsKey }
}

// The default NSTextView context menu is the responder-chain edit menu (nil targets),
// which never resolves in a panel that isn't key — transcript mode deliberately never
// makes this panel key. Copy items carry explicit targets on the controller instead,
// so right-click copy works without stealing keyboard focus from the app underneath.
private final class CopyTextView: NSTextView {
    var onContextMenu: ((NSEvent) -> NSMenu?)?
    override func menu(for event: NSEvent) -> NSMenu? { onContextMenu?(event) ?? super.menu(for: event) }
}

// The note composer's editor. ⌘Enter saves and Esc cancels; plain Enter is a
// newline, which is why this is not the single-line Ask AI field. ⌘Enter has
// no text-system key binding, so it never reaches doCommand(by:) and is
// matched on the key itself. NSTextView has no placeholder API — drawn by hand.
private final class NoteTextView: NSTextView {
    var onSubmit: (() -> Void)?
    var onCancel: (() -> Void)?
    var placeholder = ""

    // kVK_Return / kVK_ANSI_KeypadEnter.
    private static let returnKey: UInt16 = 36
    private static let keypadEnterKey: UInt16 = 76

    override func keyDown(with event: NSEvent) {
        if event.modifierFlags.contains(.command),
           event.keyCode == Self.returnKey || event.keyCode == Self.keypadEnterKey {
            onSubmit?()
            return
        }
        super.keyDown(with: event)
    }

    override func doCommand(by selector: Selector) {
        if selector == #selector(cancelOperation(_:)) {
            onCancel?()
            return
        }
        super.doCommand(by: selector)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty else { return }
        (placeholder as NSString).draw(
            at: NSPoint(x: textContainerInset.width, y: textContainerInset.height),
            withAttributes: [
                .font: font ?? NSFont.systemFont(ofSize: 13),
                .foregroundColor: NSColor.disabledControlTextColor,
            ]
        )
    }
}
