<script setup lang="ts">
import { reactive, shallowRef } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { apiFetch } from '../api/http'
import { useAuthStore } from '../stores/auth'

const router = useRouter()
const auth = useAuthStore()
const loading = shallowRef(false)
const form = reactive({ username: '', password: '' })

async function submit() {
  loading.value = true
  try {
    const body = new URLSearchParams({
      username: form.username,
      password: form.password,
      next: '/console/',
    })
    const response = await fetch('/login', {
      method: 'POST',
      body,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    if (!response.ok) {
      throw new Error('账号或密码错误')
    }
    const session = await apiFetch<{ user: Parameters<typeof auth.setSession>[0]; csrfToken: string }>('/api/auth/me')
    auth.setSession(session.user, session.csrfToken)
    await router.replace('/dashboard')
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '登录失败')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="login-page">
    <section class="login-card">
      <div class="login-brand">
        <div class="brand-mark">智</div>
        <div>
          <span class="header-kicker">CONTENT OPERATIONS</span>
          <h1>登录 CMS</h1>
          <p>统一管理站点、栏目、内容、媒体、采集和静态发布。</p>
        </div>
      </div>
      <el-form :model="form" label-position="top" @submit.prevent="submit">
        <el-form-item label="账号">
          <el-input v-model="form.username" autocomplete="username" />
        </el-form-item>
        <el-form-item label="密码">
          <el-input v-model="form.password" type="password" show-password autocomplete="current-password" @keyup.enter="submit" />
        </el-form-item>
        <el-button type="primary" native-type="submit" :loading="loading" class="login-submit">登录管理台</el-button>
      </el-form>
    </section>
  </main>
</template>
