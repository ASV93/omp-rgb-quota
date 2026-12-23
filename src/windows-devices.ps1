$ErrorActionPreference = 'Stop'
$devices = @{}
Get-PnpDevice -Class Keyboard -PresentOnly | ForEach-Object {
    $device = $_
    if ($device.InstanceId -match 'VID_(1532|1B1C)&PID_([0-9A-F]{4})') {
        $vendorId = $Matches[1].ToUpperInvariant()
        $productId = $Matches[2].ToUpperInvariant()
        $container = (Get-PnpDeviceProperty -InstanceId $device.InstanceId -KeyName 'DEVPKEY_Device_ContainerId').Data.ToString()
        $vendor = if ($vendorId -eq '1532') { 'razer' } else { 'corsair' }
        $name = $device.FriendlyName
        if ($vendorId -eq '1532' -and $productId -eq '0221') { $name = 'Razer BlackWidow Chroma V2' }
        if ($vendorId -eq '1B1C' -and $productId -eq '1BA0') { $name = 'Corsair K60 RGB Pro' }
        $devices[$container] = @{ id = $container; name = $name; vendor = $vendor; productId = $productId }
    }
}
$processes = @(Get-Process | Select-Object -ExpandProperty ProcessName)
@{
    keyboards = @($devices.Values)
    apps = @{
        chroma = [bool]($processes -match '^(RazerAppEngine|RzChromaConnectServer|RzEngineMon|RzSDKServer)$')
        icue = [bool]($processes -match '^(iCUE|Corsair.Service)$')
    }
} | ConvertTo-Json -Depth 4 -Compress
