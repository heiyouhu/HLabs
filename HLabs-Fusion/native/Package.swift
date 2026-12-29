// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "Vela",
    defaultLocalization: "zh-Hans",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(name: "VelaCore", targets: ["VelaCore"]),
        .executable(name: "Vela", targets: ["Vela"]),
        .executable(name: "CoreChecks", targets: ["CoreChecks"])
    ],
    targets: [
        .target(
            name: "VelaCore",
            path: "Sources/VelaCore",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("Security"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ImageIO")
            ]
        ),
        .executableTarget(
            name: "Vela",
            dependencies: ["VelaCore"],
            path: "Sources/Vela",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("SwiftUI"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("Carbon"),
                .linkedFramework("CoreGraphics")
            ]
        ),
        .executableTarget(
            name: "CoreChecks",
            dependencies: ["VelaCore"],
            path: "Tests/VelaCoreTests"
        )
    ],
    swiftLanguageVersions: [.v5]
)
