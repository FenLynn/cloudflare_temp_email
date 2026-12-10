<script setup>
import { ref, onBeforeUnmount } from 'vue'
import { useGlobalState } from '../store'
import MailBox from '../components/MailBox.vue'
import { createDashboardInboxClient } from '../utils/dashboard-inbox'

const address = ref(''), appliedAddress = ref(''), revision = ref(0)
const { loading } = useGlobalState()
const client = createDashboardInboxClient()
onBeforeUnmount(() => client.destroy())
const applyQuery = () => { appliedAddress.value = address.value.trim(); revision.value++ }
const fetchMailData = async (limit, offset) => {
  loading.value = true
  try { return await client.read({ address: appliedAddress.value, limit, offset }) }
  finally { loading.value = false }
}
</script>

<template>
  <section class="dashboard-inbox" aria-label="工作台只读邮件">
    <header class="dashboard-inbox-head">
      <n-input-group>
        <n-input v-model:value="address" placeholder="收件地址，留空查看全部" :input-props="{ 'aria-label': '筛选收件地址' }" clearable maxlength="254" @keydown.enter="applyQuery" />
        <n-button :disabled="loading" @click="applyQuery">查询</n-button>
      </n-input-group>
      <a href="/admin" target="_blank" rel="noopener noreferrer">管理后台 <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M14 3h7v7M21 3l-11 11M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" /></svg></a>
    </header>
    <MailBox :key="revision" :fetchMailData="fetchMailData" :allowAutoRefresh="false" :showFilterInput="true" />
  </section>
</template>

<style scoped>
.dashboard-inbox { height:100dvh; box-sizing:border-box; padding:12px 16px; display:flex; flex-direction:column; gap:10px; overflow:hidden; }
.dashboard-inbox-head { display:flex; align-items:center; justify-content:space-between; gap:16px; flex:none; }
.dashboard-inbox-head .n-input-group { width:min(520px,75%); }
.dashboard-inbox-head a { color:inherit; text-decoration:none; display:inline-flex; align-items:center; gap:5px; white-space:nowrap; }
.dashboard-inbox-head svg { width:15px; height:15px; }
.dashboard-inbox :deep(.mailbox-root), .dashboard-inbox :deep(.mailbox-root > .left) { flex:1; min-height:0; display:flex; flex-direction:column; }
.dashboard-inbox :deep(.n-split) { flex:1; min-height:0; }
.dashboard-inbox :deep(.n-split-pane) { overflow:auto; }
.dashboard-inbox :deep(.n-split-pane > div), .dashboard-inbox :deep(.n-split-pane > .n-card) { min-height:0!important; max-height:100%!important; height:100%; box-sizing:border-box; }
@media(max-width:700px) { .dashboard-inbox { padding:8px; } }
</style>
