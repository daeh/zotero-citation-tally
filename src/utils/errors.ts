// Avoid instanceof checks because Zotero errors can originate in another JavaScript realm.
function getErrorStringProperty(error: unknown, property: 'message' | 'name' | 'stack'): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined

  try {
    const value: unknown = Reflect.get(error, property)
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

export function getErrorName(error: unknown): string | undefined {
  return getErrorStringProperty(error, 'name')
}

export function isErrorNamed(error: unknown, name: string): boolean {
  return getErrorName(error) === name
}

export function getErrorMessage(error: unknown): string {
  const message = getErrorStringProperty(error, 'message')
  if (message !== undefined) return message

  try {
    return String(error)
  } catch {
    return 'Unknown error'
  }
}

/** Keep the Gecko bundle location without logging item fields, request URLs, or credentials. */
export function describeUpdateError(error: unknown): string {
  const name = getErrorName(error) ?? 'Error'
  const stack = getErrorStringProperty(error, 'stack')
  const location = stack?.match(/citationtally\.js:\d+(?::\d+)?/i)?.[0]
  return location ? name + ' at ' + location : name
}
