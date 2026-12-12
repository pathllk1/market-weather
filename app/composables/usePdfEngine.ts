import { ref } from 'vue'
import { PDFDocument, PDFDict, PDFRef, PDFName, PDFRawStream, PDFArray, PDFNumber, rgb, degrees, StandardFonts } from 'pdf-lib'
import { getDocumentProxy, getResolvedPDFJS, renderPageAsImage, extractTextItems } from 'unpdf'
import ExcelJS from 'exceljs'
import { Document, Paragraph, TextRun, Table, TableRow, TableCell, HeadingLevel, WidthType, BorderStyle, AlignmentType, PageBreak, Packer } from 'docx'
import JSZip from 'jszip'

export interface PageThumbnail {
  pageNumber: number
  rotation: number
  isDeleted: boolean
  dataUrl?: string
}

export interface PdfFileItem {
  id: string
  file: File
  name: string
  sizeFormatted: string
  numPages: number
  thumbnailUrl?: string
  rotation: number
}

export interface WatermarkOptions {
  text: string
  opacity?: number
  angle?: number
  fontSize?: number
  color?: { r: number; g: number; b: number }
}

export interface PageNumberOptions {
  position?: 'bottom-center' | 'bottom-right' | 'bottom-left' | 'top-right'
  format?: 'number' | 'page_of_total'
  fontSize?: number
}

export interface CompressOptions {
  tier: 'lossless' | 'balanced' | 'extreme'
}

export interface CompressResult {
  bytes: Uint8Array
  originalSize: number
  compressedSize: number
  ratioPercent: number
  savingsFormatted: string
}

export interface PdfToImageOptions {
  format: 'png' | 'jpeg' | 'webp'
  dpiScale: number // 1 = 72-96 DPI, 2 = 150 DPI Retina, 3 = 300 DPI Print
  selectedPages?: number[]
}

export interface PageImageOutput {
  pageNumber: number
  filename: string
  dataUrl: string
  blob: Blob
  sizeFormatted: string
}

export interface PdfToImageResult {
  images: PageImageOutput[]
  zipBlob?: Blob
  zipFilename?: string
}

export interface PdfToExcelOptions {
  format?: 'xlsx' | 'csv'
  sheetMode?: 'multi_sheet' | 'single_sheet'
  tableOnly?: boolean
}

export interface PdfToExcelResult {
  data: Uint8Array | string
  filename: string
  rowCount: number
  colCount: number
  tableCount: number
  previewRows?: (string | number)[][]
}

export interface PdfToWordOptions {
  preservePageBreaks?: boolean
}

export interface PdfToWordResult {
  blob: Blob
  filename: string
  paragraphsCount: number
  tablesCount: number
  headingsCount: number
}

export function usePdfEngine() {
  const isProcessing = ref(false)
  const progressPercent = ref(0)
  const statusMessage = ref('')
  const errorMessage = ref<string | null>(null)

  const MAX_CANVAS_DIM = 4096
  const MAX_CANVAS_PIXELS = 12_000_000

  function normalizeRotation(angle: number): number {
    return (((angle % 360) + 360) % 360)
  }

  function computeSafeRenderScale(baseWidth: number, baseHeight: number, targetScale: number): number {
    const w = Math.max(1, baseWidth)
    const h = Math.max(1, baseHeight)
    const maxDimScale = Math.min(MAX_CANVAS_DIM / w, MAX_CANVAS_DIM / h)
    const maxAreaScale = Math.sqrt(MAX_CANVAS_PIXELS / (w * h))
    return Math.max(0.1, Math.min(targetScale, maxDimScale, maxAreaScale))
  }

  async function loadEditablePdf(buffer: Uint8Array, operationLabel: string): Promise<PDFDocument> {
    if (buffer.byteLength === 0) {
      throw new Error('The selected PDF file is empty (0 bytes).')
    }
    const doc = await PDFDocument.load(buffer, { ignoreEncryption: true })
    if (doc.isEncrypted) {
      throw new Error(`Cannot ${operationLabel}: encrypted or password-protected PDFs cannot be modified directly without corrupting content.`)
    }
    return doc
  }

  // 1. Merge Multiple PDFs into a single document
  async function mergePdfs(files: Array<File | { file: File; rotation?: number }>): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 5
    statusMessage.value = 'Initializing unified document...'

    try {
      const mergedDoc = await PDFDocument.create()

      for (let i = 0; i < files.length; i++) {
        const entry = files[i]!
        const file = entry instanceof File ? entry : entry.file
        const extraRotation = entry instanceof File ? 0 : (entry.rotation || 0)

        statusMessage.value = `Importing ${file.name} (${i + 1}/${files.length})...`
        const buffer = new Uint8Array(await file.arrayBuffer())
        const srcDoc = await loadEditablePdf(buffer, `merge "${file.name}"`)
        const copiedPages = await mergedDoc.copyPages(srcDoc, srcDoc.getPageIndices())
        copiedPages.forEach((page) => {
          if (extraRotation !== 0) {
            const currentRotation = page.getRotation().angle
            page.setRotation(degrees(normalizeRotation(currentRotation + extraRotation)))
          }
          mergedDoc.addPage(page)
        })
        progressPercent.value = Math.round(((i + 1) / files.length) * 85)
      }

      statusMessage.value = 'Finalizing merged document...'
      const output = await mergedDoc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Merge failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 2. Split PDF by specific page ranges (e.g., "1-3, 5, 7-10")
  async function splitPdf(file: File, pageRangeStr: string): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 10
    statusMessage.value = 'Parsing page selection...'

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const srcDoc = await loadEditablePdf(buffer, 'split this PDF')
      const newDoc = await PDFDocument.create()
      const totalPages = srcDoc.getPageCount()

      const targetIndices = parsePageRange(pageRangeStr, totalPages)
      if (targetIndices.length === 0) {
        throw new Error('No valid pages selected in the specified range')
      }

      statusMessage.value = `Extracting ${targetIndices.length} pages...`
      const copiedPages = await newDoc.copyPages(srcDoc, targetIndices)
      copiedPages.forEach(page => newDoc.addPage(page))
      progressPercent.value = 80

      statusMessage.value = 'Rendering new split PDF...'
      const output = await newDoc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Split failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 3. Rotate specific pages or entire document
  async function rotatePdf(file: File, pageRotations: Map<number, number>): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 15
    statusMessage.value = 'Loading document for rotation...'

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const doc = await loadEditablePdf(buffer, 'rotate this PDF')
      const pages = doc.getPages()

      statusMessage.value = 'Applying orientation adjustments...'
      pages.forEach((page, idx) => {
        const pageNumber = idx + 1
        const deltaRotation = pageRotations.get(pageNumber) || 0
        if (deltaRotation !== 0) {
          const currentRotation = page.getRotation().angle
          page.setRotation(degrees(normalizeRotation(currentRotation + deltaRotation)))
        }
      })
      progressPercent.value = 75

      statusMessage.value = 'Saving rotated document...'
      const output = await doc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Rotation failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 3b. Organize: Sort/Reorder, Rotate, and Exclude Pages visually
  async function organizePdf(
    file: File,
    orderedPages: { pageNumber: number; rotation: number; isDeleted: boolean }[]
  ): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 15
    statusMessage.value = 'Loading document pages for reorganization...'

    try {
      const activePages = orderedPages.filter(p => !p.isDeleted)
      if (activePages.length === 0) {
        throw new Error('At least one page must remain in the document.')
      }

      const buffer = new Uint8Array(await file.arrayBuffer())
      const srcDoc = await loadEditablePdf(buffer, 'organize this PDF')
      const newDoc = await PDFDocument.create()

      statusMessage.value = `Assembling ${activePages.length} pages in custom order...`
      const pageIndices = activePages.map(p => p.pageNumber - 1)
      const copiedPages = await newDoc.copyPages(srcDoc, pageIndices)

      copiedPages.forEach((page, idx) => {
        const rot = activePages[idx]?.rotation || 0
        if (rot !== 0) {
          const currentRotation = page.getRotation().angle
          page.setRotation(degrees(normalizeRotation(currentRotation + rot)))
        }
        newDoc.addPage(page)
      })

      progressPercent.value = 85
      statusMessage.value = 'Finalizing organized document...'
      const output = await newDoc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Organize failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 4. Remove selected pages from PDF
  async function removePages(file: File, pageIndicesToRemove: number[]): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 20
    statusMessage.value = 'Loading document pages...'

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const doc = await loadEditablePdf(buffer, 'remove pages from this PDF')
      const totalPages = doc.getPageCount()

      // Sort descending so indices do not shift while deleting
      const toRemoveSorted = [...new Set(pageIndicesToRemove)].sort((a, b) => b - a)

      if (toRemoveSorted.length >= totalPages) {
        throw new Error('Cannot remove all pages from a document. At least one page must remain.')
      }

      statusMessage.value = `Removing ${toRemoveSorted.length} selected pages...`
      for (const idx of toRemoveSorted) {
        if (idx >= 0 && idx < totalPages) {
          doc.removePage(idx)
        }
      }
      progressPercent.value = 75

      statusMessage.value = 'Rebuilding trimmed document...'
      const output = await doc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Remove pages failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 5. Watermark PDF with custom security text
  async function watermarkPdf(file: File, options: WatermarkOptions): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 15
    statusMessage.value = 'Preparing watermark overlay...'

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const doc = await loadEditablePdf(buffer, 'watermark this PDF')
      const font = await doc.embedFont(StandardFonts.HelveticaBold)
      const pages = doc.getPages()

      const text = options.text || 'CONFIDENTIAL'
      const opacity = options.opacity ?? 0.25
      const angleDeg = options.angle ?? -45
      const angle = degrees(angleDeg)
      const angleRad = (angleDeg * Math.PI) / 180
      const fontSize = options.fontSize ?? 48
      const color = options.color
        ? rgb(options.color.r / 255, options.color.g / 255, options.color.b / 255)
        : rgb(0.8, 0.2, 0.2) // Red tint default

      const textWidth = font.widthOfTextAtSize(text, fontSize)
      const textHeight = font.heightAtSize(fontSize)
      const cosA = Math.cos(angleRad)
      const sinA = Math.sin(angleRad)

      statusMessage.value = `Watermarking ${pages.length} pages...`
      pages.forEach((page, idx) => {
        const { width, height } = page.getSize()
        // Center rotated text bounding center onto page center
        const x = width / 2 - ((textWidth / 2) * cosA - (textHeight / 2) * sinA)
        const y = height / 2 - ((textWidth / 2) * sinA + (textHeight / 2) * cosA)

        page.drawText(text, {
          x,
          y,
          size: fontSize,
          font,
          color,
          opacity,
          rotate: angle
        })
        progressPercent.value = Math.round(15 + ((idx + 1) / pages.length) * 70)
      })

      statusMessage.value = 'Finalizing watermarked PDF...'
      const output = await doc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Watermark failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 6. Dynamic Page Numbering Insertion
  async function addPageNumbers(file: File, options: PageNumberOptions): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 15
    statusMessage.value = 'Preparing page counter...'

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const doc = await loadEditablePdf(buffer, 'add page numbers to this PDF')
      const font = await doc.embedFont(StandardFonts.Helvetica)
      const pages = doc.getPages()
      const totalPages = pages.length
      const fontSize = options.fontSize || 9

      statusMessage.value = `Inserting numbers across ${totalPages} pages...`
      pages.forEach((page, idx) => {
        const pageNum = idx + 1
        const label = options.format === 'number'
          ? `${pageNum}`
          : `Page ${pageNum} of ${totalPages}`

        const textWidth = font.widthOfTextAtSize(label, fontSize)
        const { width, height } = page.getSize()

        let x = (width - textWidth) / 2
        let y = 20 // bottom padding

        if (options.position === 'bottom-right') {
          x = width - textWidth - 30
        } else if (options.position === 'bottom-left') {
          x = 30
        } else if (options.position === 'top-right') {
          x = width - textWidth - 30
          y = height - 25
        }

        page.drawText(label, {
          x,
          y,
          size: fontSize,
          font,
          color: rgb(0.3, 0.3, 0.3)
        })
        progressPercent.value = Math.round(15 + (pageNum / totalPages) * 70)
      })

      statusMessage.value = 'Saving numbered document...'
      const output = await doc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Page numbering failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // Convert non-PNG/JPG image (e.g. WebP) to PNG bytes via browser canvas
  async function transcodeImageToPngBytes(file: File): Promise<ArrayBuffer> {
    const bitmap = await createImageBitmap(file)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, bitmap.width)
    canvas.height = Math.max(1, bitmap.height)
    try {
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        throw new Error(`Failed to create 2D canvas context for ${file.name}`)
      }
      ctx.drawImage(bitmap, 0, 0)
      return await canvasToArrayBuffer(canvas, 'image/png', 1)
    } finally {
      bitmap.close()
      canvas.width = 0
      canvas.height = 0
    }
  }

  // 7. Convert Multiple Images to Single Consolidated PDF
  async function imagesToPdf(imageFiles: Array<File | { file: File; rotation?: number }>): Promise<Uint8Array> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 10
    statusMessage.value = 'Initializing image compilation...'

    try {
      const doc = await PDFDocument.create()

      for (let i = 0; i < imageFiles.length; i++) {
        const entry = imageFiles[i]!
        const f = entry instanceof File ? entry : entry.file
        const rotation = entry instanceof File ? 0 : normalizeRotation(entry.rotation || 0)

        statusMessage.value = `Converting ${f.name} (${i + 1}/${imageFiles.length})...`
        const nameLower = f.name.toLowerCase()
        const mimeLower = f.type.toLowerCase()

        let image
        if (mimeLower === 'image/jpeg' || mimeLower === 'image/jpg' || nameLower.endsWith('.jpg') || nameLower.endsWith('.jpeg')) {
          try {
            const buffer = await f.arrayBuffer()
            image = await doc.embedJpg(buffer)
          } catch {
            const pngBytes = await transcodeImageToPngBytes(f)
            image = await doc.embedPng(pngBytes)
          }
        } else if (mimeLower === 'image/png' || nameLower.endsWith('.png')) {
          try {
            const buffer = await f.arrayBuffer()
            image = await doc.embedPng(buffer)
          } catch {
            const pngBytes = await transcodeImageToPngBytes(f)
            image = await doc.embedPng(pngBytes)
          }
        } else {
          // WebP, GIF, BMP, etc. -> transcode cleanly to PNG
          const pngBytes = await transcodeImageToPngBytes(f)
          image = await doc.embedPng(pngBytes)
        }

        const page = doc.addPage([image.width, image.height])
        page.drawImage(image, {
          x: 0,
          y: 0,
          width: image.width,
          height: image.height
        })
        if (rotation !== 0) {
          page.setRotation(degrees(rotation))
        }
        progressPercent.value = Math.round(((i + 1) / imageFiles.length) * 85)
      }

      statusMessage.value = 'Finalizing document...'
      const output = await doc.save({ useObjectStreams: true })
      progressPercent.value = 100
      return output
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Image conversion failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // Memory Helpers: Convert canvas without network fetch() to preserve strict Content-Security-Policy
  function canvasToBlob(canvas: HTMLCanvasElement, mimeType = 'image/jpeg', quality = 0.8): Promise<Blob> {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob && blob.size > 0) {
            resolve(blob)
          } else {
            try {
              const dataUrl = canvas.toDataURL(mimeType, quality)
              const commaIdx = dataUrl.indexOf(',')
              const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : ''
              if (!base64) {
                reject(new Error('Canvas encoding produced empty output (canvas dimensions may exceed browser limits).'))
                return
              }
              const binaryString = atob(base64)
              const len = binaryString.length
              if (len === 0) {
                reject(new Error('Canvas encoding produced 0 bytes.'))
                return
              }
              const bytes = new Uint8Array(len)
              for (let i = 0; i < len; i++) {
                bytes[i] = binaryString.charCodeAt(i)
              }
              resolve(new Blob([bytes], { type: mimeType }))
            } catch (err) {
              reject(err)
            }
          }
        },
        mimeType,
        quality
      )
    })
  }

  async function canvasToArrayBuffer(canvas: HTMLCanvasElement, mimeType = 'image/jpeg', quality = 0.8): Promise<ArrayBuffer> {
    const blob = await canvasToBlob(canvas, mimeType, quality)
    return await blob.arrayBuffer()
  }

  async function transformStreamBytes(
    input: Uint8Array,
    mode: 'deflate' | 'inflate'
  ): Promise<Uint8Array | null> {
    const StreamCtor = mode === 'deflate'
      ? (typeof CompressionStream !== 'undefined' ? CompressionStream : null)
      : (typeof DecompressionStream !== 'undefined' ? DecompressionStream : null)
    if (!StreamCtor) return null

    try {
      const cs = new StreamCtor('deflate')
      const reader = cs.readable.getReader()
      const writer = cs.writable.getWriter()

      // Read concurrently with writing to avoid TransformStream backpressure deadlock on streams >64KB
      const readPromise = (async () => {
        const chunks: Uint8Array[] = []
        let totalLen = 0
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) {
            chunks.push(value)
            totalLen += value.byteLength
          }
        }
        const result = new Uint8Array(totalLen)
        let offset = 0
        for (const chunk of chunks) {
          result.set(chunk, offset)
          offset += chunk.byteLength
        }
        return result
      })()

      const writePromise = (async () => {
        try {
          await writer.write(input.slice())
          await writer.close()
        } catch (err) {
          await reader.cancel(err).catch(() => {})
          throw err
        }
      })()

      const [result] = await Promise.all([readPromise, writePromise])
      return result
    } catch {
      return null
    }
  }

  function getSingleFilterName(dict: PDFRawStream['dict'], context: PDFDocument['context']): PDFName | null {
    const rawFilter = context.lookup(dict.get(PDFName.of('Filter')))
    if (rawFilter instanceof PDFName) return rawFilter
    if (rawFilter instanceof PDFArray && rawFilter.size() === 1) {
      const first = context.lookup(rawFilter.get(0))
      return first instanceof PDFName ? first : null
    }
    return null
  }

  function getColorSpaceChannels(dict: PDFRawStream['dict'], context: PDFDocument['context']): 1 | 3 | null {
    const cs = context.lookup(dict.get(PDFName.of('ColorSpace')))
    if (cs === PDFName.of('DeviceRGB')) return 3
    if (cs === PDFName.of('DeviceGray')) return 1
    if (cs instanceof PDFArray && cs.size() >= 2 && context.lookup(cs.get(0)) === PDFName.of('ICCBased')) {
      const iccStream = context.lookup(cs.get(1))
      if (iccStream instanceof PDFRawStream) {
        const nObj = iccStream.dict.get(PDFName.of('N'))
        if (nObj instanceof PDFNumber) {
          const n = nObj.asNumber()
          if (n === 1 || n === 3) return n
        }
      }
    }
    return null
  }

  async function recompressImageStream(
    obj: PDFRawStream,
    context: PDFDocument['context'],
    maxDim: number,
    quality: number
  ): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
    if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') return null

    const dict = obj.dict
    if (
      dict.has(PDFName.of('SMask'))
      || dict.has(PDFName.of('Mask'))
      || dict.get(PDFName.of('ImageMask')) === context.obj(true)
      || dict.has(PDFName.of('Decode'))
    ) {
      return null
    }

    const filterName = getSingleFilterName(dict, context)
    const channels = getColorSpaceChannels(dict, context)
    if (!channels) return null

    const widthObj = context.lookup(dict.get(PDFName.of('Width')))
    const heightObj = context.lookup(dict.get(PDFName.of('Height')))
    const origW = widthObj instanceof PDFNumber ? widthObj.asNumber() : 0
    const origH = heightObj instanceof PDFNumber ? heightObj.asNumber() : 0
    if (origW <= 0 || origH <= 0) return null

    // Skip tiny icons/spacers that won't save meaningful space
    if (obj.contents.byteLength < 4096) return null

    let bitmap: ImageBitmap | null = null
    try {
      if (filterName === PDFName.of('DCTDecode')) {
        const blob = new Blob([obj.contents.slice()], { type: 'image/jpeg' })
        bitmap = await createImageBitmap(blob)
      } else if (filterName === PDFName.of('FlateDecode') && !dict.has(PDFName.of('DecodeParms'))) {
        const bpcObj = context.lookup(dict.get(PDFName.of('BitsPerComponent')))
        const bpc = bpcObj instanceof PDFNumber ? bpcObj.asNumber() : 8
        if (bpc !== 8) return null

        const rawPixels = await transformStreamBytes(obj.contents, 'inflate')
        if (!rawPixels || rawPixels.byteLength !== origW * origH * channels) return null

        const rgba = new Uint8ClampedArray(origW * origH * 4)
        if (channels === 3) {
          for (let i = 0, j = 0; i < rawPixels.byteLength; i += 3, j += 4) {
            rgba[j] = rawPixels[i]!
            rgba[j + 1] = rawPixels[i + 1]!
            rgba[j + 2] = rawPixels[i + 2]!
            rgba[j + 3] = 255
          }
        } else {
          for (let i = 0, j = 0; i < rawPixels.byteLength; i++, j += 4) {
            const g = rawPixels[i]!
            rgba[j] = g
            rgba[j + 1] = g
            rgba[j + 2] = g
            rgba[j + 3] = 255
          }
        }
        const imgData = new ImageData(rgba, origW, origH)
        bitmap = await createImageBitmap(imgData)
      } else {
        return null
      }

      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height))
      const targetW = Math.max(1, Math.round(bitmap.width * scale))
      const targetH = Math.max(1, Math.round(bitmap.height * scale))

      const canvas = document.createElement('canvas')
      canvas.width = targetW
      canvas.height = targetH
      const ctx = canvas.getContext('2d')
      if (!ctx) return null

      try {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, targetW, targetH)
        ctx.drawImage(bitmap, 0, 0, targetW, targetH)
        const jpegBuffer = await canvasToArrayBuffer(canvas, 'image/jpeg', quality)
        const jpegBytes = new Uint8Array(jpegBuffer)
        if (jpegBytes.byteLength === 0 || jpegBytes.byteLength >= obj.contents.byteLength * 0.92) {
          return null
        }
        return { bytes: jpegBytes, width: targetW, height: targetH }
      } finally {
        canvas.width = 0
        canvas.height = 0
      }
    } catch {
      return null
    } finally {
      bitmap?.close()
    }
  }

  function hashStreamBytes(buf: Uint8Array): string {
    let h1 = 0x811c9dc5
    let h2 = 0x9e3779b9
    const step = Math.max(1, Math.floor(buf.length / 256))
    for (let i = 0; i < buf.length; i += step) {
      const b = buf[i]!
      h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0
      h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0
    }
    return `${buf.length}:${h1}:${h2}`
  }

  function streamsBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.byteLength !== b.byteLength) return false
    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  function getStreamDictSignature(dict: PDFDict): string {
    const entries: string[] = []
    for (const [k, v] of dict.entries()) {
      if (k === PDFName.of('Length')) continue
      entries.push(`${k.toString()}=${v.toString()}`)
    }
    entries.sort()
    return entries.join('|')
  }

  function rewritePdfRefs(val: unknown, replacements: Map<PDFRef, PDFRef>) {
    if (val instanceof PDFArray) {
      for (let i = 0; i < val.size(); i++) {
        const cur = val.get(i)
        if (cur instanceof PDFRef) {
          const rep = replacements.get(cur)
          if (rep) val.set(i, rep)
        } else {
          rewritePdfRefs(cur, replacements)
        }
      }
    } else if (val instanceof PDFDict) {
      for (const [k, v] of val.entries()) {
        if (v instanceof PDFRef) {
          const rep = replacements.get(v)
          if (rep) val.set(k, rep)
        } else {
          rewritePdfRefs(v, replacements)
        }
      }
    }
  }

  /**
   * Deduplicate identical PDFRawStream objects (e.g. duplicated embedded fonts, CMaps,
   * Form XObjects, ICC profiles across merged documents) in-place.
   */
  async function deduplicatePdfStreams(doc: PDFDocument): Promise<number> {
    let totalRemoved = 0

    for (let pass = 0; pass < 3; pass++) {
      const buckets = new Map<string, { ref: PDFRef; contents: Uint8Array }[]>()
      const replacements = new Map<PDFRef, PDFRef>()

      for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFRawStream && obj.contents.byteLength >= 128) {
          const objType = doc.context.lookup(obj.dict.get(PDFName.of('Type')))
          if (objType === PDFName.of('ObjStm') || objType === PDFName.of('XRef')) continue

          const key = `${hashStreamBytes(obj.contents)}::${getStreamDictSignature(obj.dict)}`
          const list = buckets.get(key) || []
          let matchedRef: PDFRef | null = null
          for (const item of list) {
            if (streamsBytesEqual(item.contents, obj.contents)) {
              matchedRef = item.ref
              break
            }
          }
          if (matchedRef) {
            replacements.set(ref, matchedRef)
          } else {
            list.push({ ref, contents: obj.contents })
            buckets.set(key, list)
          }
        }
      }

      if (replacements.size === 0) break

      for (const [, obj] of doc.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFDict || obj instanceof PDFArray) {
          rewritePdfRefs(obj, replacements)
        } else if (obj instanceof PDFRawStream) {
          rewritePdfRefs(obj.dict, replacements)
        }
      }

      for (const dupRef of replacements.keys()) {
        doc.context.delete(dupRef)
      }

      totalRemoved += replacements.size
      await new Promise(resolve => setTimeout(resolve, 0))
    }

    return totalRemoved
  }

  function getPageVectorBytes(pageNode: PDFDict, context: PDFDocument['context']): number {
    let total = 0
    const contents = context.lookup(pageNode.get(PDFName.of('Contents')))
    if (contents instanceof PDFRawStream) {
      total += contents.contents.byteLength
    } else if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        const part = context.lookup(contents.get(i))
        if (part instanceof PDFRawStream) {
          total += part.contents.byteLength
        }
      }
    }

    const resources = context.lookup(pageNode.get(PDFName.of('Resources')))
    if (resources instanceof PDFDict) {
      const xObjects = context.lookup(resources.get(PDFName.of('XObject')))
      if (xObjects instanceof PDFDict) {
        for (const [, ref] of xObjects.entries()) {
          const xObj = context.lookup(ref)
          if (xObj instanceof PDFRawStream) {
            const subtype = context.lookup(xObj.dict.get(PDFName.of('Subtype')))
            if (subtype === PDFName.of('Form')) {
              total += xObj.contents.byteLength
            }
          }
        }
      }
    }

    return total
  }

  async function compactPdfSmart(
    originalBuffer: Uint8Array,
    options: { recompressImages: boolean; maxImgDim?: number; imageQuality?: number }
  ): Promise<{ bytes: Uint8Array; isEncrypted: boolean }> {
    const loadedDoc = await PDFDocument.load(originalBuffer.slice(), { ignoreEncryption: true })
    if (loadedDoc.isEncrypted) {
      return { bytes: originalBuffer, isEncrypted: true }
    }

    // Rebuild via copyPages to strip bloated StructTreeRoot, PieceInfo, Metadata, Thumbnails, and orphan objects
    let workDoc: PDFDocument = loadedDoc
    try {
      const cleanDoc = await PDFDocument.create()
      const copied = await cleanDoc.copyPages(loadedDoc, loadedDoc.getPageIndices())
      copied.forEach(p => cleanDoc.addPage(p))
      workDoc = cleanDoc
    } catch {
      workDoc = loadedDoc
    }

    // Deduplicate repeated streams (e.g. merged fonts, Form XObjects, CMaps, ICC profiles)
    await deduplicatePdfStreams(workDoc)

    let processed = 0
    for (const [ref, obj] of workDoc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFRawStream) {
        const dict = obj.dict
        const objType = workDoc.context.lookup(dict.get(PDFName.of('Type')))
        if (objType === PDFName.of('ObjStm') || objType === PDFName.of('XRef')) continue

        const subtype = workDoc.context.lookup(dict.get(PDFName.of('Subtype')))
        if (options.recompressImages && subtype === PDFName.of('Image')) {
          const recompressed = await recompressImageStream(
            obj,
            workDoc.context,
            options.maxImgDim ?? 1200,
            options.imageQuality ?? 0.62
          )
          if (recompressed) {
            const newDict = dict.clone(workDoc.context)
            newDict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'))
            newDict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'))
            newDict.set(PDFName.of('BitsPerComponent'), workDoc.context.obj(8))
            newDict.set(PDFName.of('Width'), workDoc.context.obj(recompressed.width))
            newDict.set(PDFName.of('Height'), workDoc.context.obj(recompressed.height))
            newDict.set(PDFName.of('Length'), workDoc.context.obj(recompressed.bytes.byteLength))
            newDict.delete(PDFName.of('DecodeParms'))
            newDict.delete(PDFName.of('Decode'))
            workDoc.context.assign(ref, PDFRawStream.of(newDict, recompressed.bytes))
          }
        } else if (!dict.has(PDFName.of('Filter')) && !dict.has(PDFName.of('DecodeParms')) && obj.contents.byteLength > 64) {
          const deflated = await transformStreamBytes(obj.contents, 'deflate')
          if (deflated && deflated.byteLength > 0 && deflated.byteLength < obj.contents.byteLength) {
            const newDict = dict.clone(workDoc.context)
            newDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'))
            newDict.set(PDFName.of('Length'), workDoc.context.obj(deflated.byteLength))
            workDoc.context.assign(ref, PDFRawStream.of(newDict, deflated))
          }
        }
      }
      processed++
      if (processed % 80 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0))
      }
    }

    const compacted = await workDoc.save({ useObjectStreams: true })
    return {
      bytes: compacted.byteLength > 0 && compacted.byteLength < originalBuffer.byteLength ? compacted : originalBuffer,
      isEncrypted: false
    }
  }

  // 8. Compress PDF (3-Tier Dynamic Engine: Lossless / Balanced / Extreme)
  async function compressPdf(file: File, tier: 'lossless' | 'balanced' | 'extreme' = 'balanced'): Promise<CompressResult> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 10
    statusMessage.value = `Analyzing document structure (${tier} compression)...`

    try {
      const originalBuffer = new Uint8Array(await file.arrayBuffer())
      const originalSize = originalBuffer.byteLength

      if (originalSize === 0) {
        throw new Error('The selected PDF file is empty (0 bytes).')
      }

      if (tier === 'lossless') {
        // Mode 1: Smart Vector Mode - Structural Rebuild + Deduplication + FlateDecode + Object Streams
        statusMessage.value = 'Deduplicating fonts, stripping bloat, and compacting streams...'
        progressPercent.value = 40
        await new Promise(resolve => setTimeout(resolve, 0))
        const { bytes: finalBytes, isEncrypted } = await compactPdfSmart(originalBuffer, { recompressImages: false })
        if (isEncrypted) {
          throw new Error('This PDF is encrypted/protected and cannot be compacted in Smart Vector mode. Please use Balanced or Maximum Upload mode.')
        }
        progressPercent.value = 100

        const compressedSize = finalBytes.byteLength
        const ratioPercent = Math.max(0, Math.round(((originalSize - compressedSize) / originalSize) * 100))
        const savingsFormatted = formatBytes(Math.max(0, originalSize - compressedSize))

        return {
          bytes: finalBytes,
          originalSize,
          compressedSize,
          ratioPercent,
          savingsFormatted
        }
      }

      // Mode 2 & 3: Balanced or Extreme Dynamic Hybrid Optimization
      const maxImgDim = tier === 'balanced' ? 1200 : 800
      const imageQuality = tier === 'balanced' ? 0.62 : 0.38
      const targetScale = tier === 'balanced' ? 1.25 : 0.9
      const rasterQuality = tier === 'balanced' ? 0.60 : 0.35
      const satisfactoryRatio = tier === 'balanced' ? 0.35 : 0.55

      // Phase 1: Deduplicate merged fonts/XObjects, strip bloat, Flate-compress, and recompress embedded images
      statusMessage.value = 'Deduplicating resources and optimizing streams...'
      progressPercent.value = 18
      await new Promise(resolve => setTimeout(resolve, 0))

      let bestBytes: Uint8Array = originalBuffer
      let isEncryptedSource = false
      try {
        const phase1 = await compactPdfSmart(originalBuffer, {
          recompressImages: true,
          maxImgDim,
          imageQuality
        })
        isEncryptedSource = phase1.isEncrypted
        if (!phase1.isEncrypted && phase1.bytes.byteLength > 0 && phase1.bytes.byteLength < bestBytes.byteLength) {
          bestBytes = phase1.bytes
        }
      } catch {
        // Fall through to Phase 2 PDF.js hybrid pass if pdf-lib fails to parse exotic structures
      }

      const phase1Ratio = (originalSize - bestBytes.byteLength) / originalSize
      if (!isEncryptedSource && phase1Ratio >= satisfactoryRatio) {
        progressPercent.value = 100
        const compressedSize = bestBytes.byteLength
        return {
          bytes: bestBytes,
          originalSize,
          compressedSize,
          ratioPercent: Math.max(0, Math.round(((originalSize - compressedSize) / originalSize) * 100)),
          savingsFormatted: formatBytes(Math.max(0, originalSize - compressedSize))
        }
      }

      // Phase 2: Dynamic Cost-Based Hybrid Pass (handles images, heavy vector paths, and font-heavy docs)
      statusMessage.value = 'Probing page weights and compression yield...'
      progressPercent.value = 25
      const proxy = await getDocumentProxy(bestBytes.slice())
      const totalPages = proxy.numPages
      if (totalPages === 0) {
        throw new Error('PDF contains 0 pages.')
      }

      const { OPS } = await getResolvedPDFJS()
      const srcDoc = !isEncryptedSource
        ? await PDFDocument.load(bestBytes.slice(), { ignoreEncryption: true }).catch(() => null)
        : null
      const srcPages = srcDoc ? srcDoc.getPages() : []
      const avgPageBudget = bestBytes.byteLength / totalPages

      async function renderPageToJpeg(page: any, scaleToUse: number, jpegQ: number) {
        const defaultViewport = page.getViewport({ scale: 1.0 })
        const safeScale = computeSafeRenderScale(defaultViewport.width, defaultViewport.height, scaleToUse)
        const viewport = page.getViewport({ scale: safeScale })

        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.floor(viewport.width))
        canvas.height = Math.max(1, Math.floor(viewport.height))
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          throw new Error('Failed to allocate 2D canvas context during compression.')
        }
        try {
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          await page.render({ canvas, canvasContext: ctx, viewport }).promise
          const imgBytes = await canvasToArrayBuffer(canvas, 'image/jpeg', jpegQ)
          if (!imgBytes || imgBytes.byteLength === 0) {
            throw new Error('Failed to encode compressed page image.')
          }
          return {
            width: Math.max(1, defaultViewport.width),
            height: Math.max(1, defaultViewport.height),
            imgBytes
          }
        } finally {
          canvas.width = 0
          canvas.height = 0
        }
      }

      // Dynamic Probe: check up to 5 sample pages to measure whether full-document rasterization
      // actually beats bestBytes (e.g. when embedded fonts or dense vector paths dominate size)
      const sampleCount = Math.min(5, totalPages)
      const sampleIndices = new Set<number>()
      for (let i = 0; i < sampleCount; i++) {
        sampleIndices.add(Math.min(totalPages, Math.max(1, Math.round(1 + (i * (totalPages - 1)) / Math.max(1, sampleCount - 1)))))
      }

      let probeTotalBytes = 0
      const probeCache = new Map<number, { width: number; height: number; imgBytes: ArrayBuffer }>()
      for (const samplePageNum of sampleIndices) {
        const sp = await proxy.getPage(samplePageNum)
        try {
          const rendered = await renderPageToJpeg(sp, targetScale, rasterQuality)
          probeTotalBytes += rendered.imgBytes.byteLength
          probeCache.set(samplePageNum, rendered)
        } finally {
          ;(sp as any).cleanup?.()
        }
      }
      const probeAvgBytes = probeTotalBytes / Math.max(1, sampleIndices.size)
      // If full rasterization itself clearly beats average per-page budget (e.g. heavy fonts/paths), enable full-page mode
      const forceFullRasterization = probeAvgBytes < avgPageBudget * 0.88

      const vectorPageIndices: number[] = []
      const pagePlan: Array<
        | { kind: 'vector'; pageIndex: number }
        | { kind: 'raster'; width: number; height: number; imgBytes: ArrayBuffer }
      > = []
      let accumulatedRasterBytes = 0
      let rasterizedPagesCount = 0
      let abortedEarlyAsLarger = false

      try {
        for (let p = 1; p <= totalPages; p++) {
          statusMessage.value = `Optimizing page ${p} of ${totalPages}...`

          let shouldRasterize = forceFullRasterization
          let pageVectorSize = 0
          if (!shouldRasterize && srcPages[p - 1] && srcDoc) {
            pageVectorSize = getPageVectorBytes(srcPages[p - 1]!.node, srcDoc.context)
            if (pageVectorSize > 24_000) {
              shouldRasterize = true
            }
          }

          let page: any = null
          if (!shouldRasterize) {
            page = await proxy.getPage(p)
            try {
              const opList = await page.getOperatorList()
              shouldRasterize = opList.fnArray.some(
                (fn: number) => fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject
              )
            } catch {
              shouldRasterize = false
            }
          }

          if (!shouldRasterize && srcDoc) {
            vectorPageIndices.push(p - 1)
            pagePlan.push({ kind: 'vector', pageIndex: p - 1 })
            page?.cleanup?.()
            progressPercent.value = Math.round(25 + (p / totalPages) * 60)
            continue
          }

          const cached = probeCache.get(p)
          let rendered: { width: number; height: number; imgBytes: ArrayBuffer }
          if (cached) {
            rendered = cached
            probeCache.delete(p)
            page?.cleanup?.()
          } else {
            if (!page) page = await proxy.getPage(p)
            try {
              rendered = await renderPageToJpeg(page, targetScale, rasterQuality)
            } finally {
              page?.cleanup?.()
            }
          }

          // For heavy vector pages (without forced full-doc rasterization), only keep raster if it actually beats the vector stream size
          if (!forceFullRasterization && pageVectorSize > 0 && rendered.imgBytes.byteLength >= pageVectorSize && srcDoc) {
            vectorPageIndices.push(p - 1)
            pagePlan.push({ kind: 'vector', pageIndex: p - 1 })
            progressPercent.value = Math.round(25 + (p / totalPages) * 60)
            continue
          }

          rasterizedPagesCount++
          accumulatedRasterBytes += rendered.imgBytes.byteLength

          // Strict lower bound: if rasterized image bytes already exceed bestBytes, abort early
          if (accumulatedRasterBytes >= bestBytes.byteLength) {
            abortedEarlyAsLarger = true
            break
          }

          pagePlan.push({
            kind: 'raster',
            width: rendered.width,
            height: rendered.height,
            imgBytes: rendered.imgBytes
          })

          progressPercent.value = Math.round(25 + (p / totalPages) * 60)
        }
      } finally {
        probeCache.clear()
        await (proxy as any).cleanup?.()
        await (proxy as any).destroy?.()
      }

      if (!abortedEarlyAsLarger && rasterizedPagesCount > 0 && pagePlan.length === totalPages) {
        progressPercent.value = 90
        statusMessage.value = 'Assembling optimized document...'
        await new Promise(resolve => setTimeout(resolve, 0))

        const newDoc = await PDFDocument.create()
        const copiedVectorPages = vectorPageIndices.length > 0 && srcDoc
          ? await newDoc.copyPages(srcDoc, vectorPageIndices)
          : []
        let vectorCursor = 0

        for (const item of pagePlan) {
          if (item.kind === 'vector') {
            newDoc.addPage(copiedVectorPages[vectorCursor++]!)
          } else {
            const embedded = await newDoc.embedJpg(item.imgBytes)
            const newPage = newDoc.addPage([item.width, item.height])
            newPage.drawImage(embedded, {
              x: 0,
              y: 0,
              width: item.width,
              height: item.height
            })
          }
        }

        progressPercent.value = 95
        statusMessage.value = 'Finalizing compressed document package...'
        await new Promise(resolve => setTimeout(resolve, 0))
        const phase2Bytes = await newDoc.save({ useObjectStreams: true })

        if (phase2Bytes.byteLength > 0 && phase2Bytes.byteLength < bestBytes.byteLength) {
          bestBytes = phase2Bytes
        }
      }

      progressPercent.value = 100
      const compressedSize = bestBytes.byteLength
      const ratioPercent = Math.max(0, Math.round(((originalSize - compressedSize) / originalSize) * 100))
      const savingsFormatted = formatBytes(Math.max(0, originalSize - compressedSize))

      return {
        bytes: bestBytes,
        originalSize,
        compressedSize,
        ratioPercent,
        savingsFormatted
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `Compression failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 9. PDF to Image Converter (PNG / JPG / WebP + Multi-Page ZIP Bundling)
  async function pdfToImages(file: File, options: PdfToImageOptions): Promise<PdfToImageResult> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 5
    statusMessage.value = 'Preparing PDF rasterization engine...'

    const baseName = file.name.replace(/\.[^/.]+$/, '')
    const format = options.format || 'png'
    const requestedScale = options.dpiScale || 2 // default 150 DPI
    const ext = format === 'jpeg' ? 'jpg' : format

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const proxy = await getDocumentProxy(buffer.slice())
      const totalPages = proxy.numPages

      const targetPages: number[] = options.selectedPages && options.selectedPages.length > 0
        ? options.selectedPages
        : Array.from({ length: totalPages }, (_, i) => i + 1)

      const outputImages: PageImageOutput[] = []

      try {
        for (let i = 0; i < targetPages.length; i++) {
          const pageNum = targetPages[i]!
          statusMessage.value = `Rendering page ${pageNum} (${i + 1}/${targetPages.length}) at ${requestedScale * 75} DPI...`

          const page = await proxy.getPage(pageNum)
          const baseViewport = page.getViewport({ scale: 1.0 })
          const scale = computeSafeRenderScale(baseViewport.width, baseViewport.height, requestedScale)
          const viewport = page.getViewport({ scale })

          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.floor(viewport.width))
          canvas.height = Math.max(1, Math.floor(viewport.height))
          const ctx = canvas.getContext('2d')

          if (!ctx) {
            throw new Error(`Failed to allocate 2D canvas context on page ${pageNum}.`)
          }

          try {
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            await (page as any).render({ canvas, canvasContext: ctx, viewport }).promise

            const mimeType = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg'
            const blob = await canvasToBlob(canvas, mimeType, 0.92)
            const dataUrl = canvas.toDataURL(mimeType, 0.92)

            outputImages.push({
              pageNumber: pageNum,
              filename: `${baseName}_page_${String(pageNum).padStart(2, '0')}.${ext}`,
              dataUrl,
              blob,
              sizeFormatted: formatBytes(blob.size)
            })
          } finally {
            canvas.width = 0
            canvas.height = 0
            ;(page as any).cleanup?.()
          }

          progressPercent.value = Math.round(((i + 1) / targetPages.length) * 85)
        }
      } finally {
        await (proxy as any).cleanup?.()
        await (proxy as any).destroy?.()
      }

      // If more than 1 image, bundle into a ZIP archive
      let zipBlob: Blob | undefined
      let zipFilename: string | undefined

      if (outputImages.length > 1) {
        statusMessage.value = `Bundling ${outputImages.length} images into ZIP package...`
        const zip = new JSZip()
        outputImages.forEach(img => {
          zip.file(img.filename, img.blob)
        })
        zipBlob = await zip.generateAsync({ type: 'blob' })
        zipFilename = `${baseName}_images_${format.toUpperCase()}.zip`
      }

      progressPercent.value = 100
      statusMessage.value = 'Image extraction complete!'

      return {
        images: outputImages,
        zipBlob,
        zipFilename
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `PDF to image failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // --- Advanced 2D Document Layout & Table Geometry Engine ---
  interface LayoutToken {
    str: string
    x: number
    y: number
    width: number
    height: number
    fontSize: number
  }

  interface VisualLine {
    y: number
    fontSize: number
    tokens: { str: string; x: number; width: number; fontSize: number }[]
    fullText: string
  }

  interface LayoutBlock {
    type: 'heading' | 'paragraph' | 'table'
    level?: 1 | 2
    text?: string
    rows?: (string | number)[][]
    columnWidthRatios?: number[]
  }

  function buildVisualLine(rawTokens: LayoutToken[]): VisualLine {
    rawTokens.sort((a, b) => a.x - b.x)

    const merged: { str: string; x: number; width: number; fontSize: number }[] = []
    let current: { str: string; x: number; width: number; fontSize: number } | null = null

    for (const tok of rawTokens) {
      if (!current) {
        current = { str: tok.str, x: tok.x, width: tok.width, fontSize: tok.fontSize || 10 }
      } else {
        const gap = tok.x - (current.x + current.width)
        const mergeThreshold = Math.max(current.fontSize, tok.fontSize || 10) * 0.65
        if (gap <= mergeThreshold) {
          current.str += (gap > 0.5 ? ' ' : '') + tok.str
          current.width = (tok.x + tok.width) - current.x
        } else {
          merged.push(current)
          current = { str: tok.str, x: tok.x, width: tok.width, fontSize: tok.fontSize || 10 }
        }
      }
    }
    if (current) merged.push(current)

    const fullText = merged.map(m => m.str).join(' ')
    const maxFontSize = Math.max(...merged.map(m => m.fontSize), 10)
    const avgY = rawTokens.reduce((sum, t) => sum + t.y, 0) / rawTokens.length

    return {
      y: avgY,
      fontSize: maxFontSize,
      tokens: merged,
      fullText
    }
  }

  function inferTableGrid(lines: VisualLine[]): { rows: (string | number)[][]; columnWidthRatios: number[] } {
    const starts: number[] = []
    for (const line of lines) {
      for (const tok of line.tokens) {
        starts.push(tok.x)
      }
    }
    starts.sort((a, b) => a - b)

    // Cluster starts into canonical column centers (adaptive proximity 24pt)
    const clusters: { center: number; count: number; items: number[] }[] = []
    for (const x of starts) {
      const match = clusters.find(c => Math.abs(c.center - x) < 24)
      if (match) {
        match.items.push(x)
        match.center = match.items.reduce((sum, val) => sum + val, 0) / match.items.length
        match.count++
      } else {
        clusters.push({ center: x, count: 1, items: [x] })
      }
    }
    clusters.sort((a, b) => a.center - b.center)

    // Column dividing boundaries at midpoints between cluster centers
    const boundaries: number[] = []
    for (let i = 0; i < clusters.length - 1; i++) {
      boundaries.push((clusters[i]!.center + clusters[i + 1]!.center) / 2)
    }

    function getColIndex(x: number): number {
      for (let b = 0; b < boundaries.length; b++) {
        if (x < boundaries[b]!) return b
      }
      return boundaries.length
    }

    const numCols = clusters.length
    const columnWidthRatios: number[] = []
    let prevBound = (clusters[0]?.center || 50) - 10
    for (let i = 0; i < numCols; i++) {
      const nextBound = i < boundaries.length ? boundaries[i]! : (clusters[numCols - 1]?.center || 500) + 60
      const w = Math.max(30, nextBound - prevBound)
      columnWidthRatios.push(w)
      prevBound = nextBound
    }
    const totalW = columnWidthRatios.reduce((s, v) => s + v, 0)
    const normPercentages = columnWidthRatios.map(w => Math.max(8, Math.round((w / (totalW || 1)) * 100)))

    // Stitch wrapped sub-lines into their parent row
    const normalizedLines: VisualLine[] = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      const prevLine = lines[i - 1]
      const isWrap = prevLine &&
        Math.abs(prevLine.y - line.y) < line.fontSize * 1.35 &&
        line.tokens.length <= 2 &&
        prevLine.tokens.length > line.tokens.length

      if (isWrap && normalizedLines.length > 0) {
        const lastLine = normalizedLines[normalizedLines.length - 1]!
        lastLine.tokens.push(...line.tokens)
        lastLine.fullText += ' ' + line.fullText
      } else {
        normalizedLines.push({ ...line, tokens: [...line.tokens] })
      }
    }

    const rows: (string | number)[][] = []
    for (const line of normalizedLines) {
      const rowCells = new Array(numCols).fill('')
      for (const tok of line.tokens) {
        const colIdx = getColIndex(tok.x)
        if (rowCells[colIdx]) {
          rowCells[colIdx] += ' ' + tok.str
        } else {
          rowCells[colIdx] = tok.str
        }
      }

      // Convert financial & numeric strings to true numbers
      const parsedRow = rowCells.map(raw => {
        const str = String(raw).trim()
        const cleanNum = str
          .replace(/^(INR|Rs\.?|[₹$€£])\s*/i, '')
          .replace(/^\((.+)\)$/, '-$1')
          .replace(/,/g, '')

        if (/^[-+]?\d+(\.\d+)?$/.test(cleanNum) && !isNaN(Number(cleanNum))) {
          return Number(cleanNum)
        }
        return str
      })

      rows.push(parsedRow)
    }

    return {
      rows,
      columnWidthRatios: normPercentages
    }
  }

  function parseLayoutPage(rawItems: any[]): LayoutBlock[] {
    const items = (rawItems || []).filter((it: any) => it.str && it.str.trim())
    if (items.length === 0) return []

    const fontSizes = items.map((it: any) => it.fontSize || 10).sort((a: number, b: number) => a - b)
    const medianFontSize = fontSizes[Math.floor(fontSizes.length / 2)] || 10

    // 1. Sort top-to-bottom (Y descending in PDF space), then left-to-right (X ascending)
    items.sort((a: any, b: any) => b.y - a.y || a.x - b.x)

    // 2. Cluster into lines with adaptive Y tolerance
    const lines: VisualLine[] = []
    let curLineTokens: LayoutToken[] = []
    let curY: number | null = null

    for (const item of items) {
      const threshold = Math.max(3.5, (item.fontSize || 10) * 0.45)
      if (curY === null || Math.abs(item.y - curY) > threshold) {
        if (curLineTokens.length > 0) {
          lines.push(buildVisualLine(curLineTokens))
        }
        curLineTokens = [item]
        curY = item.y
      } else {
        curLineTokens.push(item)
      }
    }
    if (curLineTokens.length > 0) {
      lines.push(buildVisualLine(curLineTokens))
    }

    // 3. Segment into semantic blocks (Headings, Paragraphs, Tables)
    const blocks: LayoutBlock[] = []
    let tableBuffer: VisualLine[] = []

    function flushTableBuffer() {
      if (tableBuffer.length === 0) return

      if (tableBuffer.length === 1 && tableBuffer[0]!.tokens.length === 1) {
        blocks.push({
          type: 'paragraph',
          text: tableBuffer[0]!.fullText
        })
        tableBuffer = []
        return
      }

      const { rows, columnWidthRatios } = inferTableGrid(tableBuffer)
      blocks.push({
        type: 'table',
        rows,
        columnWidthRatios
      })
      tableBuffer = []
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      const isHeading1 = line.fontSize >= medianFontSize * 1.35
      const isHeading2 = line.fontSize >= medianFontSize * 1.18 && line.fontSize < medianFontSize * 1.35

      if (isHeading1 || isHeading2) {
        flushTableBuffer()
        blocks.push({
          type: 'heading',
          level: isHeading1 ? 1 : 2,
          text: line.fullText
        })
        continue
      }

      // Candidate table line has 2 or more distinct horizontal columns
      if (line.tokens.length >= 2) {
        tableBuffer.push(line)
        continue
      }

      // Single-token line while table is active: check if next line continues the table
      if (tableBuffer.length >= 2) {
        const nextLine = lines[i + 1]
        if (nextLine && nextLine.tokens.length >= 2) {
          tableBuffer.push(line)
          continue
        }
      }

      // Flush table buffer and treat as flowing paragraph
      flushTableBuffer()

      const prevBlock = blocks[blocks.length - 1]
      if (prevBlock && prevBlock.type === 'paragraph' && prevBlock.text) {
        prevBlock.text += ' ' + line.fullText
      } else {
        blocks.push({
          type: 'paragraph',
          text: line.fullText
        })
      }
    }

    flushTableBuffer()
    return blocks
  }

  // 10. PDF to Excel Converter (.xlsx / .csv via Coordinate Histogram Binning & Tabular Geometry)
  async function pdfToExcel(file: File, options?: PdfToExcelOptions): Promise<PdfToExcelResult> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 10
    statusMessage.value = 'Extracting 2D spatial text coordinates...'

    const baseName = file.name.replace(/\.[^/.]+$/, '')
    const format = options?.format || 'xlsx'
    const sheetMode = options?.sheetMode || 'multi_sheet'

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const textExtract = await extractTextItems(buffer.slice())
      const totalPages = textExtract.totalPages

      const workbook = new ExcelJS.Workbook()
      workbook.creator = 'Enterprise PDF Studio'
      workbook.created = new Date()

      let totalRowsExtracted = 0
      let maxColsExtracted = 0
      let totalTablesCount = 0
      const previewRows: (string | number)[][] = []
      const allRowsCombined: (string | number)[][] = []

      let consolidatedSheet: ExcelJS.Worksheet | null = null

      for (let p = 0; p < totalPages; p++) {
        statusMessage.value = `Analyzing layout & table geometry on page ${p + 1} of ${totalPages}...`
        const rawItems = (textExtract.items[p] || []).filter(it => it.str && it.str.trim())
        const blocks = parseLayoutPage(rawItems)

        const sheet = sheetMode === 'single_sheet'
          ? (consolidatedSheet || (consolidatedSheet = workbook.addWorksheet('Consolidated Data')))
          : workbook.addWorksheet(totalPages === 1 ? 'Extracted Data' : `Page ${p + 1}`)

        if (p > 0 && sheetMode === 'single_sheet') {
          sheet.addRow([])
          const pageHeader = sheet.addRow([`--- Page ${p + 1} ---`])
          pageHeader.font = { bold: true, italic: true, color: { argb: 'FF64748B' } }
          sheet.addRow([])
        }

        for (const block of blocks) {
          if (block.type === 'heading' && !options?.tableOnly) {
            const r = sheet.addRow([block.text])
            r.font = { bold: true, size: block.level === 1 ? 14 : 12, color: { argb: 'FF1E293B' } }
            allRowsCombined.push([block.text || ''])
            sheet.addRow([])
          } else if (block.type === 'paragraph' && !options?.tableOnly) {
            const r = sheet.addRow([block.text])
            r.font = { italic: true, size: 9.5, color: { argb: 'FF475569' } }
            allRowsCombined.push([block.text || ''])
          } else if (block.type === 'table' && block.rows && block.rows.length > 0) {
            totalTablesCount++
            const colLen = block.rows[0]?.length || 0
            if (colLen > maxColsExtracted) maxColsExtracted = colLen
            totalRowsExtracted += block.rows.length

            sheet.addRow([]) // spacer before table
            block.rows.forEach((row, rIdx) => {
              const isHeader = rIdx === 0
              const addedRow = sheet.addRow(row)
              allRowsCombined.push(row)

              if (previewRows.length < 8) {
                previewRows.push(row)
              }

              if (isHeader) {
                addedRow.height = 24
                addedRow.font = { bold: true, color: { argb: 'FFFFFFFF' } }
                addedRow.fill = {
                  type: 'pattern',
                  pattern: 'solid',
                  fgColor: { argb: 'FF1E293B' }
                }
              } else {
                addedRow.height = 20
                addedRow.fill = {
                  type: 'pattern',
                  pattern: 'solid',
                  fgColor: { argb: rIdx % 2 === 0 ? 'FFF8FAFC' : 'FFFFFFFF' }
                }
              }

              addedRow.eachCell({ includeEmpty: true }, (cell) => {
                cell.border = {
                  top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                  bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                  left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
                  right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
                }
                if (typeof cell.value === 'number') {
                  cell.alignment = { horizontal: 'right', vertical: 'middle' }
                  cell.numFmt = Number.isInteger(cell.value) ? '#,##0' : '#,##0.00'
                } else {
                  cell.alignment = { horizontal: isHeader ? 'center' : 'left', vertical: 'middle' }
                }
              })
            })
            sheet.addRow([]) // spacer after table
          }
        }

        // Auto-fit column widths
        const colCount = sheet.actualColumnCount || sheet.columnCount || 10
        for (let c = 1; c <= colCount; c++) {
          const col = sheet.getColumn(c)
          let maxLen = 12
          col.eachCell({ includeEmpty: false }, cell => {
            const val = cell.value ? String(cell.value) : ''
            if (val.length > maxLen) {
              maxLen = Math.min(val.length, 55)
            }
          })
          col.width = maxLen + 4
        }

        progressPercent.value = Math.round(15 + ((p + 1) / totalPages) * 75)
      }

      if (format === 'csv') {
        statusMessage.value = 'Generating CSV export...'
        const csvContent = allRowsCombined
          .map(row => row.map(cell => {
            const str = String(cell ?? '')
            return str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')
              ? `"${str.replace(/"/g, '""')}"`
              : str
          }).join(','))
          .join('\n')

        progressPercent.value = 100
        return {
          data: csvContent,
          filename: `${baseName}.csv`,
          rowCount: totalRowsExtracted,
          colCount: maxColsExtracted,
          tableCount: totalTablesCount,
          previewRows
        }
      }

      statusMessage.value = 'Compiling Excel XLSX binary...'
      const excelBuffer = await workbook.xlsx.writeBuffer()
      progressPercent.value = 100

      return {
        data: new Uint8Array(excelBuffer),
        filename: `${baseName}.xlsx`,
        rowCount: totalRowsExtracted,
        colCount: maxColsExtracted,
        tableCount: totalTablesCount,
        previewRows
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `PDF to Excel failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 11. PDF to Word Converter (.docx via Flowing Paragraph Reflow & Unified Native Tables)
  async function pdfToWord(file: File, options?: PdfToWordOptions): Promise<PdfToWordResult> {
    isProcessing.value = true
    errorMessage.value = null
    progressPercent.value = 10
    statusMessage.value = 'Extracting document flow & typography...'

    const baseName = file.name.replace(/\.[^/.]+$/, '')

    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      const textExtract = await extractTextItems(buffer.slice())
      const totalPages = textExtract.totalPages

      const docElements: (Paragraph | Table)[] = []
      let totalParagraphs = 0
      let totalTables = 0
      let totalHeadings = 0

      for (let p = 0; p < totalPages; p++) {
        statusMessage.value = `Reconstructing page ${p + 1} of ${totalPages}...`
        const rawItems = (textExtract.items[p] || []).filter(it => it.str && it.str.trim())
        if (rawItems.length === 0) continue

        if (docElements.length > 0 && options?.preservePageBreaks !== false) {
          docElements.push(new Paragraph({
            children: [new PageBreak()]
          }))
        }

        const blocks = parseLayoutPage(rawItems)

        for (const block of blocks) {
          if (block.type === 'heading') {
            totalHeadings++
            docElements.push(new Paragraph({
              text: block.text || '',
              heading: block.level === 1 ? HeadingLevel.HEADING_1 : HeadingLevel.HEADING_2,
              spacing: { before: 240, after: 120 }
            }))
          } else if (block.type === 'paragraph') {
            totalParagraphs++
            docElements.push(new Paragraph({
              children: [new TextRun({ text: block.text || '', size: 22 })], // 11pt
              spacing: { before: 80, after: 140, line: 276 }
            }))
          } else if (block.type === 'table' && block.rows && block.rows.length > 0) {
            totalTables++
            const numCols = block.rows[0]?.length || 1
            const widths = block.columnWidthRatios || new Array(numCols).fill(Math.round(100 / numCols))

            const tableRows = block.rows.map((row, rIdx) => {
              const isHeader = rIdx === 0
              return new TableRow({
                tableHeader: isHeader,
                children: row.map((cellVal, cIdx) => new TableCell({
                  width: { size: widths[cIdx] || Math.round(100 / numCols), type: WidthType.PERCENTAGE },
                  shading: isHeader
                    ? { fill: '1E293B' }
                    : (rIdx % 2 === 1 ? { fill: 'F8FAFC' } : undefined),
                  margins: { top: 120, bottom: 120, left: 140, right: 140 },
                  children: [
                    new Paragraph({
                      alignment: typeof cellVal === 'number' ? AlignmentType.RIGHT : AlignmentType.LEFT,
                      children: [
                        new TextRun({
                          text: String(cellVal ?? ''),
                          bold: isHeader,
                          color: isHeader ? 'FFFFFF' : '1E293B',
                          size: 20 // 10pt
                        })
                      ]
                    })
                  ]
                }))
              })
            })

            // Unified, single native Table with cohesive styling
            docElements.push(new Table({
              width: { size: 100, type: WidthType.PERCENTAGE },
              rows: tableRows,
              borders: {
                top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
                bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
                left: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
                right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
                insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: 'E2E8F0' },
                insideVertical: { style: BorderStyle.SINGLE, size: 2, color: 'E2E8F0' }
              }
            }))
          }
        }

        progressPercent.value = Math.round(15 + ((p + 1) / totalPages) * 75)
      }

      statusMessage.value = 'Assembling Word DOCX package...'
      const wordDoc = new Document({
        creator: 'Enterprise PDF Studio',
        title: baseName,
        sections: [{
          properties: {},
          children: docElements.length > 0
            ? docElements
            : [new Paragraph({ text: 'No text extracted from document.' })]
        }]
      })

      const blob = await Packer.toBlob(wordDoc)
      progressPercent.value = 100
      statusMessage.value = 'Word export complete!'

      return {
        blob,
        filename: `${baseName}.docx`,
        paragraphsCount: totalParagraphs,
        tablesCount: totalTables,
        headingsCount: totalHeadings
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      errorMessage.value = `PDF to Word failed: ${msg}`
      throw err
    } finally {
      isProcessing.value = false
    }
  }

  // 12. Inspect PDF Total Pages and Metadata via unpdf
  async function inspectPdf(file: File): Promise<{ numPages: number; isEncrypted: boolean }> {
    let doc: any = null
    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      if (buffer.byteLength === 0) {
        return { numPages: 0, isEncrypted: false }
      }
      doc = await getDocumentProxy(buffer.slice())
      return {
        numPages: doc.numPages,
        isEncrypted: false
      }
    } catch (err: any) {
      const isEncrypted = err?.name === 'PasswordException' || String(err?.message || '').toLowerCase().includes('password')
      return {
        numPages: 0,
        isEncrypted
      }
    } finally {
      await doc?.destroy?.()
    }
  }

  // 13. Render Realistic First-Page Thumbnail via HTML5 Canvas (matches iLovePDF card preview)
  async function renderPageThumbnail(fileOrBuffer: File | Uint8Array, pageNumber = 1, scale = 0.35): Promise<string> {
    if (typeof window === 'undefined') {
      return ''
    }

    let doc: any = null
    try {
      const buffer = fileOrBuffer instanceof File
        ? new Uint8Array(await fileOrBuffer.arrayBuffer())
        : fileOrBuffer

      // Primary: unpdf built-in isomorphic renderPageAsImage (pass .slice() so buffer isn't detached)
      try {
        const result = await renderPageAsImage(buffer.slice(), pageNumber, {
          scale,
          toDataURL: true
        }) as unknown as string
        if (result && typeof result === 'string' && result.startsWith('data:image')) {
          return result
        }
      } catch (unpdfErr) {
        console.warn('unpdf renderPageAsImage error:', unpdfErr)
      }

      // Secondary fallback: Direct browser HTML5 canvas with canvas + canvasContext
      if (typeof document !== 'undefined') {
        doc = await getDocumentProxy(buffer.slice())
        const pageIndex = Math.min(Math.max(1, pageNumber), doc.numPages)
        const page = await doc.getPage(pageIndex)

        const baseViewport = page.getViewport({ scale: 1.0 })
        const safeScale = computeSafeRenderScale(baseViewport.width, baseViewport.height, scale)
        const viewport = page.getViewport({ scale: safeScale })
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.floor(viewport.width))
        canvas.height = Math.max(1, Math.floor(viewport.height))

        const ctx = canvas.getContext('2d')
        try {
          if (ctx) {
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)

            const renderContext: any = {
              canvas,
              canvasContext: ctx,
              viewport
            }

            await (page as any).render(renderContext).promise
            return canvas.toDataURL('image/jpeg', 0.85)
          }
        } finally {
          canvas.width = 0
          canvas.height = 0
          ;(page as any).cleanup?.()
        }
      }
    } catch (err) {
      console.warn('Thumbnail canvas render fallback failed:', err)
    } finally {
      await doc?.destroy?.()
    }

    return ''
  }

  // 14. Render All Page Thumbnails for Visual Grid Editor
  async function renderAllPageThumbnails(
    file: File,
    maxPages = 60,
    scale = 0.3
  ): Promise<PageThumbnail[]> {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return []
    }

    let doc: any = null
    try {
      const buffer = new Uint8Array(await file.arrayBuffer())
      doc = await getDocumentProxy(buffer.slice())
      const total = Math.min(doc.numPages, maxPages)
      const items: PageThumbnail[] = []

      for (let p = 1; p <= total; p++) {
        try {
          const page = await doc.getPage(p)
          const baseViewport = page.getViewport({ scale: 1.0 })
          const safeScale = computeSafeRenderScale(baseViewport.width, baseViewport.height, scale)
          const viewport = page.getViewport({ scale: safeScale })
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.floor(viewport.width))
          canvas.height = Math.max(1, Math.floor(viewport.height))

          const ctx = canvas.getContext('2d')
          let dataUrl = ''
          try {
            if (ctx) {
              ctx.fillStyle = '#ffffff'
              ctx.fillRect(0, 0, canvas.width, canvas.height)
              await (page as any).render({ canvas, canvasContext: ctx, viewport }).promise
              dataUrl = canvas.toDataURL('image/jpeg', 0.8)
            }
          } finally {
            canvas.width = 0
            canvas.height = 0
            ;(page as any).cleanup?.()
          }

          items.push({
            pageNumber: p,
            rotation: 0,
            isDeleted: false,
            dataUrl
          })
        } catch {
          items.push({
            pageNumber: p,
            rotation: 0,
            isDeleted: false
          })
        }
      }

      return items
    } catch (err) {
      console.warn('Failed to render page thumbnails:', err)
      return []
    } finally {
      await doc?.cleanup?.()
      await doc?.destroy?.()
    }
  }

  // Helper: Universal Direct Browser Download
  function downloadBlob(data: Uint8Array | Blob | string, filename: string, mimeType = 'application/pdf') {
    let blob: Blob
    if (data instanceof Blob) {
      blob = data
    } else if (typeof data === 'string') {
      blob = new Blob([data], { type: mimeType })
    } else {
      // Always slice Uint8Array view so byteOffset/byteLength are respected cleanly
      blob = new Blob([data.slice()], { type: mimeType })
    }

    const safeFilename = filename.replace(/[/\\?%*:|"<>]/g, '_').trim() || 'document.pdf'
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = safeFilename
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }

  // Helper: Format byte sizes cleanly
  function formatBytes(bytes: number): string {
    if (!bytes || bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
  }

  return {
    isProcessing,
    progressPercent,
    statusMessage,
    errorMessage,
    mergePdfs,
    splitPdf,
    rotatePdf,
    removePages,
    organizePdf,
    watermarkPdf,
    addPageNumbers,
    imagesToPdf,
    compressPdf,
    pdfToImages,
    pdfToExcel,
    pdfToWord,
    inspectPdf,
    renderPageThumbnail,
    renderAllPageThumbnails,
    downloadBlob,
    formatBytes
  }
}

// Range string parser e.g. "1-3, 5, 8-10" -> array of zero-based indices
function parsePageRange(rangeStr: string, maxPages: number): number[] {
  const indices = new Set<number>()
  const parts = rangeStr.split(',').map(s => s.trim()).filter(Boolean)

  for (const part of parts) {
    if (part.includes('-')) {
      const segments = part.split('-').map(s => s.trim())
      if (segments.length !== 2 || !segments[0] || !segments[1]) continue
      const start = Number(segments[0])
      const end = Number(segments[1])
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) {
        for (let p = start; p <= Math.min(maxPages, end); p++) {
          indices.add(p - 1)
        }
      }
    } else {
      const p = Number(part)
      if (Number.isInteger(p) && p >= 1 && p <= maxPages) {
        indices.add(p - 1)
      }
    }
  }

  return Array.from(indices).sort((a, b) => a - b)
}
