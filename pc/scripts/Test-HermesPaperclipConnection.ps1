param(
  [string]$PaperclipHealthUrl = 'https://paperclip-mcp.joshsimpson.me/api/health',
  [int]$PrecheckTimeoutSec = 5,
  [int]$MaxAttempts = 2
)

# PTK-01: Fast <10s HTTP health precheck so unreachable Paperclip fails fast instead of hanging 75s.
$precheckOk = $false
$precheckErr = ''
for ($attempt = 1; $attempt -le [Math]::Max(1, $MaxAttempts); $attempt++) {
  try {
    $req = [System.Net.HttpWebRequest]::Create($PaperclipHealthUrl)
    $req.Method = 'GET'
    $req.Timeout = [Math]::Max(1, $PrecheckTimeoutSec) * 1000
    $req.ReadWriteTimeout = [Math]::Max(1, $PrecheckTimeoutSec) * 1000
    $req.Accept = 'application/json'
    $resp = $req.GetResponse()
    $code = [int]$resp.StatusCode
    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $raw = $reader.ReadToEnd()
    $reader.Close()
    $resp.Close()
    if ($code -ge 200 -and $code -lt 300 -and $raw -match '"status"\s*:\s*"ok"') {
      $precheckOk = $true
      break
    }
    $precheckErr = "HTTP $code"
  } catch {
    $precheckErr = $_.Exception.Message
  }
  if ($attempt -lt $MaxAttempts) {
    Start-Sleep -Milliseconds (Get-Random -Minimum 250 -Maximum 850)
  }
}

if (-not $precheckOk) {
  Write-Output "Paperclip fast health precheck failed ($PaperclipHealthUrl -> $precheckErr)"
  Write-Output 'RED ALERT: Paperclip access failed on at least one check.'
  exit 1
}

# Exercise both configured MCP routes without performing any Paperclip writes.
$probe = @'
const cloud=process.platform==='linux';
const home=cloud?'/opt/data':'C:/Users/joshs/AppData/Local/hermes';
const dependencyDir=cloud?'/opt/data/paperclip-mcp':'C:/Users/joshs/.paperclip/runtime';
const launcher=cloud?'/opt/data/paperclip-mcp/launch.mjs':'C:/Users/joshs/.gemini/config/launch-paperclip-mcp.mjs';
const label=cloud?'Hermes Cloud':'Hermes Local';
const {readFile}=await import('node:fs/promises');
const {pathToFileURL}=await import('node:url');
const config=await readFile(home+'/config.yaml','utf8');
const section=config.match(/^  paperclip:\r?\n(?:    [^\r\n]*(?:\r\n|\n|$))+/m)?.[0]??'';
const normalized=section.replaceAll('\\','/');
const enabledSetting=section.match(/^    enabled:[ \t]*(\S+)/m)?.[1];
const configuredUrl=section.match(/^    url:[ \t]*(\S+)/m)?.[1]?.replace(/^['"]|['"]$/g,'')??'';
const usesStdio=normalized.includes(launcher);
const usesHub=!cloud&&/^http:\/\/(?:127\.0\.0\.1|localhost):8746\/paperclip\/hermes\/?$/i.test(configuredUrl);
if ((!usesStdio&&!usesHub)||(enabledSetting!==undefined&&enabledSetting!=='true')) {
  console.log(label+': configured Paperclip launcher missing or disabled');
  process.exit(1);
}
const sdk=pathToFileURL(dependencyDir+'/node_modules/@modelcontextprotocol/sdk/dist/esm/client/').href;
const {Client}=await import(sdk+'index.js');
const {StdioClientTransport}=await import(sdk+'stdio.js');
const localAgentSelector='PAPERCLIP_AGENT_KEY_HERMES_LOCAL';
if (usesStdio && !cloud && !new RegExp('^\\s*- '+localAgentSelector+'\\s*$', 'm').test(section)) {
  console.log(label+': configured Paperclip inbox agent credential selector is missing');
  process.exit(1);
}
const args=cloud?[launcher]:[launcher,'--env-key',localAgentSelector];
let passed=false;
let lastFailure='';
const probeTimeoutMs = cloud ? 15000 : 45000;
for (let attempt=1; attempt<=2 && !passed; attempt++) {
  if (attempt>1) {
    const jitterMs=350+Math.floor(Math.random()*950);
    await new Promise(r=>setTimeout(r,jitterMs));
  }
  const client=new Client({name:'paperclip-connection-probe',version:'1'});
  let childStderr='';
  let transport;
  if (usesHub) {
    const {StreamableHTTPClientTransport}=await import(sdk+'streamableHttp.js');
    transport=new StreamableHTTPClientTransport(new URL(configuredUrl));
  } else {
    transport=new StdioClientTransport({command:process.execPath,args,stderr:'pipe'});
    transport.stderr?.on('data',d=>{if(childStderr.length<600){childStderr+=String(d);}});
  }
  try {
    await client.connect(transport,{timeout:probeTimeoutMs});
    const toolsResp=await client.listTools(undefined,{timeout:probeTimeoutMs});
    if (!Array.isArray(toolsResp?.tools)||toolsResp.tools.length===0) {
      lastFailure=label+': Paperclip MCP tools/list returned no tools';
      continue;
    }
    const request=cloud
      ? {name:'paperclipListIssues',arguments:{assigneeAgentId:'c0ae8356-0fcb-4a9e-b0ee-261aac71383c',limit:3}}
      : {name:'paperclipInboxLite',arguments:{}};
    const read=cloud?'assigned-issues read':'inbox read';
    const result=await client.callTool(request,undefined,{timeout:probeTimeoutMs});
    const data=JSON.parse(result.content?.find(block=>block.type==='text')?.text??'null');
    if(result.isError||!Array.isArray(data)) {
      const status=Number.isInteger(data?.status)?data.status:null;
      lastFailure=label+': Paperclip rejected the '+read+(status?' (HTTP '+status+')':' or returned unexpected data');
    } else {
      console.log(label+': authenticated Paperclip '+read+' passed');
      passed=true;
    }
  } catch(error) {
    const pcpPrefix='pcp'+'_';
    const pcpRe=new RegExp(pcpPrefix+'[A-Za-z0-9_-]+','g');
    const bearerRe=new RegExp('Bear'+'er\\s+\\S+','gi');
    const sanitized=childStderr.replace(pcpRe,pcpPrefix+'[REDACTED]').replace(bearerRe,'Bear'+'er [REDACTED]').replace(/[\r\n]+/g,' ').trim().slice(0,200);
    const suffix=sanitized?` [${sanitized}]`:'';
    lastFailure=label+': Paperclip MCP connection or project read failed ('+(Number.isInteger(error.code)?error.code:error.name)+')'+suffix;
  } finally {
    try { await client.close(); } catch {}
  }
}
if (!passed) {
  console.log(lastFailure||(label+': Paperclip MCP probe failed'));
  process.exitCode=1;
}
'@

$node = 'C:/Program Files/nodejs/node.exe'
$probe | & $node --input-type=module
$localResult = $LASTEXITCODE

$cloudResult = 1
for ($cAttempt = 1; $cAttempt -le [Math]::Max(1, $MaxAttempts); $cAttempt++) {
  if ($cAttempt -gt 1) {
    Start-Sleep -Milliseconds (Get-Random -Minimum 400 -Maximum 1400)
  }
  $probe | & ssh.exe -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 hermes-cloud 'timeout 35 /usr/local/bin/node --input-type=module'
  $cloudResult = $LASTEXITCODE
  if ($cloudResult -eq 0) { break }
}

$guardLog = 'C:/Users/joshs/AppData/Local/hermes/logs/agent.log'
$recent = Get-Content -LiteralPath $guardLog -Tail 3000 -ErrorAction SilentlyContinue
$lastGuardError = $recent | Where-Object { $_ -match 'Tool mcp__paperclip__\S+ returned error .*failed closed: timed out' } | Select-Object -Last 1
if ($lastGuardError -match '^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}') {
    $when = [datetime]::ParseExact($Matches[0], 'yyyy-MM-dd HH:mm:ss', [cultureinfo]::InvariantCulture)
    if ($when -gt (Get-Date).AddMinutes(-15)) {
        Write-Output "Hermes Local: its pre-tool guard blocked a Paperclip call at $when; the direct MCP probe does not exercise that guard."
        $localResult = 1
    }
}
if ($localResult -ne 0 -or $cloudResult -ne 0) {
    Write-Output 'RED ALERT: Paperclip access failed on at least one check.'
    exit 1
}
