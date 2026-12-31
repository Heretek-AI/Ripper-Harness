// Runs inside the sandbox: a local port that leads to the tap's socket, then opencode with the message.
Bun.serve({
  port: 4010,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(request) {
    const answer = await fetch(`http://tap${new URL(request.url).pathname}`, {
      unix: "/tap/s",
      method: request.method,
      headers: request.headers,
      body: request.method === "POST" ? await request.arrayBuffer() : undefined,
      signal: request.signal,
      timeout: false,
    } as RequestInit)
    const type = answer.headers.get("content-type") ?? "application/json"
    return new Response(answer.body, { status: answer.status, headers: { "content-type": type } })
  },
})
const opencode = "/opt/ocli/node_modules/@opencode/cli-linux-x64/bin/opencode"
const flags = ["--standalone", "--auto", "--format", "json", "--title", "audit"]
const run = Bun.spawn([opencode, "run", ...flags, await Bun.file("/run-in/prompt.md").text()], {
  cwd: "/work/repo",
  stdin: "ignore",
  stdout: "inherit",
  stderr: "inherit",
})
process.exit(await run.exited)

export {}
