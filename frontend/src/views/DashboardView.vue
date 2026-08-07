<script setup lang="ts">
import { onMounted, shallowRef } from 'vue'
import { apiFetch } from '../api/http'
import { ElMessage } from 'element-plus'

interface DashboardPayload {
  stats: { sites: number; categories: number; contents: number; published: number; media: number }
  sites: Array<{ id: number; name: string; domain: string }>
}

const loading = shallowRef(true)
const data = shallowRef<DashboardPayload | null>(null)
const cards = [
  { key: 'sites', label: '站点', hint: '独立配置与发布' },
  { key: 'categories', label: '栏目', hint: '构建清晰菜单结构' },
  { key: 'contents', label: '内容', hint: '草稿与已发布内容' },
  { key: 'media', label: '媒体', hint: '图片与小视频' },
]

onMounted(async () => {
  try {
    data.value = await apiFetch<DashboardPayload>('/api/dashboard')
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '读取工作台失败')
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <div class="view-heading">
    <div>
      <span class="header-kicker">CONTROL CENTER</span>
      <h1>内容工作台</h1>
      <p>从采集、编辑到静态发布，集中查看当前 CMS 状态。</p>
    </div>
    <el-skeleton v-if="loading" :rows="1" animated />
  </div>
  <el-skeleton v-if="loading" :rows="7" animated />
  <template v-else>
    <div class="stat-grid">
      <el-card v-for="card in cards" :key="card.key" class="stat-card" shadow="never">
        <span>{{ card.label }}</span>
        <strong>{{ data?.stats[card.key as keyof DashboardPayload['stats']] || 0 }}</strong>
        <small>{{ card.hint }}</small>
      </el-card>
    </div>
    <el-card class="dashboard-panel" shadow="never">
      <template #header>
        <div class="panel-title">
          <div>
            <span class="header-kicker">SITES</span>
            <strong>当前站点</strong>
          </div>
          <el-tag type="info" effect="plain">{{ data?.sites.length || 0 }} 个</el-tag>
        </div>
      </template>
      <el-empty v-if="!data?.sites.length" description="暂无站点" />
      <el-table v-else :data="data.sites" stripe>
        <el-table-column prop="name" label="站点名称" />
        <el-table-column prop="domain" label="域名">
          <template #default="{ row }">{{ row.domain || '未配置' }}</template>
        </el-table-column>
        <el-table-column prop="id" label="编号" width="120" />
      </el-table>
    </el-card>
  </template>
</template>
