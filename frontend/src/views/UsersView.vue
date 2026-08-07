<script setup lang="ts">
import { onMounted, reactive, shallowRef } from 'vue'
import { apiFetch, apiMutation } from '../api/http'
import { ElMessage, ElMessageBox } from 'element-plus'

interface UserRow {
  id: number
  username: string
  displayName: string
  role: string
  siteName: string
  isCurrentUser: boolean
  siteId: number | null
}

const loading = shallowRef(true)
const users = shallowRef<UserRow[]>([])
const sites = shallowRef<Array<{ id: number; name: string }>>([])
const dialogVisible = shallowRef(false)
const editingId = shallowRef<number | null>(null)
const saving = shallowRef(false)
const form = reactive({
  username: '',
  displayName: '',
  role: 'editor',
  siteId: null as number | null,
  password: '',
  confirmPassword: '',
})

async function loadUsers() {
  loading.value = true
  try {
    const payload = await apiFetch<{ users: UserRow[]; sites: Array<{ id: number; name: string }> }>('/api/users')
    users.value = payload.users
    sites.value = payload.sites
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '读取账号失败')
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  await loadUsers()
})

function openCreate() {
  editingId.value = null
  Object.assign(form, { username: '', displayName: '', role: 'editor', siteId: null, password: '', confirmPassword: '' })
  dialogVisible.value = true
}

function openEdit(row: UserRow) {
  editingId.value = row.id
  Object.assign(form, { username: row.username, displayName: row.displayName, role: row.role, siteId: row.siteId, password: '', confirmPassword: '' })
  dialogVisible.value = true
}

async function save() {
  saving.value = true
  try {
    await apiMutation(editingId.value ? `/api/users/${editingId.value}` : '/api/users', editingId.value ? 'PUT' : 'POST', form)
    ElMessage.success(editingId.value ? '账号已保存' : '账号已创建')
    dialogVisible.value = false
    await loadUsers()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '保存账号失败')
  } finally {
    saving.value = false
  }
}

async function remove(row: UserRow) {
  try {
    await ElMessageBox.confirm(`确认删除账号“${row.username}”吗？`, '删除确认', {
      type: 'warning',
      customClass: 'center-confirm',
    })
    await apiMutation(`/api/users/${row.id}`, 'DELETE')
    ElMessage.success('账号已删除')
    await loadUsers()
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '删除账号失败')
  }
}
</script>

<template>
  <div class="view-heading">
    <div>
      <span class="header-kicker">ACCOUNTS</span>
      <h1>账号管理</h1>
      <p>管理后台账号、角色权限和站点绑定。</p>
    </div>
    <el-button type="primary" @click="openCreate">新建账号</el-button>
  </div>
  <el-card shadow="never" class="table-card">
    <el-table v-loading="loading" :data="users" stripe>
      <el-table-column label="账号" min-width="220">
        <template #default="{ row }">
          <strong>{{ row.displayName }}</strong>
          <small class="table-note">{{ row.username }}<span v-if="row.isCurrentUser"> · 当前登录</span></small>
        </template>
      </el-table-column>
      <el-table-column prop="role" label="角色" width="180">
        <template #default="{ row }"><el-tag effect="plain">{{ row.role }}</el-tag></template>
      </el-table-column>
      <el-table-column prop="siteName" label="绑定站点">
        <template #default="{ row }">{{ row.siteName || '未绑定' }}</template>
      </el-table-column>
      <el-table-column label="操作" width="180">
        <template #default="{ row }">
          <el-button size="small" @click="openEdit(row)">编辑</el-button>
          <el-button size="small" type="danger" plain :disabled="row.isCurrentUser" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
  </el-card>
  <el-dialog v-model="dialogVisible" :title="editingId ? '编辑账号' : '新建账号'" width="520px" align-center>
    <el-form :model="form" label-position="top">
      <el-form-item label="账号名" required><el-input v-model="form.username" :disabled="Boolean(editingId)" /></el-form-item>
      <el-form-item label="显示名称"><el-input v-model="form.displayName" /></el-form-item>
      <el-form-item label="角色" required>
        <el-select v-model="form.role" style="width: 100%">
          <el-option label="超管" value="superadmin" />
          <el-option label="站点管理员" value="site_admin" />
          <el-option label="内容编辑" value="editor" />
        </el-select>
      </el-form-item>
      <el-form-item label="绑定站点">
        <el-select v-model="form.siteId" clearable style="width: 100%">
          <el-option v-for="site in sites" :key="site.id" :label="site.name" :value="site.id" />
        </el-select>
      </el-form-item>
      <el-form-item :label="editingId ? '新密码（可选）' : '密码'" required><el-input v-model="form.password" type="password" show-password /></el-form-item>
      <el-form-item :label="editingId ? '确认新密码' : '确认密码'" required><el-input v-model="form.confirmPassword" type="password" show-password /></el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="dialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="saving" @click="save">保存</el-button>
    </template>
  </el-dialog>
</template>
