<script setup>
import { computed, ref, onMounted, onBeforeUnmount, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { InboxOutlined, SearchOutlined, RefreshOutlined, FilterListOutlined, OpenInNewOutlined,
  ChevronLeftOutlined, ChevronRightOutlined, ArrowBackOutlined, CloseOutlined,
  AttachFileOutlined, FileDownloadOutlined, SubjectOutlined, EmailOutlined } from '@vicons/material'
import { useGlobalState } from '../store'
import { processItem } from '../utils/email-parser'
import { createDashboardInboxClient } from '../utils/dashboard-inbox'
import { inboxSender, inboxPreview, inboxDate, inboxDocument, releaseInboxMails } from '../utils/dashboard-inbox-view'

const { isDark, useUTCDate } = useGlobalState()
const message = useMessage()
const client = createDashboardInboxClient()
const address = ref(''), appliedAddress = ref(''), keyword = ref(''), showFilter = ref(false)
const mails = ref([]), total = ref(0), page = ref(1), busy = ref(false), error = ref('')
const selectedId = ref(null), showText = ref(false), downloadUrl = ref('')
const pageSize = 20
let disposed = false
const filtered = computed(() => {
  const query = keyword.value.trim().toLocaleLowerCase()
  return query ? mails.value.filter(mail => [mail.source, mail.subject, mail.address, mail.text, mail.preview]
    .some(value => String(value || '').toLocaleLowerCase().includes(query))) : mails.value
})
const selected = computed(() => filtered.value.find(mail => mail.id === selectedId.value) || null)
const selectedIndex = computed(() => filtered.value.findIndex(mail => mail.id === selectedId.value))
const range = computed(() => total.value ? `${(page.value - 1) * pageSize + 1}–${Math.min(page.value * pageSize, total.value)} / ${total.value}` : '0 封')
const document = computed(() => selected.value ? inboxDocument(selected.value, isDark.value) : '')
watch(selected, (mail, previous) => {
  if (downloadUrl.value) URL.revokeObjectURL(downloadUrl.value)
  downloadUrl.value = mail ? URL.createObjectURL(new Blob([mail.raw], { type: 'message/rfc822' })) : ''
  if (mail?.id !== previous?.id) showText.value = false
})
async function load(nextPage = page.value, nextAddress = appliedAddress.value) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const payload = await client.read({ address: nextAddress, limit: pageSize, offset: (nextPage - 1) * pageSize })
    const parsed = await Promise.all((payload.results || []).map(async row => {
      const mail = await processItem({ ...row })
      return { ...mail, sender: inboxSender(mail.source), preview: inboxPreview(mail) }
    }))
    if (disposed) { releaseInboxMails(parsed); return }
    const changedQuery = nextAddress !== appliedAddress.value || nextPage !== page.value
    const previous = mails.value
    mails.value = parsed
    if (nextPage === 1) total.value = Number(payload.count) || 0
    page.value = nextPage
    appliedAddress.value = nextAddress
    if (changedQuery) { keyword.value = ''; selectedId.value = null }
    if (!parsed.some(mail => mail.id === selectedId.value)) selectedId.value = null
    releaseInboxMails(previous)
    showFilter.value = false
  } catch (cause) {
    if (disposed) return
    error.value = cause.message || '读取失败，请重试'
    message.error(error.value, { duration: 4500 })
  } finally { busy.value = false }
}
function moveMail(direction) {
  const mail = filtered.value[selectedIndex.value + direction]
  if (mail) selectedId.value = mail.id
}
onMounted(() => load())
onBeforeUnmount(() => {
  disposed = true
  client.destroy()
  releaseInboxMails(mails.value)
  if (downloadUrl.value) URL.revokeObjectURL(downloadUrl.value)
})
</script>

<template>
  <section class="dashboard-inbox" :class="{ dark: isDark, reading: selected }" aria-label="工作台只读邮件">
    <header class="inbox-toolbar">
      <h1><n-icon :component="InboxOutlined" /><span>收件箱</span></h1>
      <n-input v-model:value="keyword" class="mail-search" size="small" placeholder="搜索本页邮件" clearable :input-props="{ 'aria-label': '搜索本页邮件' }">
        <template #prefix><n-icon :component="SearchOutlined" /></template>
      </n-input>
      <div class="toolbar-actions">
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
    <div class="inbox-workspace">
      <section class="mail-list-pane" aria-label="收件列表" :aria-busy="busy">
        <div class="mail-columns" aria-hidden="true"><span></span><span>发件人</span><span>主题</span><span class="recipient-column">收件地址</span><span class="date-column">时间</span></div>
        <div v-if="mails.length" class="mail-list" role="list" aria-label="邮件列表">
          <div v-for="mail in filtered" :key="mail.id" role="listitem">
            <button class="mail-row" :class="{ selected: selectedId === mail.id }" :aria-pressed="selectedId === mail.id" :aria-label="mail.subject || '无主题'" @click="selectedId = mail.id">
              <n-icon class="row-icon" :component="mail.attachments?.length ? AttachFileOutlined : EmailOutlined" />
              <span class="mail-sender" :title="mail.source">{{ mail.sender }}</span>
              <span class="mail-summary"><span class="mail-subject">{{ mail.subject || '无主题' }}</span><span class="mail-preview"> — {{ mail.preview }}</span></span>
              <span class="recipient-column" :title="mail.address">{{ mail.address }}</span>
              <time :title="inboxDate(mail.created_at, useUTCDate, true)">{{ inboxDate(mail.created_at, useUTCDate) }}</time>
            </button>
          </div>
          <div v-if="!filtered.length" class="mail-empty"><n-icon :component="SearchOutlined" /><span>本页没有匹配的邮件</span></div>
        </div>
        <div v-else class="mail-empty" role="status"><n-icon :component="InboxOutlined" /><span>{{ busy ? '正在读取邮件…' : error || (appliedAddress ? '该地址暂无邮件' : '暂无邮件') }}</span><n-button v-if="error && !busy" size="small" @click="load()">重新读取</n-button></div>
      </section>
      <article v-if="selected" :key="selected.id" class="mail-reader" aria-label="邮件正文">
        <div class="reader-tools">
          <n-button quaternary circle size="small" aria-label="返回邮件列表" title="返回邮件列表" @click="selectedId = null"><template #icon><n-icon :component="ArrowBackOutlined" /></template></n-button>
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
          <div class="reader-to">收件人：{{ selected.address }}</div>
          <div v-if="selected.attachments?.length" class="reader-attachments"><a v-for="attachment in selected.attachments" :key="attachment.id" :href="attachment.url" :download="attachment.filename"><n-icon :component="AttachFileOutlined" /><span>{{ attachment.filename }}</span><small>{{ attachment.size }}</small></a></div>
        </header>
        <pre v-if="showText || selected.message === selected.text" class="reader-text">{{ selected.text || selected.preview }}</pre>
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
.mail-columns, .mail-row { display:grid; grid-template-columns:24px minmax(130px, 17%) minmax(180px, 1fr) minmax(120px, 17%) 108px; align-items:center; column-gap:16px; padding:0 18px; }
.mail-columns { height:35px; flex:none; color:var(--muted); background:var(--soft); font-size:12px; border-bottom:1px solid var(--line); }
.date-column { text-align:right; }
.mail-list { flex:1; min-height:0; overflow:auto; scrollbar-width:thin; }
.mail-row { width:100%; height:44px; border:0; border-bottom:1px solid var(--line); background:transparent; color:inherit; text-align:left; font:inherit; cursor:pointer; }
.mail-row:hover { background:var(--soft); }
.mail-row:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.mail-row.selected { background:color-mix(in srgb, var(--accent) 9%, var(--surface)); box-shadow:inset 3px 0 var(--accent); }
.mail-row > span, .mail-summary { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; min-width:0; }
.row-icon { color:var(--muted); font-size:17px; }
.mail-sender, .mail-subject { font-weight:500; }
.mail-preview, .recipient-column, .mail-row time { color:var(--muted); font-size:12px; }
.mail-row time { text-align:right; white-space:nowrap; font-variant-numeric:tabular-nums; }
.mail-empty { display:flex; flex:1; min-height:150px; align-items:center; justify-content:center; flex-direction:column; gap:12px; color:var(--muted); padding:20px; overflow-wrap:anywhere; }
.mail-empty > .n-icon { font-size:32px; opacity:.65; }
.reading .mail-list-pane { flex:0 0 44%; }
.reading .mail-columns, .reading .mail-row { grid-template-columns:18px minmax(90px, .8fr) minmax(100px, 1.2fr) 91px; column-gap:10px; padding:0 12px; }
.reading .recipient-column, .reading .mail-preview { display:none; }
.mail-reader { display:flex; flex:1; flex-direction:column; min-height:0; min-width:0; border-left:1px solid var(--line); background:var(--surface); }
.reader-tools { display:flex; align-items:center; justify-content:space-between; flex:none; min-height:35px; padding:0 10px; border-bottom:1px solid var(--line); background:var(--soft); }
.reader-actions { display:flex; align-items:center; gap:2px; }
.reader-heading { flex:none; max-height:40%; overflow:auto; padding:18px 22px 14px; border-bottom:1px solid var(--line); }
h2 { margin:0 0 14px; font-size:19px; font-weight:600; line-height:1.45; overflow-wrap:anywhere; }
.reader-from { display:flex; align-items:baseline; gap:10px; justify-content:space-between; }
.reader-from strong { font-size:13px; font-weight:500; overflow-wrap:anywhere; min-width:0; }
.reader-from time { font-size:11px; white-space:nowrap; color:var(--muted); }
.reader-to { color:var(--muted); font-size:12px; margin-top:4px; overflow-wrap:anywhere; }
.reader-attachments { display:flex; flex-wrap:wrap; gap:6px; margin-top:12px; }
.reader-attachments a { display:inline-flex; max-width:100%; align-items:center; gap:5px; padding:4px 8px; border:1px solid var(--line); border-radius:5px; color:var(--accent); text-decoration:none; }
.reader-attachments span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.reader-attachments small { flex:none; color:var(--muted); }
.reader-text { flex:1; min-height:0; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; margin:0; padding:22px; font-family:inherit; font-size:14px; line-height:1.8; }
.reader-html { flex:1; min-height:0; width:100%; border:0; background:var(--surface); }
@media(max-width:1100px) {
  .inbox-toolbar { gap:12px; }
  .reading .mail-list-pane { display:none; }
  .mail-reader { border-left:0; }
  .mail-columns, .mail-row { grid-template-columns:20px minmax(100px, 20%) minmax(100px, 1fr) 93px; column-gap:12px; padding:0 12px; }
  .recipient-column { display:none; }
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
  .mail-columns, .mail-row { grid-template-columns:minmax(75px, 26%) minmax(70px, 1fr) 84px; gap:10px; padding:0 10px; }
  .mail-columns > span:first-child, .row-icon { display:none; }
  .mail-preview { display:none; }
  .reader-heading { padding:14px; }
  .reader-from { align-items:flex-start; flex-direction:column; gap:3px; }
  .reader-text { padding:14px; }
}
</style>
