<script setup lang="ts">
import { computed, onMounted, reactive, shallowRef } from 'vue'
import { apiFetch, apiMutation } from '../api/http'
import { ElMessage, ElMessageBox } from 'element-plus'

interface SiteRow {
  id: number
  name: string
  slug: string
  domain: string
  description: string
  outputDir: string
}

interface CategoryRow {
  id: number
  name: string
  parentId?: number | null
}

interface ContentRow {
  id: number
  title: string
  slug: string
  status: string
  categoryId: number | null
  updatedAt: string
}

const loading = shallowRef(true)
const detailLoading = shallowRef(false)
const sites = shallowRef<SiteRow[]>([])
const selectedSiteId = shallowRef<number | null>(null)
const categories = shallowRef<CategoryRow[]>([])
const contents = shallowRef<ContentRow[]>([])
const dialogVisible = shallowRef(false)
const editingId = shallowRef<number | null>(null)
const saving = shallowRef(false)
const form = reactive({ name: '', slug: '', domain: '', description: '', outputDir: '' })

const selectedSite = computed(() => sites.value.find((site) => site.id === selectedSiteId.value) || null)
const publishedCount = computed(() => contents.value.filter((item) => item.status === 'published').length)
const recentContents = computed(() => contents.value.slice(0, 8))

async function loadSiteDetail(siteId: number) {
  detailLoading.value = true
  try {
    const payload = await apiFetch<{ contents: ContentRow[]; categories: CategoryRow[] }>(`/api/sites/${siteId}/contents`)
    contents.value = payload.contents
    categories.value = payload.categories
  } catch (error) {
    contents.value = []
    categories.value = []
    ElMessage.error(error instanceof Error ? error.message : '读取站点内容失败')
  } finally {
    detailLoading.value = false
  }
}

async function selectSite(row: SiteRow) {
  selectedSiteId.value = row.id
  await loadSiteDetail(row.id)
}

async function loadSites() {
  loading.value = true
  try {
    sites.value = await apiFetch<SiteRow[]>('/api/sites')
    const nextSiteId = selectedSiteId.value && sites.value.some((site) => site.id === selectedSiteId.value)
      ? selectedSiteId.value
      : sites.value[0]?.id || null
    selectedSiteId.value = nextSiteId
    if (nextSiteId) await loadSiteDetail(nextSiteId)
    else {
      contents.value = []
      categories.value = []
    }
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '读取站点失败')
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  await loadSites()
})

function openCreate() {
  editingId.value = null
  Object.assign(form, { name: '', slug: '', domain: '', description: '', outputDir: '' })
  dialogVisible.value = true
}

function openEdit(row: SiteRow) {
  editingId.value = row.id
  Object.assign(form, row)
  dialogVisible.value = true
}

async function save() {
  saving.value = true
  try {
    await apiMutation(editingId.value ? `/api/sites/${editingId.value}` : '/api/sites', editingId.value ? 'PUT' : 'POST', form)
    ElMessage.success(editingId.value ? '站点已保存' : '站点已创建')
    dialogVisible.value = false
    await loadSites()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '保存站点失败')
  } finally {
    saving.value = false
  }
}

async function remove(row: SiteRow) {
  try {
    await ElMessageBox.confirm(`确认删除站点“${row.name}”吗？关联数据可能同时被删除。`, '删除确认', {
      type: 'warning',
      customClass: 'center-confirm',
    })
    await apiMutation(`/api/sites/${row.id}`, 'DELETE')
    ElMessage.success('站点已删除')
    await loadSites()
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '删除站点失败')
  }
}

function rowClassName({ row }: { row: SiteRow }) {
  return row.id === selectedSiteId.value ? 'is-selected-site' : ''
}
</script>

<template>
  <div class="view-heading">
    <div>
      <span class="header-kicker">SITES</span>
      <h1>站点管理</h1>
      <p>点击站点即可切换当前查看对象，相关栏目和内容会在右侧同步展示。</p>
    </div>
    <el-button type="primary" @click="openCreate">新建站点</el-button>
  </div>

  <div class="sites-workspace">
    <el-card shadow="never" class="table-card sites-list-card">
      <el-table
        v-loading="loading"
        :data="sites"
        stripe
        highlight-current-row
        :row-class-name="rowClassName"
        @row-click="selectSite"
      >
        <el-table-column label="站点名称" min-width="220">
          <template #default="{ row }">
            <strong>{{ row.name }}</strong>
            <small class="table-note">{{ row.description || '暂无说明' }}</small>
          </template>
        </el-table-column>
        <el-table-column prop="slug" label="Slug" width="160" />
        <el-table-column prop="domain" label="域名">
          <template #default="{ row }">{{ row.domain || '未配置' }}</template>
        </el-table-column>
        <el-table-column prop="id" label="编号" width="88" />
        <el-table-column label="操作" width="180">
          <template #default="{ row }">
            <el-button size="small" @click.stop="openEdit(row)">编辑</el-button>
            <el-button size="small" type="danger" plain @click.stop="remove(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-card shadow="never" class="table-card site-detail-card" v-loading="detailLoading">
      <template #header>
        <div class="panel-title">
          <div>
            <span class="header-kicker">CURRENT SITE</span>
            <strong>{{ selectedSite?.name || '请选择站点' }}</strong>
          </div>
          <el-tag v-if="selectedSite" type="success" effect="plain">已选中</el-tag>
        </div>
      </template>

      <el-empty v-if="!selectedSite" description="点击左侧站点查看详情" />
      <template v-else>
        <div class="site-summary">
          <div><span>栏目</span><strong>{{ categories.length }}</strong></div>
          <div><span>内容</span><strong>{{ contents.length }}</strong></div>
          <div><span>已发布</span><strong>{{ publishedCount }}</strong></div>
        </div>
        <div class="site-detail-actions">
          <el-button tag="a" :href="`/sites/${selectedSite.id}/categories`">查看栏目</el-button>
          <el-button tag="a" :href="`/sites/${selectedSite.id}/contents`">查看内容</el-button>
          <el-button tag="a" :href="`/sites/${selectedSite.id}/import`" type="primary">AI 采集</el-button>
        </div>

        <div class="site-detail-section">
          <strong>最近内容</strong>
          <el-empty v-if="!recentContents.length" description="暂无内容" :image-size="80" />
          <ul v-else class="content-mini-list">
            <li v-for="content in recentContents" :key="content.id">
              <span>{{ content.title }}</span>
              <el-tag size="small" :type="content.status === 'published' ? 'success' : 'warning'" effect="light">
                {{ content.status === 'published' ? '已发布' : '草稿' }}
              </el-tag>
            </li>
          </ul>
        </div>
      </template>
    </el-card>
  </div>

  <el-dialog v-model="dialogVisible" :title="editingId ? '编辑站点' : '新建站点'" width="560px" align-center>
    <el-form :model="form" label-position="top">
      <el-form-item label="站点名称" required><el-input v-model="form.name" /></el-form-item>
      <el-form-item label="Slug"><el-input v-model="form.slug" placeholder="留空则按名称生成" /></el-form-item>
      <el-form-item label="域名"><el-input v-model="form.domain" /></el-form-item>
      <el-form-item label="输出目录"><el-input v-model="form.outputDir" placeholder="例如 site-demo" /></el-form-item>
      <el-form-item label="描述"><el-input v-model="form.description" type="textarea" :rows="4" /></el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="dialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="saving" @click="save">保存</el-button>
    </template>
  </el-dialog>
</template>
