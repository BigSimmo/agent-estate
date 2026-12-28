Set s = CreateObject("WScript.Shell")
code = s.Run("""C:\Program Files\nodejs\node.exe"" ""C:\Users\joshs\Tools\pc-health-metrics\pc-health-metrics-runner.mjs"" --send", 0, True)
WScript.Quit code
