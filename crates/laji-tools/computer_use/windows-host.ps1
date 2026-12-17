$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::SetIn([IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8))
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
[Console]::SetOut($writer)
try {
    $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
    $wpf = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'WPF'
    $refs = @(
        'System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll',
        (Join-Path $wpf 'WindowsBase.dll'),
        (Join-Path $wpf 'UIAutomationTypes.dll'),
        (Join-Path $wpf 'UIAutomationClient.dll')
    )
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -Language CSharp
    [LajiDesktop]::Run()
} catch {
    $message = $_.Exception.Message.Split([char]10)[0]
    [Console]::WriteLine((@{ id=1; ok=$false; code='E_WINDOWS_DRIVER'; error=$message } | ConvertTo-Json -Compress))
}
