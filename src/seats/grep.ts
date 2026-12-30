// Searches with an expression a model wrote. Some of those never finish, and one
// that runs in this thread cannot be stopped, so it gets a thread that can.
const LIMIT_MS = 5_000

const WORKER = String.raw`onmessage = ({ data: { source, files, most } }) => {
  let pattern
  try {
    pattern = new RegExp(source)
  } catch (error) {
    return postMessage(error.message)
  }
  const hits = []
  for (const { path, body } of files) {
    for (const [i, line] of body.split("\n").entries())
      if (pattern.test(line)) hits.push(path + ":" + (i + 1) + ": " + line.trim().slice(0, 200))
    if (hits.length > most) break
  }
  postMessage(hits)
}`

/** Lines that match, as `path:line: text`. Stops soon after `most`. */
export async function grep(source: string, files: { path: string; body: string }[], most: number): Promise<string[]> {
  const url = URL.createObjectURL(new Blob([WORKER], { type: "text/javascript" }))
  const worker = new Worker(url)
  let timer: Timer | undefined
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("That expression takes too long. Write a simpler one.")), LIMIT_MS)
      worker.onmessage = ({ data }) => (typeof data === "string" ? reject(new Error(data)) : resolve(data))
      worker.onerror = ({ message }) => reject(new Error(message))
      worker.postMessage({ source, files, most })
    })
  } finally {
    clearTimeout(timer)
    worker.terminate()
    URL.revokeObjectURL(url)
  }
}
