# CMS Project 使用清单

本文面向第一次接触本项目的使用者，按通用环境说明完整安装、配置、启动、采集、编辑和发布流程。公开仓库不包含任何开发者本机数据库、客户数据、采集结果、上传媒体、AI Key 或生成站点文件。

## 1. 准备环境

安装以下软件：

- Node.js 22.13 或更高版本。
- npm 10 或更高版本。
- MySQL 8.0 或更高版本。
- Git。

确认命令可用：

```powershell
node --version
npm --version
mysql --version
git --version
```

## 2. 获取项目

```powershell
git clone <your-repository-url>
cd <project-directory>
npm install
```

如果需要修改 Vue 管理端，再执行：

```powershell
cd frontend
npm install
npm run build
cd ..
```

普通使用者只运行后端管理界面时，不需要单独启动 Vite 开发服务。

## 3. 创建 MySQL 数据库

建议创建专用数据库和专用用户，不要直接使用 MySQL `root` 账号运行应用。

```sql
CREATE DATABASE cms_project CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'cms_user'@'localhost' IDENTIFIED BY 'replace-with-a-strong-password';
GRANT ALL PRIVILEGES ON cms_project.* TO 'cms_user'@'localhost';
FLUSH PRIVILEGES;
```

如果 MySQL 在另一台机器，把 `localhost` 换成应用服务器允许连接的主机规则。

## 4. 配置 `.env`

复制模板：

```powershell
Copy-Item .env.example .env
```

Linux 或 macOS：

```bash
cp .env.example .env
```

至少修改这些字段：

```dotenv
PORT=3000
HOST=127.0.0.1
CMS_ADMIN_USER=admin
CMS_ADMIN_PASSWORD=replace-with-a-strong-admin-password
CMS_SESSION_SECRET=replace-with-a-long-random-string-at-least-32-characters
CMS_COOKIE_SECURE=false

DB_CLIENT=mysql
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_DATABASE=cms_project
MYSQL_USER=cms_user
MYSQL_PASSWORD=replace-with-a-strong-password
MYSQL_SSL=false
```

说明：

- 本地 HTTP 运行时保持 `CMS_COOKIE_SECURE=false`。
- 放到 HTTPS 反向代理后，将 `CMS_COOKIE_SECURE=true`。
- `CMS_SESSION_SECRET` 应使用随机长字符串。
- 不需要 AI 功能时，`AI_API_KEY` 可留空。

## 5. 启动项目

```powershell
npm start
```

浏览器打开：

```text
http://127.0.0.1:3000
```

健康检查：

```text
http://127.0.0.1:3000/health
```

返回 `{"ok":true}` 表示服务可用。

## 6. 首次登录

使用 `.env` 中的管理员账号登录：

| 字段 | 来源 |
| --- | --- |
| 用户名 | `CMS_ADMIN_USER` |
| 密码 | `CMS_ADMIN_PASSWORD` |

登录后可在“账号管理”中创建站点管理员和内容编辑账号，并按需绑定站点。

## 7. 创建第一个站点

1. 进入“站点”。
2. 点击“新建站点”。
3. 填写站点名称。
4. 可选填写域名。
5. 设置输出目录，例如 `demo-site`。
6. 保存。

输出目录会被限制在 `STATIC_OUTPUT_ROOT` 下，避免写入项目外部路径。

## 8. 管理栏目

1. 进入当前站点的“栏目”。
2. 创建一级栏目，例如“新闻中心”。
3. 如有需要，继续创建二级或三级栏目。
4. 设置排序和显示状态。
5. 保存后返回列表检查层级是否正确。

栏目用于菜单展示、内容归类和静态栏目页生成。

## 9. 管理内容

可以手动创建内容，也可以通过采集生成内容。

手动维护：

1. 进入“内容”。
2. 新建内容。
3. 填写标题、摘要、正文、栏目、状态和封面。
4. 保存为草稿或发布。

发布状态的内容会参与静态站点生成。

## 10. 上传媒体

1. 进入“媒体”。
2. 选择当前站点。
3. 上传图片或小视频。
4. 在内容、镜像维护或模板中引用媒体。

媒体文件保存在 `uploads/site-<siteId>/`，数据库只保存相对路径和元数据。

## 11. 使用 AI 采集

AI 采集支持两种情况：

- 不配置 AI Key：使用规则提取。
- 配置 OpenAI 兼容接口：先规则提取，再让 AI 清洗结构化结果；失败时回退规则结果。

操作流程：

1. 进入“AI 采集”。
2. 输入有权采集的公开 HTTP(S) 页面地址。
3. 选择采集方式。
4. 勾选是否保留原网站版式。
5. 开始采集。
6. 等待任务完成。
7. 检查栏目、内容、商品、图片和资源下载结果。

普通内容站会识别栏目、文章列表、文章详情和分页。商品目录站会识别商品分类、商品详情、名称、品牌、型号、参数、图片，并保留来源栏目用于溯源。

## 12. 维护镜像页面

如果采集时保留了原网站版式，可以在后台维护镜像内容：

1. 进入内容详情或镜像维护入口。
2. 搜索需要修改的文字、图片、视频或链接。
3. 保存覆盖值。
4. 重新生成静态页面。

系统不会直接修改原始快照，而是在发布时注入覆盖值。

## 13. 统一标签

统一标签用于批量维护重复出现的链接文字和目标：

1. 进入“统一标签”。
2. 搜索导航、栏目或重复链接文字。
3. 修改显示文字。
4. 选择目标内容页或关闭显示。
5. 同步并重新生成。

该功能适合统一修改多个页面中重复出现的菜单项或链接。

## 14. 静态发布和预览

整站发布：

1. 进入“静态发布”。
2. 选择“生成整个站点”。
3. 完成后打开站点预览。

单页发布：

1. 进入内容列表。
2. 找到目标内容。
3. 生成该内容页。

默认输出：

```text
generated-sites/<site-slug>/
  index.html
  categories/
  contents/
  assets/
```

## 15. Docker 使用

复制配置：

```powershell
Copy-Item .env.example .env
```

修改 `.env` 后启动：

```powershell
docker compose up -d --build
```

如果容器连接宿主机 MySQL，常见配置是：

```dotenv
MYSQL_HOST=host.docker.internal
```

## 16. 备份和恢复

完整备份至少包括：

- MySQL dump。
- `uploads/` 目录。
- 当前源码版本。

备份示例：

```powershell
mysqldump -h 127.0.0.1 -u cms_user -p cms_project > cms_project.sql
```

恢复流程：

1. 拉取相同版本代码。
2. 恢复 MySQL dump。
3. 恢复 `uploads/`。
4. 配置 `.env`。
5. 启动项目。
6. 重新生成静态站点。

`generated-sites/` 是可重新生成的发布结果，不应作为唯一数据源。

## 17. 验证命令

```powershell
npm test
npm run check
npm --prefix frontend run build
```

全部通过后，说明后端测试、关键采集/镜像/发布逻辑和前端构建处于可用状态。

## 18. 对外使用前检查

- `.env` 没有提交到仓库。
- `.env` 中没有默认密码。
- MySQL 中没有不应公开的数据。
- `uploads/` 中没有未授权媒体。
- 采集目标网站有授权或合规依据。
- 公开仓库没有提交 `data/*.sqlite`、SQL dump、`uploads/`、`generated-sites/`。
- 浏览器访问 `/health` 返回 `{"ok":true}`。
