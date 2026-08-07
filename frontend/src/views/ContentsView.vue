<script setup lang="ts">
import { computed, onMounted, shallowRef } from 'vue'
import { apiFetch } from '../api/http'
import { ElMessage } from 'element-plus'
import { useAuthStore } from '../stores/auth'

interface ContentRow {
  id: number
  title: string
  slug: string
  status: string
  categoryId: number | null
  updatedAt: string
}
interface SiteRow { id: number; name: string }

const auth = useAuthStore()
const loading = shallowRef(true)
const sites = shallowRef<SiteRow[]>([])
const selectedSiteId = shallowRef<number | null>(null)
const contents = shallowRef<ContentRow[]>([])
const categories = shallowRef<Array<{ id: number; name: string }>>([])
const categoryMap = computed(() => new Map(categories.value.map((item) => [item.id, item.name])))

async function loadContents(siteId: number) {
  loading.value = true
  try {
    const payload = await apiFetch<{ contents: ContentRow[]; categories: Array<{ id: number; name: string }> }>(`/api/sites/${siteId}/contents`)
    contents.value = payload.contents
    categories.value = payload.categories
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '读取内容失败')
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  try {
    sites.value = await apiFetch<SiteRow[]>('/api/sites')
    const first = auth.user?.siteId || sites.value[0]?.id
    if (first) {
      selectedSiteId.value = Number(first)
      await loadContents(Number(first))
    }
  } catch (error) {
    loading.value = false
    ElMessage.error(error instanceof Error ? error.message : '读取站点失败')
  }
})

async function changeSite() {
  if (selectedSiteId.value) await loadContents(selectedSiteId.value)
}
</script>

<template>
  <div class="view-heading">
    <div>
      <span class="header-kicker">CONTENT</span>
      <h1>内容管理</h1>
      <p>查看内容状态、栏目归属和最近更新时间。</p>
    </div>
    <el-button type="primary" disabled>新建内容（下一阶段）</el-button>
  </div>
  <el-card shadow="never" class="table-card">
    <div class="toolbar">
      <el-select v-model="selectedSiteId" placeholder="选择站点" :disabled="sites.length <= 1" @change="changeSite">
        <el-option v-for="site in sites" :key="site.id" :label="site.name" :value="site.id" />
      </el-select>
      <el-tag type="info" effect="plain">{{ contents.length }} 篇内容</el-tag>
    </div>
    <el-table v-loading="loading" :data="contents" stripe>
      <el-table-column label="标题" min-width="320">
        <template #default="{ row }">
          <strong>{{ row.title }}</strong>
          <small class="table-note">{{ row.slug }}</small>
        </template>
      </el-table-column>
      <el-table-column label="栏目" width="180">
        <template #default="{ row }">{{ categoryMap.get(row.categoryId || 0) || '未分类' }}</template>
      </el-table-column>
      <el-table-column label="状态" width="130">
        <template #default="{ row }">
          <el-tag :type="row.status === 'published' ? 'success' : 'warning'" effect="light">
            {{ row.status === 'published' ? '已发布' : '草稿' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="updatedAt" label="更新时间" min-width="190" />
      <el-table-column label="操作" width="180">
        <template #default><el-button size="small" disabled>编辑（下一阶段）</el-button></template>
      </el-table-column>
    </el-table>
  </el-card>
</template>
