#include "state_store.hpp"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <shlobj.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <cwctype>
#include <limits>
#include <set>
#include <span>
#include <stdexcept>
#include <string_view>

#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")

namespace regional_combat {
namespace {
constexpr std::size_t kMaxStateBytes = 4 * 1024 * 1024;
constexpr std::size_t kMaxArmies = 100000;
constexpr std::size_t kMaxMatchingFiles = 256;
constexpr std::int32_t kMaxRadius = 1000000;

struct Handle {
    HANDLE h{INVALID_HANDLE_VALUE};
    explicit Handle(HANDLE value) : h(value) {}
    ~Handle() { if (h != INVALID_HANDLE_VALUE) CloseHandle(h); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
};
struct Sha256 {
    BCRYPT_ALG_HANDLE algorithm{};
    BCRYPT_HASH_HANDLE hash{};
    Sha256() {
        if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0)
            throw std::runtime_error("SHA256 provider unavailable");
        if (BCryptCreateHash(algorithm, &hash, nullptr, 0, nullptr, 0, 0) < 0) {
            BCryptCloseAlgorithmProvider(algorithm, 0);
            algorithm = nullptr;
            throw std::runtime_error("SHA256 initialization failed");
        }
    }
    ~Sha256() {
        if (hash) BCryptDestroyHash(hash);
        if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    }
    Sha256(const Sha256&) = delete;
    Sha256& operator=(const Sha256&) = delete;
    void add(const void* data, std::size_t size) {
        if (size > ULONG_MAX || BCryptHashData(hash,
            reinterpret_cast<PUCHAR>(const_cast<void*>(data)), static_cast<ULONG>(size), 0) < 0)
            throw std::runtime_error("SHA256 update failed");
    }
    std::string finish() {
        std::array<UCHAR, 32> digest{};
        if (BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0) < 0)
            throw std::runtime_error("SHA256 finalization failed");
        constexpr char hex[] = "0123456789abcdef";
        std::string result;
        for (const auto byte : digest) { result += hex[byte >> 4]; result += hex[byte & 15]; }
        return result;
    }
};

std::string slotHash(const std::filesystem::path& path) {
    auto normalized = std::filesystem::absolute(path).lexically_normal().wstring();
    std::transform(normalized.begin(), normalized.end(), normalized.begin(),
                   [](wchar_t c) -> wchar_t { return c == L'/' ? L'\\' : static_cast<wchar_t>(std::towlower(c)); });
    if (normalized.size() > INT_MAX) throw std::runtime_error("Slot path too long");
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, normalized.data(),
        static_cast<int>(normalized.size()), nullptr, 0, nullptr, nullptr);
    if (!size) throw std::runtime_error("Slot path encoding failed");
    std::string utf8(size, '\0');
    if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, normalized.data(),
        static_cast<int>(normalized.size()), utf8.data(), size, nullptr, nullptr))
        throw std::runtime_error("Slot path encoding failed");
    Sha256 sha;
    sha.add(utf8.data(), utf8.size());
    return sha.finish();
}

std::string fileHash(HANDLE file) {
    Sha256 sha;
    std::array<char, 65536> buffer{};
    DWORD count{};
    for (;;) {
        if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &count, nullptr))
            throw std::runtime_error("Cannot read save snapshot");
        if (!count) break;
        sha.add(buffer.data(), count);
    }
    return sha.finish();
}

bool validArmies(const std::vector<StoredArmy>& armies) {
    if (armies.size() > kMaxArmies) return false;
    std::set<std::pair<std::uint64_t, std::uint64_t>> ids;
    for (const auto& army : armies) {
        if (!army.armyKey || (army.enabled && !army.center) || army.radius < 0 || army.radius > kMaxRadius ||
            !ids.insert({army.armyKey, army.generation}).second) return false;
    }
    return true;
}

std::string serialize(const std::string& content, const std::string& slot,
                      const std::vector<StoredArmy>& armies) {
    // Strict ASCII v1: magic/version, native-save SHA256, normalized-slot SHA256,
    // row count, then (id generation enabled center radius) rows. No game data is
    // embedded and parsing never grants authority to any persisted file path.
    std::string out = "REGIONAL_COMBAT_STATE 1\n" + content + "\n" + slot + "\n" +
                      std::to_string(armies.size()) + "\n";
    for (const auto& army : armies)
        out += std::to_string(army.armyKey) + " " + std::to_string(army.generation) + " " + (army.enabled ? "1" : "0") + " " +
               std::to_string(army.center) + " " + std::to_string(army.radius) + "\n";
    return out;
}

bool isHash(std::string_view value) {
    return value.size() == 64 && std::all_of(value.begin(), value.end(),
        [](char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); });
}
template<class T> bool integer(std::string_view text, T& value) {
    if (text.empty()) return false;
    const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
    return result.ec == std::errc{} && result.ptr == text.data() + text.size();
}
bool line(std::string_view& input, std::string_view& output) {
    const auto pos = input.find('\n');
    if (pos == std::string_view::npos) return false;
    output = input.substr(0, pos);
    input.remove_prefix(pos + 1);
    return true;
}
bool parse(std::string_view input, const std::string& expectedContent,
           const std::string& expectedSlot, std::vector<StoredArmy>& armies) {
    std::string_view value;
    if (!line(input, value) || value != "REGIONAL_COMBAT_STATE 1") return false;
    if (!line(input, value) || value != expectedContent || !isHash(value)) return false;
    if (!line(input, value) || value != expectedSlot || !isHash(value)) return false;
    std::size_t count{};
    if (!line(input, value) || !integer(value, count) || count > kMaxArmies) return false;
    std::vector<StoredArmy> parsed;
    parsed.reserve(count);
    for (std::size_t i = 0; i < count; ++i) {
        if (!line(input, value)) return false;
        std::array<std::string_view, 5> fields{};
        for (std::size_t j = 0; j < 4; ++j) {
            const auto pos = value.find(' ');
            if (pos == std::string_view::npos) return false;
            fields[j] = value.substr(0, pos); value.remove_prefix(pos + 1);
        }
        fields[4] = value;
        StoredArmy army;
        unsigned enabled{};
        if (!integer(fields[0], army.armyKey) || !integer(fields[1], army.generation) ||
            !integer(fields[2], enabled) || enabled > 1 ||
            !integer(fields[3], army.center) || !integer(fields[4], army.radius)) return false;
        army.enabled = enabled == 1;
        parsed.push_back(army);
    }
    if (!input.empty() || !validArmies(parsed)) return false;
    armies = std::move(parsed);
    return true;
}

StoreResult readState(const std::filesystem::path& path, const std::string& content,
                      const std::string& slot, std::vector<StoredArmy>& armies) {
    Handle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
    if (file.h == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        return {error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ?
                StoreStatus::Missing : StoreStatus::IoError, "Cannot open matching state"};
    }
    LARGE_INTEGER length{};
    if (!GetFileSizeEx(file.h, &length) || length.QuadPart < 0 || length.QuadPart > kMaxStateBytes)
        return {StoreStatus::Invalid, "Invalid state size"};
    std::string bytes(static_cast<std::size_t>(length.QuadPart), '\0');
    DWORD count{};
    if (!ReadFile(file.h, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr) ||
        count != bytes.size()) return {StoreStatus::IoError, "Cannot read matching state"};
    if (!parse(bytes, content, slot, armies)) return {StoreStatus::Invalid, "Invalid state contents"};
    return {StoreStatus::Ok, {}};
}

StoreResult atomicWrite(const std::filesystem::path& target, const std::string& bytes) {
    static std::atomic<unsigned long long> serial{};
    std::filesystem::path temporary;
    HANDLE raw = INVALID_HANDLE_VALUE;
    for (int attempt = 0; attempt < 32 && raw == INVALID_HANDLE_VALUE; ++attempt) {
        temporary = target.wstring() + L".tmp-" + std::to_wstring(GetCurrentProcessId()) +
                    L"-" + std::to_wstring(++serial);
        raw = CreateFileW(temporary.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                          FILE_ATTRIBUTE_NORMAL, nullptr);
        if (raw == INVALID_HANDLE_VALUE && GetLastError() != ERROR_FILE_EXISTS)
            return {StoreStatus::IoError, "Cannot create state temporary file"};
    }
    if (raw == INVALID_HANDLE_VALUE) return {StoreStatus::IoError, "Temporary file name exhaustion"};
    bool ok{};
    {
        Handle file(raw);
        DWORD count{};
        ok = WriteFile(file.h, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr) &&
             count == bytes.size() && FlushFileBuffers(file.h);
    }
    if (ok) ok = MoveFileExW(temporary.c_str(), target.c_str(),
                             MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
    if (!ok) { DeleteFileW(temporary.c_str()); return {StoreStatus::IoError, "State commit failed"}; }
    return {StoreStatus::Ok, {}};
}
} // namespace

std::filesystem::path DefaultStateDirectory() {
    PWSTR documents{};
    if (FAILED(SHGetKnownFolderPath(FOLDERID_Documents, 0, nullptr, &documents)))
        throw std::runtime_error("Cannot resolve Documents folder");
    std::filesystem::path root;
    try { root = documents; } catch (...) { CoTaskMemFree(documents); throw; }
    CoTaskMemFree(documents);
    return root / L"Paradox Interactive" / L"Europa Universalis IV" / L"regional-combat";
}

StateStore::StateStore(std::filesystem::path directory) : directory_(std::move(directory)) {}

StoreResult StateStore::Commit(const std::filesystem::path& savePath,
                               const std::vector<StoredArmy>& armies,
                               WorldSaveMatch confirmation) const {
    if (confirmation != WorldSaveMatch::Confirmed)
        return {StoreStatus::Unconfirmed, "World/save snapshot match must be confirmed"};
    if (!validArmies(armies)) return {StoreStatus::Invalid, "Invalid army configuration"};
    try {
        // FILE_SHARE_READ denies concurrent writers and rename/delete throughout
        // hashing AND sidecar publication; the game save is never opened for write.
        Handle save(CreateFileW(savePath.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                                 OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
        if (save.h == INVALID_HANDLE_VALUE) return {StoreStatus::IoError, "Save unavailable or being written"};
        const auto content = fileHash(save.h);
        const auto slot = slotHash(savePath);
        const auto bytes = serialize(content, slot, armies);
        if (bytes.size() > kMaxStateBytes) return {StoreStatus::Invalid, "State too large"};
        std::filesystem::create_directories(directory_);
        return atomicWrite(directory_ / (content + "-" + slot + ".state"), bytes);
    } catch (const std::exception&) { return {StoreStatus::IoError, "State commit I/O failure"}; }
}

RestoreResult StateStore::Restore(const std::filesystem::path& savePath,
                                  bool allowUniqueContentFallback) const {
    RestoreResult result;
    try {
        Handle save(CreateFileW(savePath.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                                 OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
        if (save.h == INVALID_HANDLE_VALUE) {
            result.detail = "Save unavailable or being written"; return result;
        }
        const auto content = fileHash(save.h);
        const auto slot = slotHash(savePath);
        auto exact = readState(directory_ / (content + "-" + slot + ".state"), content, slot, result.armies);
        result.status = exact.status; result.detail = exact.detail;
        if (exact.status != StoreStatus::Missing || !allowUniqueContentFallback) return result;
        if (!std::filesystem::exists(directory_)) return result;
        std::vector<std::filesystem::path> candidates;
        for (const auto& entry : std::filesystem::directory_iterator(directory_)) {
            const auto name = entry.path().filename().string();
            if (name.starts_with(content + "-") && name.ends_with(".state")) {
                candidates.push_back(entry.path());
                if (candidates.size() > kMaxMatchingFiles) break;
            }
        }
        if (candidates.empty()) return result;
        if (candidates.size() != 1) {
            result.status = StoreStatus::Ambiguous; result.detail = "Multiple matching save slots"; return result;
        }
        const auto name = candidates.front().filename().string();
        if (name.size() != 135 || !isHash(std::string_view(name).substr(65, 64))) {
            result.status = StoreStatus::Invalid; result.detail = "Invalid state filename"; return result;
        }
        auto fallback = readState(candidates.front(), content, name.substr(65, 64), result.armies);
        result.status = fallback.status; result.detail = fallback.detail;
        result.usedContentFallback = fallback.status == StoreStatus::Ok;
        return result;
    } catch (const std::exception&) {
        result.status = StoreStatus::IoError; result.detail = "State restore I/O failure";
        result.armies.clear(); result.usedContentFallback = false; return result;
    }
}
} // namespace regional_combat
