<script setup>
import { computed, ref, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { useMessage } from 'naive-ui'
import { InboxOutlined, SearchOutlined, RefreshOutlined, FilterListOutlined, OpenInNewOutlined,
  ChevronLeftOutlined, ChevronRightOutlined, ArrowBackOutlined, CloseOutlined,
  AttachFileOutlined, FileDownloadOutlined, SubjectOutlined, EmailOutlined, ContentCopyOutlined, VerticalSplitOutlined } from '@vicons/material'
import { useGlobalState } from '../store'
import { processItem } from '../utils/email-parser'
import { createDashboardInboxClient } from '../utils/dashboard-inbox'
import { inboxSender, inboxPreview, inboxDate, inboxDocument, inboxVerificationCode, releaseInboxMails } from '../utils/dashboard-inbox-view'
import { createInboxViewStorage } from '../utils/dashboard-inbox-state'

const { isDark, useUTCDate } = useGlobalState()
const message = useMessage()
const client = createDashboardInboxClient()
const storage = createInboxViewStorage()
const savedView = storage.readView(), preferences = storage.readPreferences()
const address = ref(savedView.address), appliedAddress = ref(savedView.address), keyword = ref(savedView.keyword), showFilter = ref(false)
const mails = ref([]), total = ref(savedView.total), page = ref(savedView.page), busy = ref(false), error = ref('')
const selectedId = ref(savedView.selectedId), showText = ref(savedView.textMode), downloadUrl = ref('')
const previewCollapsed = ref(preferences.previewCollapsed), listWidth = ref(preferences.listWidth), copiedId = ref(null)
const workspace = ref(null), listElement = ref(null), textElement = ref(null), workspaceWidth = ref(0), resizing = ref(false)
const listScrollTop = ref(savedView.listScrollTop), readerScrollTop = ref(savedView.readerScrollTop)
const loadedAt = ref(Date.now())
const pageSize = 20
let disposed = false, ready = false, applyingPositions = false, positionRevision = 0
let copiedTimer, viewTimer, preferencesTimer, observer
const filtered = computed(() => {
  const query = keyword.value.trim().toLocaleLowerCase()
  return query ? mails.value.filter(mail => [mail.source, mail.subject, mail.address, mail.text, mail.preview]
    .some(value => String(value || '').toLocaleLowerCase().includes(query))) : mails.value
})
const selected = computed(() => filtered.value.find(mail => mail.id === selectedId.value) || null)
const selectedIndex = computed(() => filtered.value.findIndex(mail => mail.id === selectedId.value))
const previewVisible = computed(() => selected.value && !previewCollapsed.value)
const hasCodes = computed(() => filtered.value.some(mail => mail.verificationCode))
const widthBounds = computed(() => {
  const width = workspaceWidth.value || 1400
  return width < 1000 ? { min: 35, max: 65 } : { min: Math.max(35, (hasCodes.value ? 520 : 410) / width * 100),
    max: Math.min(65, 100 - 420 / width * 100) }
})
const effectiveListWidth = computed(() => Math.min(widthBounds.value.max, Math.max(widthBounds.value.min, listWidth.value)))
const range = computed(() => total.value ? `${(page.value - 1) * pageSize + 1}–${Math.min(page.value * pageSize, total.value)} / ${total.value}` : '0 封')
const document = computed(() => selected.value ? inboxDocument(selected.value, isDark.value) : '')
watch(selected, mail => {
  if (downloadUrl.value) URL.revokeObjectURL(downloadUrl.value)
  downloadUrl.value = mail ? URL.createObjectURL(new Blob([mail.raw], { type: 'message/rfc822' })) : ''
})

function saveView() {
  clearTimeout(viewTimer)
  if (!ready || disposed) return
  storage.saveView({ address: appliedAddress.value, keyword: keyword.value, page: page.value, total: total.value,
    selectedId: selectedId.value, listScrollTop: listScrollTop.value, readerScrollTop: readerScrollTop.value, textMode: showText.value },
  mails.value.map(mail => mail.verificationCode).filter(Boolean))
}
function savePreferences() {
  clearTimeout(preferencesTimer)
  storage.savePreferences({ listWidth: listWidth.value, previewCollapsed: previewCollapsed.value })
}
watch([appliedAddress, keyword, page, total, selectedId, listScrollTop, readerScrollTop, showText], () => {
  clearTimeout(viewTimer)
  if (ready && !applyingPositions) viewTimer = setTimeout(saveView, 180)
})
watch([previewCollapsed, listWidth], () => {
  clearTimeout(preferencesTimer)
  preferencesTimer = setTimeout(savePreferences, 180)
})
function capturePositions() {
  if (applyingPositions || !ready) return
  if (listElement.value?.clientHeight) listScrollTop.value = listElement.value.scrollTop
  if (textElement.value?.clientHeight) readerScrollTop.value = textElement.value.scrollTop
}
async function restorePositions() {
  const revision = ++positionRevision
  applyingPositions = true
  await nextTick()
  if (disposed || revision !== positionRevision) return
  if (listElement.value?.clientHeight) listElement.value.scrollTop = listScrollTop.value
  if (textElement.value?.clientHeight) textElement.value.scrollTop = readerScrollTop.value
  requestAnimationFrame(() => {
    if (disposed || revision !== positionRevision) return
    applyingPositions = false
    capturePositions()
    saveView()
  })
}
function flushState() { capturePositions(); saveView(); savePreferences() }
function onVisibilityChange() { if (window.document.visibilityState === 'hidden') flushState() }

async function load(nextPage = page.value, nextAddress = appliedAddress.value) {
  if (busy.value) return
  capturePositions()
  busy.value = true
  error.value = ''
  try {
    let payload = await client.read({ address: nextAddress, limit: pageSize, offset: (nextPage - 1) * pageSize })
    // A remembered page can disappear after normal retention/cleanup. Return to the first page once.
    if (!payload.results?.length && nextPage > 1 && !disposed) {
      nextPage = 1
      payload = await client.read({ address: nextAddress, limit: pageSize, offset: 0 })
    }
    const parsed = await Promise.all((payload.results || []).map(async row => {
      const mail = await processItem({ ...row })
      return { ...mail, sender: inboxSender(mail.source), preview: inboxPreview(mail), verificationCode: inboxVerificationCode(mail) }
    }))
    if (disposed) { releaseInboxMails(parsed); return }
    const changedQuery = nextAddress !== appliedAddress.value || nextPage !== page.value
    applyingPositions = true
    const previous = mails.value
    mails.value = parsed
    if (nextPage === 1) total.value = Number(payload.count) || 0
    else total.value = parsed.length < pageSize ? (nextPage - 1) * pageSize + parsed.length
      : Math.max(total.value, (nextPage - 1) * pageSize + parsed.length)
    page.value = nextPage
    appliedAddress.value = nextAddress
    if (changedQuery) { keyword.value = ''; selectedId.value = null; listScrollTop.value = 0; readerScrollTop.value = 0 }
    if (!parsed.some(mail => mail.id === selectedId.value)) selectedId.value = null
    releaseInboxMails(previous)
    loadedAt.value = Date.now()
    ready = true
    showFilter.value = false
    await restorePositions()
  } catch (cause) {
    if (disposed) return
    error.value = cause.message || '读取失败，请重试'
    message.error(error.value, { duration: 4500 })
  } finally { busy.value = false }
}
function moveMail(direction) {
  const mail = filtered.value[selectedIndex.value + direction]
  if (mail) openMail(mail)
}
function openMail(mail) {
  capturePositions()
  if (selectedId.value !== mail.id) readerScrollTop.value = 0
  selectedId.value = mail.id
  void restorePositions()
}
function togglePreview() {
  capturePositions()
  previewCollapsed.value = !previewCollapsed.value
  void restorePositions()
}
function closeMail() {
  capturePositions()
  selectedId.value = null
  readerScrollTop.value = 0
  void restorePositions()
}
function filterRecipient(value) {
  if (busy.value || !value || value === appliedAddress.value) return
  address.value = value
  void load(1, value)
}
function recordListScroll(event) {
  if (!applyingPositions && !busy.value && event.currentTarget.clientHeight) listScrollTop.value = event.currentTarget.scrollTop
}
function recordTextScroll(event) {
  if (!applyingPositions && event.currentTarget.clientHeight) readerScrollTop.value = event.currentTarget.scrollTop
}
watch(keyword, () => { capturePositions(); void restorePositions() })
watch(showText, () => { void restorePositions() })
function resizeTo(clientX) {
  const rect = workspace.value?.getBoundingClientRect()
  if (!rect?.width) return
  listWidth.value = Math.min(widthBounds.value.max, Math.max(widthBounds.value.min, (clientX - rect.left) / rect.width * 100))
}
function startResize(event) {
  if (event.button !== 0) return
  capturePositions()
  resizing.value = true
  event.currentTarget.setPointerCapture(event.pointerId)
  event.preventDefault()
}
function finishResize() { resizing.value = false; savePreferences() }
function resizeKey(event) {
  const values = { ArrowLeft: effectiveListWidth.value - 2, ArrowRight: effectiveListWidth.value + 2,
    Home: widthBounds.value.min, End: widthBounds.value.max }
  if (!(event.key in values)) return
  event.preventDefault()
  listWidth.value = Math.max(widthBounds.value.min, Math.min(widthBounds.value.max, values[event.key]))
}
function olderCode(mail) {
  const value = String(mail.created_at || '').replace(' ', 'T')
  const timestamp = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : value + 'Z')
  return Number.isFinite(timestamp) && loadedAt.value - timestamp > 30 * 60 * 1000
}
function codeTitle(mail) {
  return `复制验证码 · 收件于 ${inboxDate(mail.created_at, useUTCDate.value, true)}${olderCode(mail) ? '；较早邮件，请以邮件实际有效期为准' : ''}`
}
async function copyCode(mail) {
  if (!mail.verificationCode) return
  try {
    await navigator.clipboard.writeText(mail.verificationCode)
    if (disposed) return
    copiedId.value = mail.id
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copiedId.value = null }, 1800)
  } catch {
    if (!disposed) message.error('复制失败，可在预览中选中验证码手动复制', { duration: 3000 })
  }
}
onMounted(() => {
  observer = new ResizeObserver(entries => { workspaceWidth.value = entries[0].contentRect.width })
  observer.observe(workspace.value)
  window.addEventListener('pagehide', flushState)
  window.document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('blur', finishResize)
  void load()
})
onBeforeUnmount(() => {
  flushState()
  disposed = true
  observer?.disconnect()
  window.removeEventListener('pagehide', flushState)
  window.document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('blur', finishResize)
  clearTimeout(viewTimer)
  clearTimeout(preferencesTimer)
  clearTimeout(copiedTimer)
  client.destroy()
  releaseInboxMails(mails.value)
  if (downloadUrl.value) URL.revokeObjectURL(downloadUrl.value)
})
</script>

<template>
  <section class="dashboard-inbox" :class="{ dark: isDark, reading: previewVisible, 'has-codes': hasCodes, resizing }"
    :style="{ '--list-width': `${effectiveListWidth}%` }" aria-label="工作台只读邮件">
    <header class="inbox-toolbar">
      <h1><n-icon :component="InboxOutlined" /><span>收件箱</span></h1>
      <n-input v-model:value="keyword" class="mail-search" size="small" placeholder="搜索本页邮件" clearable :input-props="{ 'aria-label': '搜索本页邮件' }">
        <template #prefix><n-icon :component="SearchOutlined" /></template>
      </n-input>
      <div class="toolbar-actions">
        <n-button class="preview-toggle" :class="{ active: previewVisible }" quaternary size="small" :disabled="!selected" :aria-expanded="!!previewVisible"
          :aria-label="previewVisible ? '收起预览' : '展开预览'" :title="selected ? (previewVisible ? '收起预览，保留当前邮件' : '展开当前邮件预览') : '选择邮件后可展开预览'"
          @click="togglePreview"><template #icon><n-icon :component="VerticalSplitOutlined" /></template><span class="preview-label">预览</span></n-button>
        <n-popover v-model:show="showFilter" trigger="click" placement="bottom-end">
          <template #trigger><n-button :class="{ active: appliedAddress }" quaternary circle size="small" aria-label="收件地址筛选" title="收件地址筛选"><template #icon><n-icon :component="FilterListOutlined" /></template></n-button></template>
          <form class="address-filter" @submit.prevent="load(1, address.trim())">
            <label for="inbox-address">收件地址</label>
            <n-input id="inbox-address" v-model:value="address" size="small" clearable maxlength="254" placeholder="留空查看全部" :input-props="{ 'aria-label': '筛选收件地址' }" />
            <n-button attr-type="submit" size="small" :disabled="busy">查询</n-button>
          </form>
        </n-popover>
        <n-button quaternary circle size="small" :loading="busy" :disabled="busy" aria-label="刷新收件箱" title="刷新" @click="load()"><template #icon><n-icon :component="RefreshOutlined" /></template></n-button>
        <span class="page-range" aria-live="polite">{{ range }}</span>
        <n-button quaternary circle size="small" :disabled="busy || page <= 1" aria-label="上一页" title="上一页" @click="load(page - 1)"><template #icon><n-icon :component="ChevronLeftOutlined" /></template></n-button>
        <n-button quaternary circle size="small" :disabled="busy || page * pageSize >= total" aria-label="下一页" title="下一页" @click="load(page + 1)"><template #icon><n-icon :component="ChevronRightOutlined" /></template></n-button>
        <a class="admin-link" href="/admin" target="_blank" rel="noopener noreferrer" title="管理后台"><span>管理后台</span><n-icon :component="OpenInNewOutlined" /></a>
      </div>
    </header>
    <div v-if="appliedAddress" class="active-address">
      <span>收件地址：{{ appliedAddress }}</span>
      <button :disabled="busy" aria-label="清除收件地址筛选" @click="address = ''; load(1, '')"><n-icon :component="CloseOutlined" /></button>
    </div>
    <div ref="workspace" class="inbox-workspace">
      <section class="mail-list-pane" aria-label="收件列表" :aria-busy="busy">
        <div class="mail-columns" aria-hidden="true"><span class="icon-column"></span><span class="recipient-column">收件人</span><span class="sender-column">发件人</span><span>主题</span><span class="code-column">验证码</span><span class="date-column">时间</span></div>
        <div v-if="mails.length" ref="listElement" class="mail-list" role="list" aria-label="邮件列表" @scroll.passive="recordListScroll">
          <div v-for="mail in filtered" :key="mail.id" role="listitem">
            <div class="mail-row" :class="{ selected: selectedId === mail.id }">
              <button class="mail-open" :aria-pressed="selectedId === mail.id" :aria-label="mail.subject || '无主题'" :title="`收件人：${mail.address}\n发件人：${mail.source}\n${mail.subject || '无主题'}`" @click="openMail(mail)"></button>
              <n-icon class="row-icon" :component="mail.attachments?.length ? AttachFileOutlined : EmailOutlined" />
              <span class="recipient-column"><button class="recipient-filter" :title="`只看此收件人：${mail.address}`" :aria-label="`筛选收件人 ${mail.address}`"
                :aria-pressed="appliedAddress === mail.address" :disabled="busy" @click="filterRecipient(mail.address)">{{ mail.address }}</button></span>
              <span class="mail-sender sender-column" :title="mail.source">{{ mail.sender }}</span>
              <span class="mail-summary"><span class="mail-subject">{{ mail.subject || '无主题' }}</span><span class="mail-preview"> — {{ mail.preview }}</span></span>
              <span class="code-column code-cell"><button v-if="mail.verificationCode" class="code-copy" :class="{ 'older-code': olderCode(mail) }" :aria-label="`复制验证码 ${mail.verificationCode}`" :title="codeTitle(mail)" @click="copyCode(mail)"><n-icon :component="ContentCopyOutlined" /><span>{{ copiedId === mail.id ? '已复制' : mail.verificationCode }}</span></button><span v-else class="no-code">—</span></span>
              <time class="date-column" :title="inboxDate(mail.created_at, useUTCDate, true)">{{ inboxDate(mail.created_at, useUTCDate) }}</time>
            </div>
          </div>
          <div v-if="!filtered.length" class="mail-empty"><n-icon :component="SearchOutlined" /><span>本页没有匹配的邮件</span></div>
        </div>
        <div v-else class="mail-empty" role="status"><n-icon :component="InboxOutlined" /><span>{{ busy ? '正在读取邮件…' : error || (appliedAddress ? '该地址暂无邮件' : '暂无邮件') }}</span><n-button v-if="error && !busy" size="small" @click="load()">重新读取</n-button></div>
      </section>
      <div v-show="previewVisible" class="preview-separator" role="separator" tabindex="0" aria-label="调整邮件预览宽度" aria-orientation="vertical"
        :aria-valuemin="Math.round(widthBounds.min)" :aria-valuemax="Math.round(widthBounds.max)" :aria-valuenow="Math.round(effectiveListWidth)"
        title="拖动调整宽度，双击恢复均分；也可使用左右方向键" @pointerdown="startResize" @pointermove="resizing && resizeTo($event.clientX)"
        @pointerup="finishResize" @pointercancel="finishResize" @lostpointercapture="finishResize" @keydown="resizeKey" @dblclick="listWidth = 50"></div>
      <article v-if="selected" v-show="previewVisible" :key="selected.id" class="mail-reader" aria-label="邮件正文">
        <div class="reader-tools">
          <n-button quaternary circle size="small" aria-label="返回邮件列表" title="返回邮件列表" @click="closeMail"><template #icon><n-icon :component="ArrowBackOutlined" /></template></n-button>
          <div class="reader-actions">
            <n-button tag="a" :href="downloadUrl" :download="`${selected.id}.eml`" quaternary circle size="small" aria-label="下载邮件" title="下载邮件"><template #icon><n-icon :component="FileDownloadOutlined" /></template></n-button>
            <n-button quaternary circle size="small" :class="{ active: showText }" aria-label="切换纯文本" title="切换纯文本" :aria-pressed="showText" @click="showText = !showText"><template #icon><n-icon :component="SubjectOutlined" /></template></n-button>
            <span class="reader-position">{{ selectedIndex + 1 }} / {{ filtered.length }}</span>
            <n-button quaternary circle size="small" :disabled="selectedIndex <= 0" aria-label="上一封" title="上一封" @click="moveMail(-1)"><template #icon><n-icon :component="ChevronLeftOutlined" /></template></n-button>
            <n-button quaternary circle size="small" :disabled="selectedIndex >= filtered.length - 1" aria-label="下一封" title="下一封" @click="moveMail(1)"><template #icon><n-icon :component="ChevronRightOutlined" /></template></n-button>
          </div>
        </div>
        <header class="reader-heading">
          <h2>{{ selected.subject || '无主题' }}</h2>
          <div class="reader-from"><strong :title="selected.source">{{ selected.source }}</strong><time>{{ inboxDate(selected.created_at, useUTCDate, true) }}</time></div>
          <div class="reader-to"><span>收件人</span><button class="recipient-filter" :title="`只看此收件人：${selected.address}`" :aria-label="`筛选收件人 ${selected.address}`"
            :aria-pressed="appliedAddress === selected.address" :disabled="busy" @click="filterRecipient(selected.address)">{{ selected.address }}</button></div>
          <div v-if="selected.verificationCode" class="reader-code" :class="{ 'older-code': olderCode(selected) }"><span>验证码</span><code>{{ selected.verificationCode }}</code><button class="code-copy" :class="{ 'older-code': olderCode(selected) }" :aria-label="`复制验证码 ${selected.verificationCode}`" :title="codeTitle(selected)" @click="copyCode(selected)"><n-icon :component="ContentCopyOutlined" />{{ copiedId === selected.id ? '已复制' : '复制验证码' }}</button><small v-if="olderCode(selected)" title="验证码有效期以邮件原文和对应服务为准">较早邮件</small></div>
          <div v-if="selected.attachments?.length" class="reader-attachments"><a v-for="attachment in selected.attachments" :key="attachment.id" :href="attachment.url" :download="attachment.filename"><n-icon :component="AttachFileOutlined" /><span>{{ attachment.filename }}</span><small>{{ attachment.size }}</small></a></div>
        </header>
        <pre v-if="showText || selected.message === selected.text" ref="textElement" class="reader-text" @scroll.passive="recordTextScroll">{{ selected.text || selected.preview }}</pre>
        <iframe v-else class="reader-html" :srcdoc="document" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="邮件 HTML 正文"></iframe>
      </article>
    </div>
  </section>
</template>

<style scoped>
.dashboard-inbox { --surface:#fff; --soft:#f7f9fc; --line:#e5eaf1; --ink:#263445; --muted:#7a8799; --accent:#2563eb; height:100dvh; box-sizing:border-box; padding:8px 12px 10px; display:flex; flex-direction:column; overflow:hidden; color:var(--ink); background:var(--surface); text-align:left; font-size:13px; }
.dashboard-inbox.dark { --surface:#181c23; --soft:#202630; --line:#303744; --ink:#e1e7ef; --muted:#9aa8bb; --accent:#91b7ff; }
.inbox-toolbar { display:flex; align-items:center; gap:20px; min-height:48px; flex:none; padding:0 6px 8px; }
h1 { display:flex; align-items:center; gap:9px; margin:0; font-size:17px; font-weight:600; white-space:nowrap; }
h1 .n-icon { font-size:22px; color:var(--accent); }
.mail-search { width:min(420px, 32vw); }
.toolbar-actions { display:flex; align-items:center; gap:4px; margin-left:auto; }
.page-range, .reader-position { color:var(--muted); font-size:12px; white-space:nowrap; font-variant-numeric:tabular-nums; margin:0 6px; }
.admin-link { display:flex; align-items:center; gap:5px; padding:5px 0 5px 12px; color:var(--muted); text-decoration:none; white-space:nowrap; }
.admin-link:hover { color:var(--accent); }
.active { color:var(--accent); background:var(--soft); }
.address-filter { display:grid; grid-template-columns:minmax(180px, 260px) auto; gap:8px; align-items:center; }
.address-filter label { grid-column:1 / -1; font-size:13px; }
.active-address { display:flex; align-items:center; gap:6px; font-size:12px; padding:0 8px 8px; color:var(--accent); }
.active-address span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.active-address button { display:flex; padding:2px; border:0; background:none; color:inherit; cursor:pointer; }
.inbox-workspace { flex:1; min-height:0; display:flex; border:1px solid var(--line); border-radius:10px; overflow:hidden; }
.mail-list-pane { display:flex; flex-direction:column; flex:1; min-width:0; min-height:0; background:var(--surface); }
.mail-columns, .mail-row { display:grid; grid-template-columns:24px minmax(160px, 20%) minmax(130px, 16%) minmax(160px, 1fr) 108px; align-items:center; column-gap:16px; padding:0 18px; }
.has-codes .mail-columns, .has-codes .mail-row { grid-template-columns:24px minmax(160px, 20%) minmax(130px, 16%) minmax(160px, 1fr) 112px 108px; }
.code-column { display:none; }
.has-codes .code-column { display:block; }
.mail-columns { height:35px; flex:none; color:var(--muted); background:var(--soft); font-size:12px; border-bottom:1px solid var(--line); }
.date-column { text-align:right; }
.mail-list { flex:1; min-height:0; overflow:auto; scrollbar-width:thin; }
.mail-row { position:relative; box-sizing:border-box; width:100%; height:44px; border-bottom:1px solid var(--line); color:inherit; text-align:left; font:inherit; }
.mail-open { position:absolute; inset:0; width:100%; height:100%; border:0; background:transparent; cursor:pointer; }
.mail-row > span, .mail-row > .n-icon, .mail-row > time { position:relative; pointer-events:none; }
.mail-row:hover { background:var(--soft); }
.mail-open:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.mail-row.selected { background:color-mix(in srgb, var(--accent) 9%, var(--surface)); box-shadow:inset 3px 0 var(--accent); }
.mail-row > span, .mail-summary { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; min-width:0; }
.row-icon { color:var(--muted); font-size:17px; }
.mail-sender, .mail-subject { font-weight:500; }
.mail-preview, .mail-row time { color:var(--muted); font-size:12px; }
.mail-row .recipient-column { color:var(--accent); font-weight:500; font-size:12px; }
.recipient-filter { position:relative; pointer-events:auto; max-width:100%; border:0; padding:3px 0; color:var(--accent); background:transparent; font:inherit; text-align:left; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; vertical-align:middle; cursor:pointer; }
.recipient-filter:hover { text-decoration:underline; text-underline-offset:3px; }
.recipient-filter:disabled { cursor:wait; opacity:.65; }
.recipient-filter:focus-visible { outline:2px solid var(--accent); outline-offset:1px; border-radius:2px; }
.code-copy { position:relative; z-index:1; pointer-events:auto; display:inline-flex; align-items:center; justify-content:center; gap:6px; max-width:100%; box-sizing:border-box; border:1px solid color-mix(in srgb,var(--accent) 25%,var(--line)); border-radius:5px; padding:4px 7px; background:color-mix(in srgb,var(--accent) 8%,var(--surface)); color:var(--accent); font:600 12px/1.4 ui-monospace,monospace; cursor:pointer; white-space:nowrap; }
.code-copy:hover { background:color-mix(in srgb,var(--accent) 16%,var(--surface)); }
.code-copy:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
.code-copy .n-icon { flex:none; font-size:14px; }
.code-copy span { min-width:0; overflow:hidden; text-overflow:ellipsis; }
.code-copy.older-code { color:var(--muted); background:var(--soft); border-color:var(--line); }
.code-copy.older-code:hover { color:var(--accent); }
.no-code { color:var(--muted); opacity:.55; }
.mail-row time { text-align:right; white-space:nowrap; font-variant-numeric:tabular-nums; }
.mail-empty { display:flex; flex:1; min-height:150px; align-items:center; justify-content:center; flex-direction:column; gap:12px; color:var(--muted); padding:20px; overflow-wrap:anywhere; }
.mail-empty > .n-icon { font-size:32px; opacity:.65; }
.reading .mail-list-pane { flex:0 0 var(--list-width); }
.reading .mail-columns, .reading .mail-row { grid-template-columns:18px minmax(140px, 1fr) minmax(100px, 1fr) 91px; column-gap:10px; padding:0 12px; }
.reading.has-codes .mail-columns, .reading.has-codes .mail-row { grid-template-columns:18px minmax(120px, .9fr) minmax(110px, 1fr) 104px 91px; }
.reading .sender-column, .reading .mail-preview { display:none; }
.preview-separator { display:flex; width:8px; flex:none; align-items:center; justify-content:center; cursor:col-resize; touch-action:none; background:var(--soft); border-left:1px solid var(--line); border-right:1px solid var(--line); box-sizing:border-box; }
.preview-separator::after { content:''; width:2px; height:28px; border-radius:2px; background:var(--muted); opacity:.35; }
.preview-separator:hover::after, .preview-separator:focus-visible::after, .resizing .preview-separator::after { background:var(--accent); opacity:1; }
.preview-separator:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.resizing { user-select:none; cursor:col-resize; }
.resizing .reader-html { pointer-events:none; }
.mail-reader { display:flex; flex:1; flex-direction:column; min-height:0; min-width:0; background:var(--surface); }
.reader-tools { display:flex; align-items:center; justify-content:space-between; flex:none; min-height:35px; padding:0 10px; border-bottom:1px solid var(--line); background:var(--soft); }
.reader-actions { display:flex; align-items:center; gap:2px; }
.reader-heading { flex:none; max-height:40%; overflow:auto; padding:18px 22px 14px; border-bottom:1px solid var(--line); }
h2 { margin:0 0 14px; font-size:19px; font-weight:600; line-height:1.45; overflow-wrap:anywhere; }
.reader-from { display:flex; align-items:baseline; gap:10px; justify-content:space-between; }
.reader-from strong { font-size:13px; font-weight:500; overflow-wrap:anywhere; min-width:0; }
.reader-from time { font-size:11px; white-space:nowrap; color:var(--muted); }
.reader-to { display:flex; align-items:baseline; flex-wrap:wrap; gap:8px; color:var(--muted); font-size:12px; margin-top:6px; overflow-wrap:anywhere; }
.reader-to .recipient-filter { white-space:normal; overflow-wrap:anywhere; font-weight:500; padding:0; }
.reader-code { display:flex; flex-wrap:wrap; align-items:center; gap:12px; margin-top:12px; color:var(--muted); font-size:12px; }
.reader-code code { color:var(--accent); font:600 22px/1.4 ui-monospace,monospace; letter-spacing:2px; user-select:all; overflow-wrap:anywhere; }
.reader-code .code-copy { font-family:inherit; padding:5px 9px; }
.reader-code.older-code code { color:var(--muted); }
.reader-code small { font-size:11px; }
.reader-attachments { display:flex; flex-wrap:wrap; gap:6px; margin-top:12px; }
.reader-attachments a { display:inline-flex; max-width:100%; align-items:center; gap:5px; padding:4px 8px; border:1px solid var(--line); border-radius:5px; color:var(--accent); text-decoration:none; }
.reader-attachments span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.reader-attachments small { flex:none; color:var(--muted); }
.reader-text { flex:1; min-height:0; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; margin:0; padding:22px; font-family:inherit; font-size:14px; line-height:1.8; }
.reader-html { flex:1; min-height:0; width:100%; border:0; background:var(--surface); }
@media(max-width:1250px) {
  .inbox-toolbar { gap:12px; }
  .reading .mail-list-pane { display:none; }
  .preview-separator { display:none; }
  .mail-reader { border-left:0; }
  .mail-columns, .mail-row, .reading .mail-columns, .reading .mail-row { grid-template-columns:20px minmax(145px, 24%) minmax(100px, 1fr) 93px; column-gap:12px; padding:0 12px; }
  .has-codes .mail-columns, .has-codes .mail-row, .reading.has-codes .mail-columns, .reading.has-codes .mail-row { grid-template-columns:20px minmax(145px, 24%) minmax(100px, 1fr) 104px 93px; }
  .sender-column { display:none; }
}
@media(max-width:700px) {
  .dashboard-inbox { padding:4px 6px 6px; }
  .inbox-toolbar { flex-wrap:wrap; gap:6px 12px; padding:4px 4px 8px; }
  h1 { font-size:16px; }
  .toolbar-actions { gap:0; }
  .mail-search { order:3; width:100%; }
  .admin-link { padding-left:6px; }
  .admin-link span { display:none; }
  .page-range { margin:0 3px; font-size:11px; }
  .mail-columns, .mail-row, .reading .mail-columns, .reading .mail-row { grid-template-columns:minmax(105px, 32%) minmax(60px, 1fr) 84px; gap:10px; padding:0 10px; }
  .has-codes .mail-columns, .has-codes .mail-row, .reading.has-codes .mail-columns, .reading.has-codes .mail-row { grid-template-columns:minmax(105px, 32%) minmax(60px, 1fr) 94px; }
  .has-codes .date-column, .icon-column, .row-icon { display:none; }
  .mail-preview { display:none; }
  .reader-heading { padding:14px; }
  .reader-from { align-items:flex-start; flex-direction:column; gap:3px; }
  .reader-text { padding:14px; }
  .preview-toggle .preview-label { display:none; }
}
</style>
