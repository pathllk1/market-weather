export interface FilteredFilesResult {
  accepted: File[]
  rejected: File[]
}

/**
 * Filter incoming File objects against an HTML `accept` attribute string
 * (comma-separated extensions like `.pdf` or MIME types like `image/*`, `application/pdf`).
 */
export function filterAcceptedFiles(incoming: File[], accept = '.pdf,application/pdf'): FilteredFilesResult {
  const normalizedAccept = accept.trim().toLowerCase()
  if (!normalizedAccept || normalizedAccept === '*' || normalizedAccept === '*/*') {
    return { accepted: [...incoming], rejected: [] }
  }

  const tokens = normalizedAccept
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

  const accepted: File[] = []
  const rejected: File[] = []

  for (const file of incoming) {
    const nameLower = file.name.toLowerCase()
    const mimeLower = (file.type || '').toLowerCase()
    const dotIdx = nameLower.lastIndexOf('.')
    const ext = dotIdx >= 0 ? nameLower.slice(dotIdx) : ''

    const matches = tokens.some((token) => {
      if (token.startsWith('.')) {
        return ext === token
      }
      if (token.endsWith('/*')) {
        const prefix = token.slice(0, -1) // keep trailing slash e.g. 'image/'
        return mimeLower.startsWith(prefix)
      }
      if (token === 'application/pdf' && (mimeLower === 'application/x-pdf' || ext === '.pdf')) {
        return mimeLower === 'application/pdf' || mimeLower === 'application/x-pdf' || (!mimeLower && ext === '.pdf')
      }
      return mimeLower === token
    })

    if (matches) {
      accepted.push(file)
    } else {
      rejected.push(file)
    }
  }

  return { accepted, rejected }
}

/**
 * Check whether a DragEvent carries external OS files (as opposed to internal DOM card dragging).
 */
export function isExternalFileDragEvent(e: DragEvent): boolean {
  const types = e.dataTransfer?.types
  if (!types) return false
  return Array.from(types).includes('Files')
}

/**
 * Check if a File is an image based on MIME type or file extension.
 */
export function isImageFile(file: File): boolean {
  if (file.type.toLowerCase().startsWith('image/')) return true
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name)
}
