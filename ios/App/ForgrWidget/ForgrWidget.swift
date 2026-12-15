import AppIntents
import CapgoWidgetKitShared
import SwiftUI
import WidgetKit

/// Slot counts match src/widget/layout.ts.
private func slotCount(layout: String, size: String) -> Int {
    switch layout {
    case "open": return 1
    case "tiny": return size == "large" ? 12 : size == "medium" ? 8 : 4
    case "big": return size == "large" ? 4 : size == "medium" ? 2 : 1
    default: return size == "large" ? 6 : size == "medium" ? 4 : 2
    }
}

private func columns(layout: String, size: String) -> Int {
    switch layout {
    case "open": return 1
    case "tiny": return size == "small" ? 2 : 4
    case "big": return size == "small" ? 1 : 2
    default: return size == "large" ? 3 : size == "small" ? 2 : 4
    }
}

private func widgetSize(_ family: WidgetFamily) -> String {
    switch family {
    case .systemLarge: return "large"
    case .systemMedium: return "medium"
    default: return "small"
    }
}

struct ForgrTool: Identifiable, Hashable {
    let id: String
    let name: String
    let emoji: String
    let color: String
}

struct ForgrEntry: TimelineEntry {
    let date: Date
    let layout: String
    let tools: [ForgrTool]
}

private let galleryTools = [
    ForgrTool(id: "habits", name: "Habits", emoji: "✅", color: "#34c759"),
    ForgrTool(id: "tips", name: "Tip Split", emoji: "💸", color: "#ff9500"),
    ForgrTool(id: "focus", name: "Focus", emoji: "⏳", color: "#5856d6"),
    ForgrTool(id: "plants", name: "Plants", emoji: "🌱", color: "#30d158"),
]

private func loadEntry() -> ForgrEntry {
    let empty = ForgrEntry(date: Date(), layout: "regular", tools: [])
    guard let bridge = try? CapgoNativeWidgetBridge(),
          let session = bridge.loadSession(widgetId: "forgr-tools"),
          let object = try? JSONSerialization.jsonObject(with: session.stateData) as? [String: Any]
    else { return empty }
    let layout = object["layout"] as? String ?? "regular"
    let tools = (object["tools"] as? [[String: Any]] ?? []).compactMap { item -> ForgrTool? in
        guard let id = item["id"] as? String, let name = item["name"] as? String else { return nil }
        return ForgrTool(
            id: id,
            name: name,
            emoji: item["emoji"] as? String ?? "✨",
            color: item["color"] as? String ?? "#8e8e93"
        )
    }
    return ForgrEntry(date: Date(), layout: layout, tools: tools)
}

private func parseCssHexColor(_ hex: String, fallback: Color) -> Color {
    var text = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.hasPrefix("#") { text.removeFirst() }
    guard (text.count == 3 || text.count == 6 || text.count == 8),
          text.unicodeScalars.allSatisfy({
              ($0.value >= 48 && $0.value <= 57)
              || ($0.value >= 65 && $0.value <= 70)
              || ($0.value >= 97 && $0.value <= 102)
          })
    else { return fallback }
    var value: UInt64 = 0
    let scanner = Scanner(string: text)
    guard scanner.scanHexInt64(&value), scanner.isAtEnd else { return fallback }
    if text.count == 3 {
        return Color(
            red: Double(((value >> 8) & 0xF) * 17) / 255,
            green: Double(((value >> 4) & 0xF) * 17) / 255,
            blue: Double((value & 0xF) * 17) / 255
        )
    }
    if text.count == 6 {
        return Color(
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255
        )
    }
    return Color(
        .sRGB,
        red: Double((value >> 24) & 0xFF) / 255,
        green: Double((value >> 16) & 0xFF) / 255,
        blue: Double((value >> 8) & 0xFF) / 255,
        opacity: Double(value & 0xFF) / 255
    )
}

private func tileColor(_ hex: String) -> Color {
    parseCssHexColor(hex, fallback: Color(red: 142.0 / 255, green: 142.0 / 255, blue: 147.0 / 255))
}

struct ForgrTimeline: TimelineProvider {
    func placeholder(in context: Context) -> ForgrEntry {
        ForgrEntry(date: Date(), layout: "regular", tools: galleryTools)
    }

    func getSnapshot(in context: Context, completion: @escaping (ForgrEntry) -> Void) {
        let stored = loadEntry()
        completion(stored.tools.isEmpty && stored.layout != "open"
            ? ForgrEntry(date: Date(), layout: "regular", tools: galleryTools)
            : stored)
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<ForgrEntry>) -> Void) {
        let entry = loadEntry()
        completion(Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(30 * 60))))
    }
}

struct ForgrToolsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "ForgrToolsWidget", provider: ForgrTimeline()) { entry in
            ForgrToolsView(entry: entry)
        }
        .configurationDisplayName("Forgr")
        .description("Open your tools in one tap.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        .contentMarginsDisabled()
    }
}

struct ForgrToolsView: View {
    @Environment(\.widgetFamily) private var family
    let entry: ForgrEntry

    var body: some View {
        let size = widgetSize(family)
        Group {
            if entry.layout == "open" {
                launchButton(id: "") { openLabel }
            } else if entry.tools.isEmpty {
                launchButton(id: "") { emptyLabel }
            } else {
                let shown = Array(entry.tools.prefix(slotCount(layout: entry.layout, size: size)))
                let cols = max(columns(layout: entry.layout, size: size), 1)
                let rows = Int((shown.count + cols - 1) / cols)
                let side = iconSide(entry.layout)
                VStack(spacing: 14) {
                    ForEach(0..<rows, id: \.self) { row in
                        HStack(spacing: entry.layout == "tiny" ? 14 : 18) {
                            ForEach(0..<cols, id: \.self) { column in
                                toolButton(shown, index: row * cols + column, side: side, named: entry.layout != "tiny")
                            }
                        }
                    }
                }
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        .containerBackground(.background, for: .widget)
    }

    /// Same footprint as a Home Screen icon. Tiny is a bit smaller, Big a bit larger. Never a stretched bar.
    private func iconSide(_ layout: String) -> CGFloat {
        switch layout {
        case "tiny": return 46
        case "big": return 74
        default: return 60
        }
    }

    @ViewBuilder
    private func toolButton(_ shown: [ForgrTool], index: Int, side: CGFloat, named: Bool) -> some View {
        if index < shown.count {
            Button(intent: OpenForgrToolIntent(toolId: shown[index].id)) {
                toolIcon(shown[index], side: side, named: named)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(shown[index].name)
        }
    }

    private func toolIcon(_ tool: ForgrTool, side: CGFloat, named: Bool) -> some View {
        VStack(spacing: 4) {
            Text(tool.emoji)
                .font(.system(size: side * 0.42))
                .frame(width: side, height: side)
                .background(tileColor(tool.color), in: RoundedRectangle(cornerRadius: side * 0.225, style: .continuous))
            if named {
                Text(tool.name)
                    .font(.system(size: 11, weight: .medium))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .frame(width: side)
                    .foregroundStyle(.primary)
            }
        }
    }

    private var openLabel: some View {
        VStack(spacing: 2) {
            Text("Forgr").font(.system(size: 22, weight: .semibold)).foregroundStyle(Color.white)
            Text("Open").font(.system(size: 13, weight: .medium)).foregroundStyle(Color.white.opacity(0.6))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(red: 0.173, green: 0.173, blue: 0.180), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private var emptyLabel: some View {
        Text("Pin tools in Forgr")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func launchButton<Label: View>(id: String, @ViewBuilder label: () -> Label) -> some View {
        Button(intent: OpenForgrToolIntent(toolId: id)) { label() }
            .buttonStyle(.plain)
    }
}

@available(iOS 17.0, *)
struct ForgrCustomWidgetEntity: AppEntity, Identifiable, Hashable, Sendable {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Widget"
    static var defaultQuery = ForgrCustomWidgetQuery()

    let id: String
    let name: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)")
    }
}

@available(iOS 17.0, *)
struct ForgrCustomWidgetQuery: EntityQuery {
    func entities(for identifiers: [ForgrCustomWidgetEntity.ID]) async throws -> [ForgrCustomWidgetEntity] {
        let wanted = Set(identifiers)
        return loadActiveCustomWidgets().filter { wanted.contains($0.id) }
    }

    func suggestedEntities() async throws -> [ForgrCustomWidgetEntity] {
        loadActiveCustomWidgets()
    }

    func defaultResult() async -> ForgrCustomWidgetEntity? {
        defaultCustomWidgetEntity()
    }
}

@available(iOS 17.0, *)
struct SelectForgrCustomWidgetIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Choose Custom Widget"
    static var description = IntentDescription("Pick which Forgr custom widget to display.")

    @Parameter(title: "Widget")
    var widget: ForgrCustomWidgetEntity?

    init() {}

    init(widget: ForgrCustomWidgetEntity?) {
        self.widget = widget
    }
}

private func customMetadata(for envelope: StoredTemplateActivityEnvelope) -> [String: Any] {
    guard let definition = try? JSONSerialization.jsonObject(with: envelope.definitionData) as? [String: Any],
          let meta = definition["metadata"] as? [String: Any]
    else { return [:] }
    return meta
}

private func activeCustomEnvelopes() -> [StoredTemplateActivityEnvelope] {
    guard let list = try? CapgoTemplateWidgetBridge().listActivities() else { return [] }
    return list.filter { $0.status == "active" }
        .sorted { $0.updatedAtMs > $1.updatedAtMs }
}

@available(iOS 17.0, *)
private func entity(from envelope: StoredTemplateActivityEnvelope) -> ForgrCustomWidgetEntity {
    let meta = customMetadata(for: envelope)
    let name = meta["name"] as? String ?? envelope.templateId
    let emoji = meta["emoji"] as? String
    let label = emoji.map { "\($0) \(name)" } ?? name
    return ForgrCustomWidgetEntity(id: envelope.activityId, name: label)
}

@available(iOS 17.0, *)
private func loadActiveCustomWidgets() -> [ForgrCustomWidgetEntity] {
    activeCustomEnvelopes().map(entity(from:))
}

@available(iOS 17.0, *)
private func defaultCustomWidgetEntity() -> ForgrCustomWidgetEntity? {
    let active = activeCustomEnvelopes()
    let preferred = active.first { (customMetadata(for: $0)["isDefault"] as? Bool) == true }
        ?? active.first { customMetadata(for: $0)["isDefault"] == nil }
    return preferred.map(entity(from:))
}

private func resolveEnvelope(for preferredId: String?) -> StoredTemplateActivityEnvelope? {
    let active = activeCustomEnvelopes()
    if let preferredId, !preferredId.isEmpty,
       let match = active.first(where: { $0.activityId == preferredId }) {
        return match
    }
    return active.first { (customMetadata(for: $0)["isDefault"] as? Bool) == true }
        ?? active.first { customMetadata(for: $0)["isDefault"] == nil }
}

struct ForgrCustomWidgetEntry: TimelineEntry, Sendable {
    let date: Date
    let layout: CapgoResolvedTemplateLayout?
    let appId: String
    let backgroundHex: String
}

private let customGalleryLayout = CapgoResolvedTemplateLayout(
    activityId: "gallery-preview",
    templateId: "water-tracker",
    surface: .homeScreen,
    frameId: nil,
    svg: """
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170" font-family="Helvetica Neue, sans-serif">
      <rect x="0" y="0" width="170" height="170" rx="26" fill="#0a1929" />
      <text x="16" y="30" fill="#7dd3fc" font-size="11" font-weight="700">HYDRATION</text>
      <text x="16" y="76" fill="#ffffff" font-size="38" font-weight="700">5</text>
      <text x="16" y="98" fill="#94a3b8" font-size="12">of 8 cups today</text>
      <rect x="14" y="120" width="78" height="34" rx="11" fill="#0ea5e9" />
      <text x="53" y="142" text-anchor="middle" fill="#ffffff" font-size="14" font-weight="700">+1 Cup</text>
      <rect x="100" y="120" width="56" height="34" rx="11" fill="#1e293b" />
      <text x="128" y="142" text-anchor="middle" fill="#cbd5e1" font-size="12" font-weight="600">Reset</text>
    </svg>
    """,
    width: 170,
    height: 170,
    hotspots: [],
    openUrl: "mapp://",
    status: "active",
    revision: 1,
    updatedAtMs: 0
)

@available(iOS 17.0, *)
struct ForgrCustomTimelineProvider: AppIntentTimelineProvider {
    typealias Entry = ForgrCustomWidgetEntry
    typealias Intent = SelectForgrCustomWidgetIntent

    func placeholder(in context: Context) -> ForgrCustomWidgetEntry {
        ForgrCustomWidgetEntry(date: Date(), layout: customGalleryLayout, appId: "", backgroundHex: "#0a1929")
    }

    func snapshot(for configuration: SelectForgrCustomWidgetIntent, in context: Context) async -> ForgrCustomWidgetEntry {
        if let entry = resolveEntry(for: configuration.widget?.id, at: Date()) {
            return entry
        }
        return ForgrCustomWidgetEntry(date: Date(), layout: customGalleryLayout, appId: "", backgroundHex: "#0a1929")
    }

    func timeline(for configuration: SelectForgrCustomWidgetIntent, in context: Context) async -> Timeline<ForgrCustomWidgetEntry> {
        let now = Date()
        guard let envelope = resolveEnvelope(for: configuration.widget?.id) else {
            let empty = ForgrCustomWidgetEntry(date: now, layout: nil, appId: "", backgroundHex: "#1c1c1e")
            return Timeline(entries: [empty], policy: .after(now.addingTimeInterval(30 * 60)))
        }

        let hasRunningTimer = envelope.timers.values.contains { $0.status == "running" }
        let offsets: [TimeInterval] = hasRunningTimer ? (0..<15).map { TimeInterval($0 * 60) } : [0]
        let entries = offsets.compactMap { offset -> ForgrCustomWidgetEntry? in
            resolveEntry(for: envelope.activityId, at: now.addingTimeInterval(offset))
        }
        let reloadAfter = hasRunningTimer ? 15 * 60.0 : 30 * 60.0
        return Timeline(
            entries: entries.isEmpty ? [ForgrCustomWidgetEntry(date: now, layout: nil, appId: "", backgroundHex: "#1c1c1e")] : entries,
            policy: .after(now.addingTimeInterval(reloadAfter))
        )
    }

    private func resolveEntry(for activityId: String?, at date: Date) -> ForgrCustomWidgetEntry? {
        guard let envelope = resolveEnvelope(for: activityId) else { return nil }
        let bridge = CapgoTemplateWidgetBridge()
        let layout = try? bridge.resolveLayout(activityId: envelope.activityId, surface: .homeScreen, now: date)
        let meta = customMetadata(for: envelope)
        return ForgrCustomWidgetEntry(
            date: date,
            layout: layout,
            appId: meta["appId"] as? String ?? "",
            backgroundHex: meta["backgroundColor"] as? String ?? "#1c1c1e"
        )
    }
}

private func isSvgWhitespace(_ scalar: UnicodeScalar) -> Bool {
    scalar == " " || scalar == "\t" || scalar == "\n" || scalar == "\r" || scalar == "\u{000C}"
}

private func svgRootAttribute(_ name: String, in svg: String) -> String? {
    let targetName = name.lowercased()
    let scalars = Array(svg.unicodeScalars)
    let count = scalars.count
    var pos = 0
    var tagStart: Int? = nil

    while pos < count {
        if pos + 3 < count,
           scalars[pos] == "<", scalars[pos + 1] == "!", scalars[pos + 2] == "-", scalars[pos + 3] == "-" {
            pos += 4
            var foundEnd = false
            while pos + 2 < count {
                if scalars[pos] == "-", scalars[pos + 1] == "-", scalars[pos + 2] == ">" {
                    pos += 3
                    foundEnd = true
                    break
                }
                pos += 1
            }
            if !foundEnd { return nil }
            continue
        }
        if pos + 1 < count, scalars[pos] == "<", scalars[pos + 1] == "?" {
            pos += 2
            var foundEnd = false
            while pos + 1 < count {
                if scalars[pos] == "?", scalars[pos + 1] == ">" {
                    pos += 2
                    foundEnd = true
                    break
                }
                pos += 1
            }
            if !foundEnd { return nil }
            continue
        }
        if pos + 3 < count,
           scalars[pos] == "<",
           (scalars[pos + 1] == "s" || scalars[pos + 1] == "S"),
           (scalars[pos + 2] == "v" || scalars[pos + 2] == "V"),
           (scalars[pos + 3] == "g" || scalars[pos + 3] == "G") {
            let nextIdx = pos + 4
            if nextIdx >= count || isSvgWhitespace(scalars[nextIdx]) || scalars[nextIdx] == ">" || scalars[nextIdx] == "/" {
                tagStart = nextIdx
                break
            }
        }
        pos += 1
    }

    guard var idx = tagStart else { return nil }
    while idx < count {
        while idx < count, isSvgWhitespace(scalars[idx]) { idx += 1 }
        if idx >= count { return nil }

        let ch = scalars[idx]
        if ch == ">" { return nil }
        if ch == "/" {
            if idx + 1 < count, scalars[idx + 1] == ">" { return nil }
            idx += 1
            continue
        }

        let nameStart = idx
        while idx < count,
              !isSvgWhitespace(scalars[idx]),
              scalars[idx] != "=",
              scalars[idx] != ">",
              scalars[idx] != "/",
              scalars[idx] != "\"",
              scalars[idx] != "'" {
            idx += 1
        }
        if idx == nameStart {
            idx += 1
            continue
        }
        let attrName = String(String.UnicodeScalarView(scalars[nameStart..<idx])).lowercased()

        while idx < count, isSvgWhitespace(scalars[idx]) { idx += 1 }
        var attrValue = ""
        if idx < count, scalars[idx] == "=" {
            idx += 1
            while idx < count, isSvgWhitespace(scalars[idx]) { idx += 1 }
            if idx < count, (scalars[idx] == "\"" || scalars[idx] == "'") {
                let quote = scalars[idx]
                idx += 1
                let valStart = idx
                while idx < count, scalars[idx] != quote { idx += 1 }
                if idx >= count { return nil }
                attrValue = String(String.UnicodeScalarView(scalars[valStart..<idx]))
                idx += 1
            } else {
                let valStart = idx
                while idx < count,
                      !isSvgWhitespace(scalars[idx]),
                      scalars[idx] != ">",
                      !(scalars[idx] == "/" && idx + 1 < count && scalars[idx + 1] == ">") {
                    idx += 1
                }
                attrValue = String(String.UnicodeScalarView(scalars[valStart..<idx]))
            }
        }

        if attrName == targetName {
            return attrValue
        }
    }
    return nil
}

private func decodeXmlEntities(_ raw: String) -> String {
    let scalars = Array(raw.unicodeScalars)
    let count = scalars.count
    var out = String.UnicodeScalarView()
    out.reserveCapacity(count)
    var idx = 0
    while idx < count {
        if scalars[idx] == "&" {
            var semi = idx + 1
            let limit = min(count, idx + 16)
            while semi < limit && scalars[semi] != ";" && scalars[semi] != "&" {
                semi += 1
            }
            if semi < limit && scalars[semi] == ";", semi > idx + 1 {
                let entity = String(String.UnicodeScalarView(scalars[(idx + 1)..<semi]))
                var decoded: UnicodeScalar? = nil
                switch entity {
                case "amp": decoded = "&"
                case "lt": decoded = "<"
                case "gt": decoded = ">"
                case "quot": decoded = "\""
                case "apos": decoded = "'"
                default:
                    if entity.hasPrefix("#x") || entity.hasPrefix("#X") {
                        let digits = String(entity.dropFirst(2))
                        if !digits.isEmpty,
                           digits.unicodeScalars.allSatisfy({
                               ($0.value >= 48 && $0.value <= 57)
                               || ($0.value >= 65 && $0.value <= 70)
                               || ($0.value >= 97 && $0.value <= 102)
                           }),
                           let cp = UInt32(digits, radix: 16), cp > 0, let scalar = UnicodeScalar(cp) {
                            decoded = scalar
                        }
                    } else if entity.hasPrefix("#") {
                        let digits = String(entity.dropFirst())
                        if !digits.isEmpty,
                           digits.unicodeScalars.allSatisfy({ $0.value >= 48 && $0.value <= 57 }),
                           let cp = UInt32(digits, radix: 10), cp > 0, let scalar = UnicodeScalar(cp) {
                            decoded = scalar
                        }
                    }
                }
                if let scalar = decoded {
                    out.append(scalar)
                    idx = semi + 1
                    continue
                }
            }
        }
        out.append(scalars[idx])
        idx += 1
    }
    return String(out)
}

private func svgViewBox(for layout: CapgoResolvedTemplateLayout) -> CGRect {
    let fallback = CGRect(x: 0, y: 0, width: max(layout.width, 1), height: max(layout.height, 1))
    guard let rawAttr = svgRootAttribute("viewBox", in: layout.svg) else {
        return fallback
    }
    let rawViewBox = decodeXmlEntities(rawAttr).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !rawViewBox.isEmpty else {
        return fallback
    }
    let tokens = rawViewBox
        .split { $0 == " " || $0 == "," || $0 == "\t" || $0 == "\n" || $0 == "\r" }
    guard tokens.count == 4 else { return fallback }
    var parts: [Double] = []
    parts.reserveCapacity(4)
    for token in tokens {
        guard let val = Double(token), val.isFinite else { return fallback }
        parts.append(val)
    }
    guard parts[2] > 0, parts[3] > 0 else {
        return fallback
    }
    return CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
}

@available(iOS 17.0, *)
struct ForgrCustomWidgetView: View {
    let entry: ForgrCustomWidgetEntry

    var body: some View {
        Group {
            if let layout = entry.layout {
                let viewBox = svgViewBox(for: layout)
                GeometryReader { proxy in
                    let factor = min(
                        proxy.size.width / viewBox.width,
                        proxy.size.height / viewBox.height
                    )
                    let renderedWidth = viewBox.width * factor
                    let renderedHeight = viewBox.height * factor
                    let insetX = max(0, (proxy.size.width - renderedWidth) / 2)
                    let insetY = max(0, (proxy.size.height - renderedHeight) / 2)

                    ZStack(alignment: .topLeading) {
                        CapgoTemplateSvgView(layout: layout) {
                            emptyView
                        }
                        .frame(width: proxy.size.width, height: proxy.size.height)

                        ForEach(layout.hotspots, id: \.id) { hotspot in
                            let hw = max(1, CGFloat(hotspot.width) * factor)
                            let hh = max(1, CGFloat(hotspot.height) * factor)
                            let cx = insetX + (CGFloat(hotspot.x) - viewBox.minX + CGFloat(hotspot.width) / 2) * factor
                            let cy = insetY + (CGFloat(hotspot.y) - viewBox.minY + CGFloat(hotspot.height) / 2) * factor
                            hotspotButton(hotspot, layout: layout)
                                .frame(width: hw, height: hh)
                                .position(x: cx, y: cy)
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .widgetURL(layout.openUrl.flatMap(URL.init(string:)))
            } else {
                emptyView
                    .widgetURL(URL(string: "mapp://widget"))
            }
        }
        .containerBackground(parseCssHexColor(entry.backgroundHex, fallback: Color(red: 28.0 / 255, green: 28.0 / 255, blue: 30.0 / 255)), for: .widget)
    }

    @ViewBuilder
    private func hotspotButton(_ hotspot: CapgoTemplateResolvedHotspot, layout: CapgoResolvedTemplateLayout) -> some View {
        if hotspot.role == .link {
            Button(intent: OpenForgrWidgetActionIntent(
                activityId: layout.activityId,
                actionId: hotspot.actionId,
                sourceId: hotspot.id,
                payloadJSON: hotspot.payloadJSON,
                appId: entry.appId
            )) {
                CapgoTemplateClearHotspotLabel()
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(hotspot.label ?? hotspot.actionId))
        } else {
            Button(intent: RunForgrWidgetActionIntent(
                activityId: layout.activityId,
                actionId: hotspot.actionId,
                sourceId: hotspot.id,
                payloadJSON: hotspot.payloadJSON
            )) {
                CapgoTemplateClearHotspotLabel()
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(hotspot.label ?? hotspot.actionId))
        }
    }

    private var emptyView: some View {
        VStack(spacing: 4) {
            Text("Custom Widget")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
            Text("Design one in Forgr")
                .font(.system(size: 12))
                .foregroundStyle(.white.opacity(0.65))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

@available(iOS 17.0, *)
struct ForgrCustomWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(
            kind: "ForgrCustomWidget",
            intent: SelectForgrCustomWidgetIntent.self,
            provider: ForgrCustomTimelineProvider()
        ) { entry in
            ForgrCustomWidgetView(entry: entry)
        }
        .configurationDisplayName("Custom Widget")
        .description("Interactive widgets designed in Forgr.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        .contentMarginsDisabled()
    }
}

@main
struct ForgrWidgetBundle: WidgetBundle {
    var body: some Widget {
        ForgrToolsWidget()
        ForgrCustomWidget()
    }
}
