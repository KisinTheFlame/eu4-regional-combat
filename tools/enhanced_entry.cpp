#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string>
#include <vector>

// Installed as the original eu4.exe entry point. Keep the launcher alive until
// the enhancement host exits, including when Steam/Paradox starts this process.
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    std::vector<wchar_t> buffer(32768);
    const DWORD length = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (!length || length >= buffer.size()) return 1;
    std::wstring root(buffer.data(), length);
    root.resize(root.find_last_of(L"\\/"));
    const std::wstring launcher = root + L"\\regional-combat-runtime\\app\\Start-EnhancedEU4.ps1";
    if (GetFileAttributesW(launcher.c_str()) == INVALID_FILE_ATTRIBUTES) {
        MessageBoxW(nullptr, L"The regional combat runtime is missing. Restore the original executable or repair the enhancement installation.",
                    L"EU4 enhancement", MB_OK | MB_ICONERROR);
        return 2;
    }
    const UINT systemLength = GetSystemDirectoryW(buffer.data(), static_cast<UINT>(buffer.size()));
    if (!systemLength || systemLength >= buffer.size()) return 3;
    const std::wstring powershell = std::wstring(buffer.data(), systemLength) + L"\\WindowsPowerShell\\v1.0\\powershell.exe";
    std::wstring command = L"\"" + powershell + L"\" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + launcher + L"\" -WaitForGame";
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESHOWWINDOW;
    startup.wShowWindow = SW_HIDE;
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(powershell.c_str(), command.data(), nullptr, nullptr, FALSE,
                        CREATE_NO_WINDOW, nullptr, root.c_str(), &startup, &process)) {
        MessageBoxW(nullptr, L"Could not start the enhancement launcher.", L"EU4 enhancement", MB_OK | MB_ICONERROR);
        return 4;
    }
    CloseHandle(process.hThread);
    WaitForSingleObject(process.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(process.hProcess, &code);
    CloseHandle(process.hProcess);
    return static_cast<int>(code);
}
