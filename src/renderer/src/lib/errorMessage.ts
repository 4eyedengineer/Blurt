const IPC_PREFIX = /^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/

/**
 * The text to show for a failure. A rejected `ipcRenderer.invoke` arrives as
 * "Error invoking remote method '<channel>': Error: <message>"; the prefix is
 * plumbing, so only the main process's own message is kept.
 */
export function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(IPC_PREFIX, '')
}
