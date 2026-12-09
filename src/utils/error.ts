export function formatError(error: unknown): string {
  let message = String(error)
  let pattern = 'Error: '
  let index = message.indexOf(pattern)
  if (index !== -1) {
    message = message.slice(index + pattern.length)
  }
  return message
}
