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
  for (const { path, body } of files)
    for (const [i, line] of body.split("\n").entries())
      if (pattern.test(line) && hits.push(path + ":" + (i + 1) + ": " + line.trim().slice(0, 200)) > most)
        return postMessage(hits)
  postMessage(hits)
}`

type Batch = { path: string; body: string }[]

/** Lines that match, as `path:line: text`. One more than `most` says that there are more. */
export async function grep(source: string, batches: AsyncIterable<Batch>, most: number): Promise<string[]> {
  const url = URL.createObjectURL(new Blob([WORKER], { type: "text/javascript" }))
  const worker = new Worker(url)
  let late = () => {}
  const timer = setTimeout(() => late(), LIMIT_MS)
  const search = (files: Batch, most: number) =>
    new Promise<string[]>((resolve, reject) => {
      late = () => reject(new Error("That expression takes too long. Write a simpler one."))
      worker.onmessage = ({ data }) => (typeof data === "string" ? reject(new Error(data)) : resolve(data))
      worker.onerror = ({ message }) => reject(new Error(message))
      worker.postMessage({ source, files, most })
    })
  const hits: string[] = []
  try {
    for await (const files of batches) {
      hits.push(...(await search(files, most - hits.length)))
      if (hits.length > most) break
    }
    return hits
  } finally {
    clearTimeout(timer)
    worker.terminate()
    URL.revokeObjectURL(url)
  }
}
