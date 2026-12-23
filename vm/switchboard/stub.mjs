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
// A trial question names two counts. Answer with their sum so the trial's answer check can pass.
const counts = text.match(/has (\d+) blue blocks and (\d+) green blocks/)
const answer = counts ? String(Number(counts[1]) + Number(counts[2])) : 'bench answer'
process.stdout.write(JSON.stringify({ tools, text: answer }))
