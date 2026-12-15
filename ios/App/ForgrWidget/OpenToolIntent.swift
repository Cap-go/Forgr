import AppIntents
import CapgoWidgetKitShared
import Foundation

/// A Home Screen button. Writes the tool id into the widget kit store, then opens Forgr.
@available(iOS 17.0, *)
struct OpenForgrToolIntent: AppIntent {
    static var title: LocalizedStringResource = "Open Forgr tool"
    static var openAppWhenRun = true
    static var isDiscoverable = false

    @Parameter(title: "Tool")
    var toolId: String

    init() {
        toolId = ""
    }

    init(toolId: String) {
        self.toolId = toolId
    }

    func perform() async throws -> some IntentResult {
        let bridge = try CapgoNativeWidgetBridge()
        _ = try bridge.sendMessage(
            widgetId: "forgr-tools",
            name: "open",
            direction: .widgetToApp,
            payloadObject: ["appId": toolId],
            expectsResponse: false
        )
        // openAppWhenRun runs this in the app process. The web view only hears resume
        // when the app was in the background, so tell it directly when it is already open.
        NotificationCenter.default.post(name: Notification.Name("ForgrWidgetDidRequestOpen"), object: nil)
        return .result()
    }
}

private func parseWidgetPayload(_ payloadJSON: String?) -> [String: Any]? {
    guard let payloadJSON, let data = payloadJSON.data(using: .utf8) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any]
}

/// Runs a custom widget's declarative action directly on the Home Screen without opening Forgr.
@available(iOS 17.0, *)
struct RunForgrWidgetActionIntent: AppIntent {
    static var title: LocalizedStringResource = "Run Forgr widget action"
    static var openAppWhenRun = false
    static var isDiscoverable = false

    @Parameter(title: "Activity Id")
    var activityId: String

    @Parameter(title: "Action Id")
    var actionId: String

    @Parameter(title: "Source Id")
    var sourceId: String?

    @Parameter(title: "Payload JSON")
    var payloadJSON: String?

    init() {
        activityId = ""
        actionId = ""
    }

    init(activityId: String, actionId: String, sourceId: String? = nil, payloadJSON: String? = nil) {
        self.activityId = activityId
        self.actionId = actionId
        self.sourceId = sourceId
        self.payloadJSON = payloadJSON
    }

    func perform() async throws -> some IntentResult {
        _ = try await TemplateLiveActivityManager.shared.performAction(
            activityId: activityId,
            actionId: actionId,
            sourceId: sourceId,
            payloadObject: parseWidgetPayload(payloadJSON)
        )
        return .result()
    }
}

/// Runs a custom widget link hotspot action (if set) and opens the linked tool or widget preview in Forgr.
@available(iOS 17.0, *)
struct OpenForgrWidgetActionIntent: AppIntent {
    static var title: LocalizedStringResource = "Open Forgr widget"
    static var openAppWhenRun = true
    static var isDiscoverable = false

    @Parameter(title: "Activity Id")
    var activityId: String

    @Parameter(title: "Action Id")
    var actionId: String

    @Parameter(title: "Source Id")
    var sourceId: String?

    @Parameter(title: "Payload JSON")
    var payloadJSON: String?

    @Parameter(title: "App Id")
    var appId: String

    init() {
        activityId = ""
        actionId = ""
        appId = ""
    }

    init(activityId: String, actionId: String, sourceId: String? = nil, payloadJSON: String? = nil, appId: String = "") {
        self.activityId = activityId
        self.actionId = actionId
        self.sourceId = sourceId
        self.payloadJSON = payloadJSON
        self.appId = appId
    }

    func perform() async throws -> some IntentResult {
        if !actionId.isEmpty {
            _ = try? await TemplateLiveActivityManager.shared.performAction(
                activityId: activityId,
                actionId: actionId,
                sourceId: sourceId,
                payloadObject: parseWidgetPayload(payloadJSON)
            )
        }
        let bridge = try CapgoNativeWidgetBridge()
        _ = try bridge.sendMessage(
            widgetId: activityId,
            name: "open",
            direction: .widgetToApp,
            payloadObject: [
                "appId": appId,
                "widgetId": activityId,
                "actionId": actionId,
                "sourceId": sourceId ?? "",
            ],
            expectsResponse: false
        )
        NotificationCenter.default.post(name: Notification.Name("ForgrWidgetDidRequestOpen"), object: nil)
        return .result()
    }
}
