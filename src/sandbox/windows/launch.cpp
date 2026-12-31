// Windows-only, trusted supervisor. No project paths or guest arguments.
// Always start suspended with the low-privilege token and job already attached.
#define WIN32_LEAN_AND_MEAN
#include <aclapi.h>
#include <algorithm>
#include <cstdio>
#include <sddl.h>
#include <string>
#include <userenv.h>
#include <windows.h>
#pragma comment(lib, "advapi32")
#pragma comment(lib, "userenv")
using namespace std;
static wchar_t name[64];
static bool created = false;
static void cleanup()
{
    if (!created)
        return;
    for (int i = 0; i < 20; i++)
    {
        if (SUCCEEDED(DeleteAppContainerProfile(name)))
            return;
        Sleep(50);
    }
    fprintf(stderr, "isolation: profile cleanup failed\n");
    ExitProcess(125);
}
static void check(bool ok, const char *where)
{
    if (!ok)
    {
        fprintf(stderr, "isolation: %s (%lu)\n", where, GetLastError());
        cleanup();
        ExitProcess(125);
    }
}
#define MUST(call) check(!!(call), #call)
static void grant(wstring dir, PSID sid, bool write)
{
    PACL oldAcl = nullptr, acl = nullptr;
    PSECURITY_DESCRIPTOR desc = nullptr;
    DWORD rc = GetNamedSecurityInfoW(dir.data(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, &oldAcl,
                                     nullptr, &desc);
    MUST(rc == ERROR_SUCCESS);
    EXPLICIT_ACCESSW entry{};
    entry.grfAccessPermissions =
        FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | (write ? FILE_GENERIC_WRITE | FILE_DELETE_CHILD : 0);
    entry.grfAccessMode = GRANT_ACCESS;
    entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
    BuildTrusteeWithSidW(&entry.Trustee, sid);
    MUST(SetEntriesInAclW(1, &entry, oldAcl, &acl) == ERROR_SUCCESS);
    MUST(SetNamedSecurityInfoW(dir.data(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr) ==
         ERROR_SUCCESS);
    if (write)
    {
        PSECURITY_DESCRIPTOR low = nullptr;
        MUST(ConvertStringSecurityDescriptorToSecurityDescriptorW(L"S:(ML;OICI;NW;;;LW)", 1, &low, nullptr));
        PACL label = nullptr;
        BOOL present, def;
        MUST(GetSecurityDescriptorSacl(low, &present, &label, &def) && present);
        MUST(SetNamedSecurityInfoW(dir.data(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, nullptr, nullptr, nullptr,
                                   label) == ERROR_SUCCESS);
    }
}
int wmain(int argc, wchar_t **argv)
{
    MUST(argc == 3);
    HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, wcstoul(argv[2], nullptr, 10));
    MUST(parent);
    wstring base = argv[1], tmp = base + L"\\scratch", bin = base + L"\\runtime";
    GUID id;
    MUST(CoCreateGuid(&id) == S_OK);

    swprintf_s(name, L"Jarvis.%08lx%04x%04x%08lx%08lx", id.Data1, id.Data2, id.Data3, *(DWORD *)id.Data4,
               *(DWORD *)(id.Data4 + 4));
    SECURITY_CAPABILITIES caps{};
    MUST(SUCCEEDED(CreateAppContainerProfile(name, name, name, nullptr, 0, &caps.AppContainerSid)));
    created = true;
    PSID *groups, *capabilities;
    DWORD ng, nc;
    MUST(DeriveCapabilitySidsFromName(L"registryRead", &groups, &ng, &capabilities, &nc) && nc == 1);
    SID_AND_ATTRIBUTES reg{capabilities[0], SE_GROUP_ENABLED};
    caps.Capabilities = &reg;
    caps.CapabilityCount = 1;
    grant(base, caps.AppContainerSid, false);
    grant(tmp, caps.AppContainerSid, true);
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    MUST(job);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    auto &basic = limits.BasicLimitInformation;
    basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
                       JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    basic.ActiveProcessLimit = 8;
    limits.JobMemoryLimit = 512ull << 20;
    MUST(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits));
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu{};
    cpu.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
    cpu.CpuRate = 1200;
    MUST(SetInformationJobObject(job, JobObjectCpuRateControlInformation, &cpu, sizeof cpu));
    JOBOBJECT_BASIC_UI_RESTRICTIONS ui{JOB_OBJECT_UILIMIT_ALL};
    MUST(SetInformationJobObject(job, JobObjectBasicUIRestrictions, &ui, sizeof ui));
    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    HANDLE handles[] = {GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE),
                        GetStdHandle(STD_ERROR_HANDLE)};
    for (HANDLE h : handles)
        MUST(SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT));
    si.StartupInfo.hStdInput = handles[0];
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 4, 0, &size);
    si.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(), 0, size);
    MUST(InitializeProcThreadAttributeList(si.lpAttributeList, 4, 0, &size));
    DWORD optOut = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    auto attr = [&](DWORD_PTR key, void *p, SIZE_T n) {
        MUST(UpdateProcThreadAttribute(si.lpAttributeList, 0, key, p, n, nullptr, nullptr));
    };
    attr(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof caps);
    attr(PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &optOut, sizeof optOut);
    attr(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof job);
    attr(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof handles);
    wstring exe = bin + L"\\node.exe", cmd = L"\"" + exe + L"\" \"" + bin + L"\\driver.cjs\"";
    cmd.insert(exe.size() + 2, L" --preserve-symlinks-main --preserve-symlinks");
    PROCESS_INFORMATION pi{};

    MUST(CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, TRUE,
                        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr, tmp.c_str(),
                        &si.StartupInfo, &pi));
    HANDLE token;
    DWORD flag = 0, bytes;
    BOOL inJob;
    MUST(OpenProcessToken(pi.hProcess, TOKEN_QUERY | TOKEN_DUPLICATE, &token));
    MUST(GetTokenInformation(token, TokenIsAppContainer, &flag, sizeof flag, &bytes) && flag);
    HANDLE impersonation;
    MUST(DuplicateToken(token, SecurityImpersonation, &impersonation));
    auto access = [&](wstring principal) {
        wstring sddl = L"O:SYG:SYD:(A;;0x1;;;WD)(A;;0x1;;;" + principal + L")";
        PSECURITY_DESCRIPTOR sd;
        MUST(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), 1, &sd, nullptr));
        PRIVILEGE_SET priv{};
        DWORD size = sizeof priv, granted;
        GENERIC_MAPPING mapping{1, 1, 1, 1};
        BOOL allowed;
        MUST(AccessCheck(sd, impersonation, 1, &mapping, &priv, &size, &granted, &allowed));
        return allowed;
    };
    LPWSTR sid;
    MUST(ConvertSidToStringSidW(caps.AppContainerSid, &sid));
    MUST(access(sid) && !access(L"S-1-15-2-1"));
    MUST(IsProcessInJob(pi.hProcess, job, &inJob) && inJob);
    MUST(ResumeThread(pi.hThread) == 1);
    DWORD exitCode = 124;
    HANDLE waiting[] = {pi.hProcess, parent};
    wstring cancel = base + L"\\cancel";
    ULONGLONG start = GetTickCount64();
    while (GetTickCount64() - start < 120000)
    {
        DWORD status = WaitForMultipleObjects(2, waiting, FALSE, 50);
        if (status == WAIT_OBJECT_0)
        {
            MUST(GetExitCodeProcess(pi.hProcess, &exitCode));
            break;
        }
        if (status != WAIT_TIMEOUT || GetFileAttributesW(cancel.c_str()) != INVALID_FILE_ATTRIBUTES)
            break;
    }
    MUST(TerminateJobObject(job, 125));
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
    for (int i = 0; i < 100; i++)
    {
        MUST(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof info, nullptr));
        if (!info.ActiveProcesses)
            break;
        Sleep(20);
    }
    MUST(QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits, nullptr));
    fprintf(stderr, "JARVIS_PEAK_MIB=%llu\n", (limits.PeakJobMemoryUsed + 1048575ull) >> 20);
    CloseHandle(job);
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    CloseHandle(impersonation);
    CloseHandle(token);
    cleanup();
    MUST(!info.ActiveProcesses);
    return exitCode;
}
