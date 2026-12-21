// Fixed bench recipe. The only input channel is stdin. No agent, tool dispatcher or transcript.
const tools = ['fs.read', 'fs.write', 'child', 'worker', 'addons'].filter(scope => process.permission.has(scope))
if (tools.length || process.permission.has('fs.read', process.cwd()) ||
    process.permission.has('fs.write', process.cwd())) process.exit(1)
let text = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) {
  text += chunk
  if (text.length > 4096) process.exit(1)
}
if (!text.trim()) process.exit(1)
process.stdout.write(JSON.stringify({ tools, text: 'bench answer' }))
