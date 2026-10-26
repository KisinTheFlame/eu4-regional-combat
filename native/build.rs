fn main() {
    assert_eq!(std::env::var("CARGO_CFG_TARGET_OS").unwrap(), "windows");
    assert_eq!(std::env::var("CARGO_CFG_TARGET_ARCH").unwrap(), "x86_64");
    cc::Build::new()
        .cpp(true)
        .std("c++20")
        .flag("/EHsc")
        .define("RC_BRIDGE_DYNAMIC", None)
        .include("../src")
        .files([
            "../src/core_bridge.cpp",
            "../src/combat_core.cpp",
            "bridge.cpp",
        ])
        .compile("rc_native_bridge");
    cc::Build::new()
        .include("vendor/minhook/include")
        .files([
            "vendor/minhook/src/buffer.c",
            "vendor/minhook/src/hook.c",
            "vendor/minhook/src/trampoline.c",
            "vendor/minhook/src/hde/hde64.c",
        ])
        .compile("rc_minhook");
    for path in [
        "bridge.cpp",
        "src",
        "../src/core_bridge.h",
        "../src/core_bridge.cpp",
        "../src/combat_core.cpp",
        "../src/combat_core.hpp",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
}
