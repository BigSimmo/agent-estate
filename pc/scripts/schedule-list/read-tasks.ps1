# Reads Windows scheduled tasks outside \Microsoft\ in one walk of the Task Scheduler COM object. Read-only.
# Prints JSON for pc-schedule-list.mjs, which does all filtering. Never reads actions, arguments, descriptions
# or accounts. Error text is never printed: a task or folder that cannot be read is only counted.
$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
  $service = New-Object -ComObject 'Schedule.Service'
  $service.Connect()
  $tasks = New-Object System.Collections.Generic.List[object]
  $errors = 0
  $folders = New-Object System.Collections.Generic.Queue[object]
  $folders.Enqueue($service.GetFolder('\'))

  function ConvertTo-Stamp($value) {
    # A task that never ran reports a date in 1899.
    if ($value -is [datetime] -and $value.Year -ge 2000) { return $value.ToUniversalTime().ToString('o') }
    return $null
  }

  while ($folders.Count -gt 0) {
    $folder = $folders.Dequeue()
    try {
      foreach ($child in $folder.GetFolders(0)) {
        if ($child.Path -ne '\Microsoft') { $folders.Enqueue($child) }
      }
    } catch { $errors++ }
    try {
      # 1 = include hidden tasks.
      foreach ($task in $folder.GetTasks(1)) {
        try {
          $triggers = @()
          foreach ($trigger in $task.Definition.Triggers) {
            $triggers += @{ type = [int]$trigger.Type; repeats = [bool]$trigger.Repetition.Interval }
          }
          $tasks.Add(@{
              path           = [string]$task.Path
              name           = [string]$task.Name
              enabled        = [bool]$task.Enabled
              lastRunTime    = ConvertTo-Stamp $task.LastRunTime
              lastTaskResult = [long]$task.LastTaskResult
              triggers       = @($triggers)
            })
        } catch { $errors++ }
      }
    } catch { $errors++ }
  }

  ConvertTo-Json -InputObject @{ version = 1; errors = $errors; tasks = $tasks.ToArray() } -Depth 5 -Compress
} catch {
  [Console]::Error.WriteLine('task read failed')
  exit 1
}
