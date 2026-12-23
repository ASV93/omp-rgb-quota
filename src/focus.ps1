param(
    [Parameter(Mandatory = $true)][uint32]$TargetProcessId,
    [ValidateRange(1, 2147483647)][int]$IntervalMs = 500
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    # Add-Type hereda TEMP/TMP del lanzador, ubicados en la caché del proyecto.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class OmpFocusNative {
    private static readonly System.Collections.Generic.HashSet<string> HostNames =
        new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            "Tern.exe", "WindowsTerminal.exe", "Code.exe", "Cursor.exe", "conhost.exe", "OpenConsole.exe"
        };

    // Solo ancestros reales, ordenados desde el padre inmediato hasta la raíz.
    public static uint[] SelectHosts(uint[] ancestors, string[] names) {
        string nearestHostName = null;
        var hosts = new System.Collections.Generic.List<uint>();
        for (int i = 0; i < ancestors.Length; i++) {
            if (nearestHostName == null && HostNames.Contains(names[i]))
                nearestHostName = names[i];
            if (nearestHostName != null && String.Equals(nearestHostName, names[i], StringComparison.OrdinalIgnoreCase))
                hosts.Add(ancestors[i]);
        }
        return hosts.ToArray();
    }

    public static bool MatchesProcess(uint target, uint[] hosts, uint owner) {
        if (owner == target) return true;
        for (int i = 0; i < hosts.Length; i++) if (owner == hosts[i]) return true;
        return false;
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")]
    public static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("kernel32.dll")]
    public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint GetConsoleProcessList([Out] uint[] processes, uint length);

    public static System.Threading.Tasks.Task<string> WatchParentInput() {
        // Console.In.ReadLineAsync puede bloquear sincrónicamente en .NET Framework.
        return System.Threading.Tasks.Task.Run(() => Console.In.ReadLine());
    }

    public static bool SharesConsole(uint target) {
        uint[] processes = new uint[16];
        uint count = GetConsoleProcessList(processes, (uint)processes.Length);
        if (count > processes.Length) {
            processes = new uint[count];
            count = GetConsoleProcessList(processes, (uint)processes.Length);
            if (count > processes.Length) throw new InvalidOperationException("La consola cambió durante su detección.");
        }
        for (int i = 0; i < count; i++) if (processes[i] == target) return true;
        return false;
    }

    public static bool IsFocused(uint target, uint[] hosts, IntPtr console) {
        IntPtr foreground = GetForegroundWindow();
        // Lock screen, cambio de escritorio y ventanas destruidas son estados sin foco.
        if (foreground == IntPtr.Zero) return false;
        IntPtr root = GetAncestor(foreground, 2);
        if (root == IntPtr.Zero) return false;
        uint owner;
        if (GetWindowThreadProcessId(root, out owner) == 0 || owner == 0)
            return false;
        return MatchesProcess(target, hosts, owner) || (console != IntPtr.Zero && root == console);
    }
}
'@

    # Consultas puntuales solo al arrancar: nunca un barrido CIM en cada intervalo.
    $seen = [System.Collections.Generic.HashSet[uint32]]::new()
    $ancestorIds = [System.Collections.Generic.List[uint32]]::new()
    $ancestorNames = [System.Collections.Generic.List[string]]::new()
    $currentId = $TargetProcessId
    $first = $true
    $childCreated = $null
    while ($currentId -ne 0) {
        if (-not $seen.Add($currentId)) { throw 'La cadena de procesos de OMP contiene un ciclo.' }
        $entry = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $currentId" -ErrorAction Stop
        if ($null -eq $entry) {
            if ($first) { throw 'No se pudo resolver el proceso de OMP.' }
            # Un padre ya terminado corta la cadena, no invalida los ancestros comprobados.
            break
        }
        # Un PID de padre reutilizado no demuestra parentesco con este proceso.
        if ($null -ne $childCreated -and $entry.CreationDate -gt $childCreated) { break }
        $childCreated = $entry.CreationDate
        if (-not $first) {
            $ancestorIds.Add([uint32]$entry.ProcessId)
            $ancestorNames.Add([string]$entry.Name)
        }
        $first = $false
        $currentId = [uint32]$entry.ParentProcessId
    }

    [uint32[]]$hostProcessIds = @([OmpFocusNative]::SelectHosts($ancestorIds.ToArray(), $ancestorNames.ToArray()))

    $consoleWindow = [IntPtr]::Zero
    if ([OmpFocusNative]::SharesConsole($TargetProcessId)) {
        $consoleWindow = [OmpFocusNative]::GetConsoleWindow()
    }
    # EOF llega tanto con cleanup como al morir el padre: no quedan helpers huérfanos.
    $inputEnded = [OmpFocusNative]::WatchParentInput()
    $previous = $null
    while (-not $inputEnded.IsCompleted) {
        $focused = [OmpFocusNative]::IsFocused($TargetProcessId, $hostProcessIds, $consoleWindow)
        if ($null -eq $previous -or $focused -ne $previous) {
            if ($focused) { [Console]::Out.WriteLine('true') }
            else { [Console]::Out.WriteLine('false') }
            [Console]::Out.Flush()
            $previous = $focused
        }
        [void]$inputEnded.Wait($IntervalMs)
    }
    exit 0
} catch {
    [Console]::Error.WriteLine("No se pudo observar el foco de OMP: " + $_.Exception.Message)
    [Console]::Error.Flush()
    exit 1
}
