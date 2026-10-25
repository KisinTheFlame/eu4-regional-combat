#include "../src/state_store.hpp"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

using namespace regional_combat;
namespace fs = std::filesystem;
namespace {
void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}
void write(const fs::path& path, const std::string& bytes) {
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
    require(bool(out), "Fixture write failed");
}
std::string read(const fs::path& path) {
    std::ifstream in(path, std::ios::binary);
    require(bool(in), "Fixture read failed");
    return {std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
}
fs::path onlyState(const fs::path& root) {
    fs::path result;
    for (const auto& entry : fs::directory_iterator(root)) {
        if (entry.path().extension() == ".state") {
            require(result.empty(), "Expected single sidecar"); result = entry.path();
        }
    }
    require(!result.empty(), "Missing sidecar"); return result;
}
std::string prefix(const std::string& bytes) {
    std::size_t pos{};
    for (int i = 0; i < 3; ++i) pos = bytes.find('\n', pos) + 1;
    return bytes.substr(0, pos);
}
void failedRestore(const RestoreResult& value, StoreStatus expected, const char* message) {
    require(value.status == expected && value.armies.empty() && !value.usedContentFallback, message);
}
}

int main() {
    const auto root = fs::temp_directory_path() /
        (L"regional-combat-store-tests-" + std::to_wstring(GetCurrentProcessId()) +
         L"-" + std::to_wstring(GetTickCount64()));
    try {
        fs::create_directories(root);
        const auto save = root / L"campaign 测试.eu4";
        const std::string original("EU4bin\0opaque\xffsnapshot", 22);
        write(save, original);
        StateStore store(root / L"state");
        const std::vector<StoredArmy> armies{{123, 11, true, 42, 5}, {456, 22, false, 0, 0}};
        failedRestore(store.Restore(save), StoreStatus::Missing, "Missing state must fail closed");
        require(store.Commit(save, armies, WorldSaveMatch::Unconfirmed).status == StoreStatus::Unconfirmed,
                "Unconfirmed world/save match was accepted");
        require(!fs::exists(store.directory()), "Unconfirmed commit wrote a directory");
        require(bool(store.Commit(save, armies, WorldSaveMatch::Confirmed)), "Roundtrip commit failed");
        const auto sidecar = onlyState(store.directory());
        const auto valid = read(sidecar);
        const auto restored = store.Restore(save);
        require(bool(restored) && restored.armies == armies && !restored.usedContentFallback,
                "Exact slot roundtrip failed");
        require(read(save) == original, "Game save bytes changed");
        require(bool(store.Restore(root / L"." / save.filename(), false)), "Normalized slot mismatch");
        auto repeated = armies;
        repeated[0].radius = 8;
        require(bool(store.Commit(save, repeated, WorldSaveMatch::Confirmed)), "Replacement failed");
        require(store.Restore(save).armies == repeated, "Replacement did not update state");
        require(bool(store.Commit(save, armies, WorldSaveMatch::Confirmed)), "Reset failed");

        auto invalid = armies; invalid.push_back(armies.front());
        require(store.Commit(save, invalid, WorldSaveMatch::Confirmed).status == StoreStatus::Invalid,
                "Duplicate identities accepted");
        require(read(sidecar) == valid, "Rejected commit changed existing state");
        invalid = armies; invalid[0].radius = -1;
        require(store.Commit(save, invalid, WorldSaveMatch::Confirmed).status == StoreStatus::Invalid,
                "Negative radius accepted");
        invalid[0].radius = 1000001;
        require(store.Commit(save, invalid, WorldSaveMatch::Confirmed).status == StoreStatus::Invalid,
                "Oversized radius accepted");
        auto maximum = armies; maximum[0].radius = 1000000;
        require(bool(store.Commit(save, maximum, WorldSaveMatch::Confirmed)), "Supported radius cap rejected");
        require(store.Restore(save).armies == maximum, "Maximum radius roundtrip failed");
        require(bool(store.Commit(save, armies, WorldSaveMatch::Confirmed)), "Reset failed");
        invalid = armies; invalid[0].center = 0;
        require(store.Commit(save, invalid, WorldSaveMatch::Confirmed).status == StoreStatus::Invalid,
                "Invalid active center accepted");
        auto generation = armies; generation.push_back({123, 12, true, 42, 5});
        require(bool(store.Commit(save, generation, WorldSaveMatch::Confirmed)), "Distinct generation rejected");
        require(bool(store.Commit(save, armies, WorldSaveMatch::Confirmed)), "Reset failed");

        write(save, original + "new world state");
        failedRestore(store.Restore(save), StoreStatus::Missing, "Changed save restored stale state");
        write(save, original);
        for (const auto& corruption : std::vector<std::string>{
                 "corrupt", valid.substr(0, valid.size() - 1), valid + "trailing junk",
                 prefix(valid) + "2\n123 11 1 42 5\n123 11 1 42 5\n",
                 prefix(valid) + "1\n123 11 1 42 -1\n",
                 prefix(valid) + "1\n123 11 1 42 1000001\n",
                 prefix(valid) + "1\n123 11 2 42 5\n",
                 prefix(valid) + "1\n123 11 1 -1 5\n",
                 prefix(valid) + "100001\n",
                 std::string(4 * 1024 * 1024 + 1, 'x')}) {
            write(sidecar, corruption);
            failedRestore(store.Restore(save), StoreStatus::Invalid, "Corruption did not fail closed");
        }
        write(sidecar, valid);

        const auto copy = root / L"renamed.eu4";
        fs::copy_file(save, copy);
        const auto fallback = store.Restore(copy);
        require(bool(fallback) && fallback.armies == armies && fallback.usedContentFallback,
                "Unique content fallback failed");
        failedRestore(store.Restore(copy, false), StoreStatus::Missing, "Fallback disable ignored");
        auto other = armies; other[0].radius = 9;
        require(bool(store.Commit(copy, other, WorldSaveMatch::Confirmed)), "Second slot commit failed");
        require(store.Restore(save).armies == armies && store.Restore(copy).armies == other,
                "Same bytes in different slots shared configuration");
        const auto third = root / L"third.eu4";
        fs::copy_file(save, third);
        failedRestore(store.Restore(third), StoreStatus::Ambiguous, "Ambiguous fallback accepted");
        write(sidecar, "corrupt exact slot");
        failedRestore(store.Restore(save), StoreStatus::Invalid, "Corrupt exact slot fell back to another slot");
        write(sidecar, valid);

        // Sharing the save for writing must prevent reading a partly-written snapshot.
        HANDLE writer = CreateFileW(save.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                     nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        require(writer != INVALID_HANDLE_VALUE, "Could not open writer test handle");
        const auto blockedCommit = store.Commit(save, armies, WorldSaveMatch::Confirmed);
        const auto blockedRestore = store.Restore(save);
        CloseHandle(writer);
        require(blockedCommit.status == StoreStatus::IoError, "Concurrent save writer not rejected");
        failedRestore(blockedRestore, StoreStatus::IoError, "Concurrent save read not rejected");

        // Deny deletion of existing sidecar so replacement fails after temp write.
        HANDLE held = CreateFileW(sidecar.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                                   OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        require(held != INVALID_HANDLE_VALUE, "Could not lock sidecar");
        const auto failedCommit = store.Commit(save, other, WorldSaveMatch::Confirmed);
        CloseHandle(held);
        require(failedCommit.status == StoreStatus::IoError && read(sidecar) == valid,
                "Failed atomic replacement damaged existing state");
        for (const auto& entry : fs::directory_iterator(store.directory()))
            require(entry.path().extension() == ".state", "Temporary state file leaked");

        // An opaque filename cannot inject a traversal path: the stored slot is SHA256.
        require(sidecar.filename().string().size() == 135, "Unexpected sidecar filename");
        const auto malformed = store.directory() / (sidecar.filename().string().substr(0, 65) + "bad.state");
        fs::copy_file(sidecar, malformed);
        failedRestore(store.Restore(third), StoreStatus::Ambiguous, "Unexpected matching filename ignored");
        StateStore malformedStore(root / L"malformed-state");
        fs::create_directories(malformedStore.directory());
        fs::copy_file(sidecar, malformedStore.directory() / malformed.filename());
        failedRestore(malformedStore.Restore(third), StoreStatus::Invalid, "Malformed filename accepted");
        StateStore mismatchedStore(root / L"mismatched-state");
        fs::create_directories(mismatchedStore.directory());
        const auto wrongSlotName = sidecar.filename().string().substr(0, 65) + std::string(64, '0') + ".state";
        fs::copy_file(sidecar, mismatchedStore.directory() / wrongSlotName);
        failedRestore(mismatchedStore.Restore(third), StoreStatus::Invalid, "Filename/header slot mismatch accepted");
        require(read(save) == original, "A storage operation modified native save bytes");
        require(DefaultStateDirectory().filename() == L"regional-combat", "Known Folder location incorrect");

        // Only remove the uniquely named test sandbox created above.
        require(fs::equivalent(root.parent_path(), fs::temp_directory_path()), "Unsafe cleanup root");
        fs::remove_all(root);
        std::cout << "state_store_test: all checks passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "state_store_test: " << error.what() << "\nFixtures retained at: " << root << '\n';
        return 1;
    }
}
