// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CapgoHttpStream",
    platforms: [.iOS(.v16)],
    products: [
        .library(name: "CapgoHttpStream", targets: ["HttpStreamPlugin"])
    ],
    dependencies: [
        .package(name: "capacitor-ios", path: "../../../ios/App/CapApp-SPM/symlinks/capacitor-ios")
    ],
    targets: [
        .target(
            name: "HttpStreamPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-ios")
            ],
            path: "ios/Sources/HttpStreamPlugin"
        )
    ]
)
