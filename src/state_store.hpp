#pragma once

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

namespace regional_combat {

struct StoredArmy {
    std::uint64_t armyKey{};
    std::uint64_t generation{};
    bool enabled{};
    std::uint32_t center{};
    std::int32_t radius{5};
    bool operator==(const StoredArmy&) const = default;
};

enum class WorldSaveMatch { Unconfirmed, Confirmed };
enum class StoreStatus { Ok, Missing, Invalid, Ambiguous, IoError, Unconfirmed };
struct StoreResult {
    StoreStatus status{StoreStatus::IoError};
    std::string detail;
    explicit operator bool() const noexcept { return status == StoreStatus::Ok; }
};
struct RestoreResult : StoreResult {
    // Empty on every failure: callers must disable all tasks on failure.
    std::vector<StoredArmy> armies;
    bool usedContentFallback{};
};

// Uses FOLDERID_Documents, including redirected Documents folders. Throws on failure.
std::filesystem::path DefaultStateDirectory();

class StateStore {
public:
    explicit StateStore(std::filesystem::path directory = DefaultStateDirectory());
    // Caller must establish that army identities/configuration describe precisely
    // this completed save snapshot, not the current world after it has advanced.
    // This module provides NO native save-completion or persistent-army-ID hook.
    // An explicit Confirmed token asserts that prerequisite; it cannot prove it.
    StoreResult Commit(const std::filesystem::path& savePath,
                       const std::vector<StoredArmy>& armies,
                       WorldSaveMatch confirmation) const;
    // Exact normalized slot + full content SHA256 wins. A copied/renamed slot
    // restores by content only if exactly one matching sidecar exists.
    RestoreResult Restore(const std::filesystem::path& savePath,
                          bool allowUniqueContentFallback = true) const;
    const std::filesystem::path& directory() const noexcept { return directory_; }
private:
    std::filesystem::path directory_;
};

} // namespace regional_combat
