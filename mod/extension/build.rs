//! Links the existing C++ decision core (../../src) statically.
fn main() {
    cc::Build::new()
        .cpp(true)
        .std("c++20")
        .flag("/EHsc")
        .define("RC_BRIDGE_DYNAMIC", None)
        .include("../../src")
        .files(["../../src/core_bridge.cpp", "../../src/combat_core.cpp"])
        .compile("rc_decision_core");
    for path in ["../../src/core_bridge.h", "../../src/core_bridge.cpp", "../../src/combat_core.cpp", "../../src/combat_core.hpp"] {
        println!("cargo:rerun-if-changed={path}");
    }
}
