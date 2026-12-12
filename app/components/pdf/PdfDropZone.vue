<script setup lang="ts">
import { ref } from 'vue'
import { filterAcceptedFiles } from '../../utils/pdf-files'

const props = withDefaults(
  defineProps<{
    multiple?: boolean
    accept?: string
    title?: string
    description?: string
    maxFiles?: number
  }>(),
  {
    multiple: true,
    accept: '.pdf,application/pdf',
    title: 'Drop PDF files here',
    description: 'or click to browse from your device',
    maxFiles: 50
  }
)

const emit = defineEmits<{
  (e: 'filesSelected', files: File[]): void
}>()

const isDragging = ref(false)
const rejectionNotice = ref<string | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const dropZoneEl = ref<HTMLElement | null>(null)

function onDragEnter(e: DragEvent) {
  e.preventDefault()
  isDragging.value = true
}

function onDragOver(e: DragEvent) {
  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = 'copy'
  }
  isDragging.value = true
}

function onDragLeave(e: DragEvent) {
  e.preventDefault()
  if (dropZoneEl.value && e.relatedTarget instanceof Node && dropZoneEl.value.contains(e.relatedTarget)) {
    return
  }
  isDragging.value = false
}

function handleDrop(e: DragEvent) {
  isDragging.value = false
  if (!e.dataTransfer?.files?.length) return

  const rawFiles = Array.from(e.dataTransfer.files)
  processFiles(rawFiles)
}

function handleFileInput(e: Event) {
  const target = e.target as HTMLInputElement
  if (!target.files?.length) return

  const rawFiles = Array.from(target.files)
  processFiles(rawFiles)
  target.value = '' // Reset so same file can be chosen again
}

function processFiles(incoming: File[]) {
  rejectionNotice.value = null
  const { accepted, rejected } = filterAcceptedFiles(incoming, props.accept)

  if (rejected.length > 0 && accepted.length === 0) {
    rejectionNotice.value = `Unsupported file format (${rejected.map(f => f.name).slice(0, 2).join(', ')}). Accepted: ${props.accept}`
    return
  }

  if (rejected.length > 0) {
    rejectionNotice.value = `Skipped ${rejected.length} unsupported file(s).`
  }

  if (accepted.length > 0) {
    const limit = props.multiple ? props.maxFiles : 1
    emit('filesSelected', accepted.slice(0, limit))
  }
}
</script>

<template>
  <div
    ref="dropZoneEl"
    class="relative rounded-2xl border-2 border-dashed transition-all p-8 sm:p-12 text-center cursor-pointer group"
    :class="
      isDragging
        ? 'border-primary bg-primary/5 dark:bg-primary/10 scale-[1.01]'
        : 'border-slate-200 dark:border-slate-800 hover:border-primary/50 bg-white dark:bg-slate-900 shadow-xs'
    "
    @dragenter.prevent="onDragEnter"
    @dragover.prevent="onDragOver"
    @dragleave.prevent="onDragLeave"
    @drop.prevent="handleDrop"
    @click="fileInput?.click()"
  >
    <input
      ref="fileInput"
      type="file"
      class="hidden"
      :multiple="multiple"
      :accept="accept"
      @change="handleFileInput"
    >

    <div class="flex flex-col items-center justify-center space-y-3">
      <div
        class="w-16 h-16 rounded-2xl flex items-center justify-center transition-transform group-hover:scale-110 shadow-sm"
        :class="isDragging ? 'bg-primary text-white' : 'bg-primary/10 text-primary dark:bg-primary/20'"
      >
        <UIcon
          name="i-lucide-file-up"
          class="w-8 h-8"
        />
      </div>

      <div class="space-y-1">
        <h3 class="text-base font-bold text-slate-800 dark:text-slate-100 tracking-tight">
          {{ isDragging ? 'Release to upload files' : title }}
        </h3>
        <p class="text-xs text-slate-400 dark:text-slate-500">
          {{ description }}
        </p>
      </div>

      <div class="flex items-center gap-2 pt-2">
        <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700">
          <UIcon
            name="i-lucide-shield-check"
            class="w-3.5 h-3.5 text-emerald-500"
          />
          100% In-Browser Privacy
        </span>
        <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700 font-mono">
          Zero Server Upload
        </span>
      </div>

      <p
        v-if="rejectionNotice"
        class="text-xs font-medium text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-lg px-3 py-1.5"
      >
        {{ rejectionNotice }}
      </p>
    </div>
  </div>
</template>
